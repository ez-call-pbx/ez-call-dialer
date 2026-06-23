const { QueryTypes, Op } = require("sequelize");

/**
 * DialQueueRepository — consome dialer_campaign_dial_queue (substitui MockNumberPicker).
 *
 * Opção 1/3 (decidida): o pacing decide QUANTOS discar (max); este repositório decide QUAIS,
 * reservando itens REAIS da fila de forma transacional.
 *
 * claim(campaign, max) retorna o MESMO shape estendido que o pipeline usa:
 *   [{ leadId, number, phoneId, dialQueueId }]
 *   - leadId/number: compatível com o contrato do mock (steps 05/06/07 já leem).
 *   - phoneId/dialQueueId: extras para gravar attempt e atualizar a fila (steps 06/07).
 *
 * Regras de elegibilidade (handoff):
 *   - dq.status = 'PENDING' AND dq.available_at <= NOW(3)
 *   - dq.attempts_count < dq.max_attempts
 *   - lead.status = 'READY'
 *   - phone.is_valid = 1 AND phone.is_blocked = 0
 *   - NÃO existir outro item RESERVED/DIALING para o MESMO lead (não disca 2 fones do lead juntos)
 *   - 1 telefone por lead por claim (respeita priority DESC, available_at ASC, phone.priority_order ASC)
 *
 * Concorrência: SELECT ... FOR UPDATE SKIP LOCKED + UPDATE para RESERVED na MESMA transação.
 * Com 1 worker (tick concurrency 1) já é seguro; o SKIP LOCKED deixa pronto para N workers.
 */
class DialQueueRepository {
  constructor({ sequelize, models, log, reservationTtlMs = 120000 }) {
    this.sequelize = sequelize;
    this.DialQueue = models.CampaignDialQueue;
    this.log = log;
    this.reservationTtlMs = reservationTtlMs;
  }

  /**
   * Compatível com a assinatura do mock: pick(campaign, count).
   * `campaign` é o shape do CampaignRepository (campaign.id é o BIGINT numérico).
   */
  async pick(campaign, count) {
    return this.claim(campaign, count);
  }

  /**
   * Recupera reservas vencidas: itens presos em RESERVED/DIALING cujo reservation_expires_at
   * já passou voltam para PENDING (limpando os campos de reserva), ficando elegíveis de novo.
   *
   * Cobre o cenário de crash/kill do dialer entre reservar e concluir — sem isso, o item fica
   * preso para sempre (foi a lacuna observada nos testes de correlação). Usa o índice dedicado
   * idx_dialer_campaign_dial_queue_reserved (status, reservation_expires_at).
   *
   * Cap: itens com attempts_count >= max_attempts viram FAILED (não voltam a PENDING) —
   * encerra de vez o número quando os eventos AMI se perderam (evita re-discagem em loop).
   * Os demais vencidos voltam a PENDING. NÃO zera attempts_count.
   *
   * @param {number} [campaignId] - se informado, restringe à campanha; senão varre todas.
   * @returns {number} quantidade de itens recuperados.
   */
  async recoverExpiredReservations(campaignId = null) {
    const base = {
      status: ["RESERVED", "DIALING"],
      reservation_expires_at: { [Op.lt]: new Date() },
    };
    if (campaignId != null) base.campaign_id = campaignId;

    // 1) Esgotados: reserva vencida E attempts_count >= max_attempts → FAILED definitivo.
    //    Mata o loop de re-discagem quando os eventos AMI se perdem (a tentativa pendurada
    //    já consumiu a última chance). Cumpre o que este método sempre prometeu no docstring.
    const [failed] = await this.DialQueue.update(
      { status: "FAILED", reserved_by: null, reserved_at: null, reservation_expires_at: null },
      { where: { ...base, [Op.and]: [this.sequelize.literal("attempts_count >= max_attempts")] } }
    );

    // 2) Demais vencidos (ainda têm tentativa) → PENDING (re-discam, como antes). Os FAILED do
    //    passo 1 já saíram de RESERVED/DIALING, então não são repegos aqui.
    const [pending] = await this.DialQueue.update(
      { status: "PENDING", reserved_by: null, reserved_at: null, reservation_expires_at: null },
      { where: base }
    );

    if (failed > 0 || pending > 0) {
      this.log.warn(
        `[DialQueueRepository] reservas vencidas: ${pending} → PENDING, ${failed} → FAILED (esgotadas)` +
        (campaignId != null ? ` (campaign=${campaignId})` : "")
      );
    }
    return pending + failed;
  }

  /**
   * Backstop de duração (deep reaper): itens parados há mais que maxAgeMs em DIALING/ANSWERED
   * são considerados mortos (chamada real não dura tanto) e terminalizados — fecha os residuais
   * que o reclaim por reserva não pega (ANSWERED preso; DIALING com reservation_expires_at NULL).
   * Mede pelo `updated_at` (quando o item entrou no estado atual). Fecha o attempt vinculado
   * (last_attempt_id) com um failure_reason marcador. NUNCA toca item < maxAgeMs (chamada viva).
   *
   * Ordem por ramo: marca o ATTEMPT antes (o JOIN filtra por dq.status, que o UPDATE do dq muda).
   *
   * @param {number} maxAgeMs - idade máxima no estado antes de considerar morto.
   * @returns {Promise<{reapedAnswered:number, reapedDialing:number}>}
   */
  async reapStaleInFlight(maxAgeMs) {
    const ageSec = Math.max(1, Math.round(maxAgeMs / 1000));
    const cutoff = this.sequelize.literal(`DATE_SUB(NOW(3), INTERVAL ${ageSec} SECOND)`);

    // ── ANSWERED morto: atendeu, término perdido → NÃO re-disca (contato feito).
    // 1) fecha o attempt vinculado com o marcador (enquanto dq.status ainda é ANSWERED).
    await this.sequelize.query(
      `UPDATE dialer_campaign_call_attempts a
         JOIN dialer_campaign_dial_queue dq ON dq.last_attempt_id = a.id
          SET a.status = 'FINISHED', a.failure_reason = 'REAPED_STUCK_ANSWERED',
              a.ended_at = NOW(3), a.updated_at = NOW(3)
        WHERE dq.status = 'ANSWERED'
          AND dq.updated_at < DATE_SUB(NOW(3), INTERVAL :ageSec SECOND)
          AND a.ended_at IS NULL`,
      { replacements: { ageSec } }
    );
    // 2) dial_queue ANSWERED → COMPLETED (terminal; não re-disca).
    const [reapedAnswered] = await this.DialQueue.update(
      { status: "COMPLETED" },
      { where: { status: "ANSWERED", updated_at: { [Op.lt]: cutoff } } }
    );

    // ── DIALING morto: nunca atendeu (sem contato) → FAILED (lead reconcilia depois).
    //    Pega de brinde o DIALING com reservation_expires_at NULL (reclaim normal ignora).
    await this.sequelize.query(
      `UPDATE dialer_campaign_call_attempts a
         JOIN dialer_campaign_dial_queue dq ON dq.last_attempt_id = a.id
          SET a.status = 'NO_ANSWER', a.failure_reason = 'REAPED_STUCK_DIALING',
              a.ended_at = NOW(3), a.updated_at = NOW(3)
        WHERE dq.status = 'DIALING'
          AND dq.updated_at < DATE_SUB(NOW(3), INTERVAL :ageSec SECOND)
          AND a.ended_at IS NULL`,
      { replacements: { ageSec } }
    );
    const [reapedDialing] = await this.DialQueue.update(
      { status: "FAILED", reserved_by: null, reserved_at: null, reservation_expires_at: null },
      { where: { status: "DIALING", updated_at: { [Op.lt]: cutoff } } }
    );

    if (reapedAnswered > 0 || reapedDialing > 0) {
      this.log.warn(
        `[reaper] backstop ${ageSec}s: ${reapedAnswered} ANSWERED→COMPLETED, ${reapedDialing} DIALING→FAILED`
      );
    }
    return { reapedAnswered, reapedDialing };
  }

  async claim(campaign, max) {
    if (!max || max <= 0) return [];
    const campaignId = campaign.id;
    const reservedBy = this.reservedByTag();

    // Antes de reservar novos, recupera o que vazou (crash/kill anterior). Roda na cadência
    // do tick (5s) — barato (UPDATE indexado, no-op quando não há vencidas).
    await this.recoverExpiredReservations(campaignId);

    return this.sequelize.transaction(async (transaction) => {
      // 1) Seleciona candidatos elegíveis, travando as linhas (SKIP LOCKED = ignora as já
      //    travadas por outro worker). Ordena para que o "melhor" telefone de cada lead venha
      //    primeiro; a dedup por lead acontece no passo 2.
      const candidates = await this.sequelize.query(
        `
        SELECT dq.id        AS dialQueueId,
               dq.lead_id   AS leadId,
               dq.phone_id  AS phoneId,
               lp.phone_normalized AS number
        FROM dialer_campaign_dial_queue dq
        INNER JOIN dialer_campaign_lead_phones lp ON lp.id = dq.phone_id
        INNER JOIN dialer_campaign_leads l        ON l.id = dq.lead_id
        WHERE dq.campaign_id = :campaignId
          AND dq.status = 'PENDING'
          AND dq.available_at <= NOW(3)
          AND dq.attempts_count < dq.max_attempts
          AND l.status = 'READY'
          AND lp.is_valid = 1
          AND lp.is_blocked = 0
          AND EXISTS (
              -- Gate: não disca leads de mailing ARQUIVADO (archived_at). EXISTS (não JOIN) p/ o
              -- FOR UPDATE não travar a linha da lista. Em-curso (RESERVED/DIALING/ANSWERED) termina.
              SELECT 1 FROM dialer_campaign_lists cl
              WHERE cl.id = l.list_id AND cl.archived_at IS NULL
          )
          AND NOT EXISTS (
              SELECT 1 FROM dialer_campaign_dial_queue inflight
              WHERE inflight.lead_id = dq.lead_id
                AND inflight.status IN ('RESERVED', 'DIALING')
          )
        ORDER BY dq.priority DESC, dq.attempts_count ASC, dq.available_at ASC, lp.priority_order ASC, dq.id ASC
        FOR UPDATE SKIP LOCKED
        `,
        { replacements: { campaignId }, type: QueryTypes.SELECT, transaction }
      );

      // 2) Dedup: 1 telefone por lead neste claim, respeitando a ordem acima. Limita a `max`.
      const seenLeads = new Set();
      const chosen = [];
      for (const row of candidates) {
        if (chosen.length >= max) break;
        const leadKey = String(row.leadId);
        if (seenLeads.has(leadKey)) continue;
        seenLeads.add(leadKey);
        chosen.push(row);
      }

      if (chosen.length === 0) return [];

      // 3) Reserva os escolhidos (PENDING -> RESERVED) na mesma transação.
      const ids = chosen.map((c) => c.dialQueueId);
      const expiresAt = new Date(Date.now() + this.reservationTtlMs);
      await this.DialQueue.update(
        {
          status: "RESERVED",
          reserved_by: reservedBy,
          reserved_at: new Date(),
          reservation_expires_at: expiresAt,
        },
        { where: { id: ids }, transaction }
      );

      this.log.debug(
        `[DialQueueRepository] claim campaign=${campaignId} max=${max} → ${chosen.length} reservado(s): ` +
          chosen.map((c) => `q#${c.dialQueueId}(lead ${c.leadId}/${c.number})`).join(", ")
      );

      return chosen.map((c) => ({
        leadId: Number(c.leadId),
        number: c.number,
        phoneId: Number(c.phoneId),
        dialQueueId: Number(c.dialQueueId),
      }));
    });
  }

  /** Transição de status de um item da fila (RESERVED->DIALING, etc.). */
  async setStatus(dialQueueId, status, extra = {}) {
    await this.DialQueue.update({ status, ...extra }, { where: { id: dialQueueId } });
  }

  /** Tag de quem reservou — útil para auditoria e para liberar reservas vencidas no futuro. */
  reservedByTag() {
    return `${process.env.HOSTNAME || "dialer"}:${process.pid}`;
  }
}

module.exports = DialQueueRepository;
