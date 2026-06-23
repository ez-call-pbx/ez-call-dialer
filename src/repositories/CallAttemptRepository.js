const { QueryTypes } = require("sequelize");

/**
 * CallAttemptRepository — persiste tentativas em dialer_campaign_call_attempts e
 * mantém os status correlatos da fila/lead/phone (substitui MockNumberStatusRepository).
 *
 * Mantém a assinatura update/updateBulk do mock (steps 06 ainda chamam updateBulk para
 * marcar DIALING), mas agora grava em banco em vez de num Map em memória.
 *
 * Fase 1 (Cenário A): cobre o caminho feliz da originação:
 *   - createAttempt(): cria a tentativa (status CREATED→ORIGINATED) e marca a fila DIALING + lead DIALING.
 *   - attachAsterisk(): grava action_id/uniqueid/linkedid quando a OriginateResponse chega.
 *
 * NÃO cobre tabulação/sucesso/multi-telefone (Cenários B/C) — virá depois do Cenário A validar.
 */
class CallAttemptRepository {
  constructor({ sequelize, models, log }) {
    this.sequelize = sequelize;
    this.Attempt = models.CampaignCallAttempt;
    this.DialQueue = models.CampaignDialQueue;
    this.Lead = models.CampaignLead;
    this.Phone = models.CampaignLeadPhone;
    this.Settings = models.CampaignSettings; // p/ ler retry_interval_minutes no reagendamento
    this.log = log;
  }

  /**
   * Cria a tentativa para um item já reservado e move os estados para "discando".
   * Tudo numa transação: attempt criado + fila DIALING + lead DIALING + phone DIALING.
   *
   * @returns {object} attempt criado (instância) — id usado para correlação posterior.
   */
  async createAttempt({ campaignId, leadId, phoneId, dialQueueId, number, actionId, extension = null, agentId = null }) {
    return this.sequelize.transaction(async (transaction) => {
      // Carimbo de reciclagem: a ligação herda a rodada atual do lead (NULL = 1ª passada).
      const [leadRow] = await this.sequelize.query(
        "SELECT current_recycle_id FROM dialer_campaign_leads WHERE id = :leadId",
        { replacements: { leadId }, type: QueryTypes.SELECT, transaction }
      );
      const recycleId = leadRow ? leadRow.current_recycle_id : null;

      const attempt = await this.Attempt.create(
        {
          campaign_id: campaignId,
          lead_id: leadId,
          phone_id: phoneId,
          dial_queue_id: dialQueueId,
          agent_id: agentId,
          extension,
          phone: number,
          phone_normalized: number,
          asterisk_action_id: actionId,
          status: "ORIGINATED",
          started_at: new Date(),
          recycle_id: recycleId,
        },
        { transaction }
      );

      await this.DialQueue.update(
        { status: "DIALING", last_attempt_id: attempt.id, attempts_count: this.sequelize.literal("attempts_count + 1") },
        { where: { id: dialQueueId }, transaction }
      );
      await this.Lead.update(
        { status: "DIALING", last_attempt_at: new Date(), attempts_count: this.sequelize.literal("attempts_count + 1") },
        { where: { id: leadId }, transaction }
      );
      await this.Phone.update(
        { status: "DIALING", last_attempt_at: new Date(), attempts_count: this.sequelize.literal("attempts_count + 1") },
        { where: { id: phoneId }, transaction }
      );

      this.log.debug(
        `[CallAttemptRepository] attempt#${attempt.id} criado (campaign=${campaignId} lead=${leadId} phone=${phoneId} q#${dialQueueId} number=${number} action=${actionId})`
      );
      return attempt;
    });
  }

  /** Grava identificadores Asterisk quando a OriginateResponse chega (correlação por actionId). */
  async attachAsterisk(attemptId, { uniqueid = null, linkedid = null } = {}) {
    await this.Attempt.update(
      { asterisk_uniqueid: uniqueid, asterisk_linkedid: linkedid },
      { where: { id: attemptId } }
    );
  }

  /**
   * Aplica uma transição de estado da chamada (decidida pelo CallTracker a partir dos eventos
   * AMI do Stream) ao banco: atualiza o attempt e, opcionalmente, a fila e o lead.
   *
   * O CallTracker é o dono da máquina de estado; aqui só persistimos o patch que ele entrega.
   * Tudo numa transação para attempt + fila + lead ficarem coerentes.
   *
   * @param {object} p
   * @param {number} p.attemptId      - dialer_campaign_call_attempts.id
   * @param {number} [p.dialQueueId]  - dialer_campaign_dial_queue.id (atualiza fila se vier)
   * @param {number} [p.leadId]       - dialer_campaign_leads.id (atualiza lead se vier)
   * @param {object} p.attempt        - colunas a setar no attempt (status, answered_at, ...)
   * @param {string} [p.dialQueueStatus] - novo status da fila
   * @param {string} [p.leadStatus]      - novo status do lead
   */
  async applyTransition({ attemptId, dialQueueId = null, leadId = null, attempt = {}, dialQueueStatus = null, leadStatus = null }) {
    await this.sequelize.transaction(async (transaction) => {
      if (Object.keys(attempt).length > 0) {
        await this.Attempt.update(attempt, { where: { id: attemptId }, transaction });
      }

      if (dialQueueId != null && dialQueueStatus === "FAILED") {
        // Retentativa "esgotar telefones, depois repetir" (Abordagem A — reciclar item):
        // uma falha NÃO encerra o item definitivamente enquanto houver tentativas. O item
        // volta a PENDING com available_at no futuro (+retry_interval), e a ordenação do claim
        // (attempts_count ASC) garante que os OUTROS telefones do lead, ainda não tentados,
        // sejam discados ANTES desta retentativa. Só vira FAILED definitivo ao esgotar max_attempts.
        // attempts_count NÃO é incrementado aqui (já foi no createAttempt, no momento do Originate).
        await this._failOrReschedule(dialQueueId, transaction);
      } else if (dialQueueId != null && dialQueueStatus) {
        await this.DialQueue.update({ status: dialQueueStatus }, { where: { id: dialQueueId }, transaction });
      }

      if (leadId != null && leadStatus) {
        await this.Lead.update({ status: leadStatus }, { where: { id: leadId }, transaction });
      }
    });
  }

  /**
   * Decide entre RETENTAR (volta PENDING com available_at futuro) ou ESGOTAR (FAILED definitivo)
   * um item de fila que acabou de falhar. Lê attempts_count/max_attempts do próprio item e
   * retry_interval_minutes das settings da campanha.
   */
  async _failOrReschedule(dialQueueId, transaction) {
    const item = await this.DialQueue.findByPk(dialQueueId, { transaction });
    if (!item) return;

    if (item.attempts_count < item.max_attempts) {
      // Ainda há tentativas: reagenda. retry_interval segura a próxima tentativa DESTE número
      // tempo suficiente para os demais telefones do lead (available_at imediato) irem antes.
      const retryMin = await this._retryIntervalMinutes(item.campaign_id, transaction);
      const availableAt = new Date(Date.now() + retryMin * 60 * 1000);
      await this.DialQueue.update(
        { status: "PENDING", available_at: availableAt, reserved_by: null, reserved_at: null, reservation_expires_at: null },
        { where: { id: dialQueueId }, transaction }
      );
      this.log.debug(`[CallAttemptRepository] q#${dialQueueId} falhou (att=${item.attempts_count}/${item.max_attempts}) → reagendado p/ ${availableAt.toISOString()}`);
    } else {
      // Esgotou as tentativas deste número → FAILED definitivo.
      await this.DialQueue.update({ status: "FAILED" }, { where: { id: dialQueueId }, transaction });
      this.log.debug(`[CallAttemptRepository] q#${dialQueueId} esgotou tentativas (${item.attempts_count}/${item.max_attempts}) → FAILED`);
    }
  }

  /** retry_interval_minutes das settings da campanha (default 60 se não houver settings). */
  async _retryIntervalMinutes(campaignId, transaction) {
    if (!this.Settings) return 60;
    const s = await this.Settings.findOne({ where: { campaign_id: campaignId }, transaction });
    return s && s.retry_interval_minutes != null ? Number(s.retry_interval_minutes) : 60;
  }

  // ----- Compat com a interface do mock (step 06 chama updateBulk para "DIALING") -----
  // No fluxo novo, o status DIALING já é setado dentro de createAttempt(). Mantemos
  // updateBulk como no-op informativo para não quebrar o step 06 enquanto ele existir.
  async updateBulk(updates) {
    this.log.debug(`[CallAttemptRepository] updateBulk (no-op: status gerido em createAttempt) x${updates.length}`);
  }

  async update() {
    /* no-op: ver updateBulk */
  }
}

module.exports = CallAttemptRepository;
