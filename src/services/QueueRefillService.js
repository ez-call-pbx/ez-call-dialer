const { QueryTypes } = require("sequelize");

/**
 * QueueRefillService — Plano B (streaming): preenche dialer_campaign_dial_queue SOB DEMANDA.
 *
 * Substitui o modelo "ativar campanha = materializar 50k linhas". Aqui a dial_queue é um
 * BUFFER pequeno (low/high watermarks proporcionais a agentes disponíveis × aggressiveness),
 * preenchido a cada tick antes do step 01.
 *
 * Por que isso importa:
 *   - Ativar campanha (PHP) = instantâneo, mesmo com 50k leads (só UPDATE em batch dos status).
 *   - A dial_queue reflete o que está PRESTES a ser discado, não acumulado histórico.
 *   - SUCCESS na tabulação não precisa "varrer" milhares de SKIPPED; só as poucas vivas.
 *
 * Regras de elegibilidade do lead para entrar na fila:
 *   - lead.campaign_id = ? AND lead.status = 'READY' AND lead.queued_at IS NULL
 *   - lead deve ter ao menos 1 phone elegível (status='AVAILABLE', is_blocked=0)
 *   - lead sem nenhum phone elegível → status='INVALID', queued_at=NULL (esgotado pelo sistema)
 *
 * Phone escolhido = MIN(priority_order) elegível do lead. Próximos vão entrar pelo
 * PhonePromotionService quando o attempt do primeiro falhar.
 *
 * Watermarks:
 *   LOW  = max(1, ceil(available × aggressiveness × 2))
 *   HIGH = max(LOW, ceil(available × aggressiveness × 5))
 *
 * Se available=0 → ainda mantém LOW=2/HIGH=5 mínimo. Razão: agentes podem chegar entre ticks;
 * ter buffer mínimo evita perder os primeiros 5s de uma janela de discagem.
 *
 * Race-safety:
 *   - SELECT leads ... FOR UPDATE SKIP LOCKED (mesma técnica do claim).
 *   - UNIQUE (campaign_id, lead_id, phone_id, callback_key) na dial_queue impede duplo INSERT
 *     mesmo entre refill e PhonePromotionService rodando concorrente.
 */
class QueueRefillService {
  constructor({ sequelize, models, log }) {
    this.sequelize = sequelize;
    this.models = models;
    this.log = log;
  }

  computeWatermarks(available, aggressiveness) {
    const base = Math.max(0, Number(available) || 0) * Math.max(0.1, Number(aggressiveness) || 1);
    const low = Math.max(2, Math.ceil(base * 2));
    const high = Math.max(low, Math.ceil(base * 5), 5);
    return { low, high };
  }

  /**
   * Reabastece a dial_queue de UMA campanha. Idempotente — chamável a cada tick.
   *
   * @param {object} campaign - { id, aggressiveness, ...settings }
   * @param {number} available - agentes disponíveis nesta campanha (do step 03)
   * @returns {object} resumo p/ telemetria: { pending_before, refilled, exhausted, low, high, skipped }
   */
  async refill(campaign, available) {
    const campaignId = Number(campaign.id);
    const aggressiveness = Number(campaign.aggressiveness) || 1;
    const { low, high } = this.computeWatermarks(available, aggressiveness);

    // 1) Conta pending DISCÁVEL — exclui leads de mailing ARQUIVADO (`archived_at`). Sem isso,
    //    leftovers PENDING de uma lista recém-arquivada entopem o buffer e travam o refill dos
    //    leads ativos. (Arquivar = não disca novas; chamadas em curso terminam — igual ao gate de vigência.)
    const [countRow] = await this.sequelize.query(
      `SELECT COUNT(*) AS c FROM dialer_campaign_dial_queue dq
       WHERE dq.campaign_id = :campaignId AND dq.status = 'PENDING'
         AND EXISTS (
           SELECT 1 FROM dialer_campaign_leads l
           JOIN dialer_campaign_lists cl ON cl.id = l.list_id
           WHERE l.id = dq.lead_id AND cl.archived_at IS NULL
         )`,
      { replacements: { campaignId }, type: QueryTypes.SELECT }
    );
    const pendingBefore = Number(countRow.c) || 0;

    // Buffer suficiente — nada a fazer (custo: 1 SELECT COUNT barato).
    if (pendingBefore >= low) {
      return { pendingBefore, refilled: 0, exhausted: 0, low, high, skipped: true };
    }

    const toFetch = high - pendingBefore;
    let refilled = 0;
    let exhausted = 0;
    // Timestamps via NOW(3) do MySQL (NÃO `new Date()` bindado por replacements):
    // o escaping de Date em raw query do Sequelize ignora o `timezone` do DbClient e grava
    // em UTC, deixando available_at ~3h no futuro → o claim (available_at <= NOW(3)) nunca o
    // pega e a campanha fica "ACTIVE mas não disca". NOW(3) mantém escrita/leitura simétricas.

    // 2) Loop transacional: pega N leads, escolhe 1 phone elegível cada, INSERT na fila.
    // Cada lead em sua própria transação curta (igual ao LeadImportProcessor) para que falha
    // num lead específico não derrube o refill inteiro.
    const candidates = await this.sequelize.query(
      `
      SELECT l.id, l.priority
      FROM dialer_campaign_leads l
      WHERE l.campaign_id = :campaignId
        AND l.status = 'READY'
        AND l.queued_at IS NULL
        AND EXISTS (
          SELECT 1 FROM dialer_campaign_lists cl
          WHERE cl.id = l.list_id AND cl.archived_at IS NULL
        )
      ORDER BY l.priority DESC, l.id ASC
      LIMIT :toFetch
      FOR UPDATE SKIP LOCKED
      `,
      { replacements: { campaignId, toFetch }, type: QueryTypes.SELECT }
    );

    if (candidates.length === 0) {
      return { pendingBefore, refilled: 0, exhausted: 0, low, high, skipped: false };
    }

    // settings.maxAttemptsPerPhone (com fallback) — replicado por phone enfileirado.
    // CampaignRepository devolve aninhado em `settings`; aceitamos top-level como fallback.
    const maxAttempts =
      Number(campaign?.settings?.maxAttemptsPerPhone) ||
      Number(campaign?.maxAttemptsPerPhone) ||
      3;

    for (const lead of candidates) {
      try {
        await this.sequelize.transaction(async (t) => {
          // Próximo phone elegível do lead = menor priority_order, AVAILABLE, não bloqueado
          const [phoneRow] = await this.sequelize.query(
            `
            SELECT id, priority_order
            FROM dialer_campaign_lead_phones
            WHERE lead_id = :leadId
              AND status = 'AVAILABLE'
              AND is_blocked = 0
              AND is_valid = 1
            ORDER BY priority_order ASC, id ASC
            LIMIT 1
            `,
            { replacements: { leadId: lead.id }, type: QueryTypes.SELECT, transaction: t }
          );

          if (!phoneRow) {
            // Esgotado pelo sistema (nenhum phone elegível). Vira INVALID com queued_at NULL.
            await this.sequelize.query(
              `UPDATE dialer_campaign_leads
               SET status = 'INVALID', queued_at = NULL, updated_at = NOW(3)
               WHERE id = :leadId`,
              { replacements: { leadId: lead.id }, transaction: t }
            );
            exhausted++;
            return;
          }

          // INSERT na dial_queue. ON DUPLICATE KEY UPDATE = no-op por segurança vs corrida
          // com PhonePromotionService (UNIQUE protege e ON DUP nos deixa idempotentes).
          await this.sequelize.query(
            `
            INSERT INTO dialer_campaign_dial_queue
              (campaign_id, lead_id, phone_id, priority, status, attempts_count, max_attempts, available_at, created_at, updated_at)
            VALUES
              (:campaignId, :leadId, :phoneId, :priority, 'PENDING', 0, :maxAttempts, NOW(3), NOW(3), NOW(3))
            ON DUPLICATE KEY UPDATE updated_at = VALUES(updated_at)
            `,
            {
              replacements: {
                campaignId,
                leadId: lead.id,
                phoneId: phoneRow.id,
                priority: Number(lead.priority) || 0,
                maxAttempts,
              },
              transaction: t,
            }
          );

          // Marca lead como enfileirado (refill ignora desse ponto em diante)
          await this.sequelize.query(
            `UPDATE dialer_campaign_leads SET queued_at = NOW(3), updated_at = NOW(3) WHERE id = :leadId`,
            { replacements: { leadId: lead.id }, transaction: t }
          );

          refilled++;
        });
      } catch (err) {
        this.log.warn(`[refill] falha no lead ${lead.id} (campaign ${campaignId}): ${err.message}`);
        // segue o loop — outros leads não são afetados
      }
    }

    this.log.info(
      `[refill] campaign=${campaignId} pending=${pendingBefore}/${low} → refilled=${refilled} exhausted=${exhausted} (high=${high})`
    );

    return { pendingBefore, refilled, exhausted, low, high, skipped: false };
  }
}

module.exports = QueueRefillService;
