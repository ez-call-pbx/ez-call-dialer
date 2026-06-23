const { QueryTypes } = require("sequelize");

/**
 * PhonePromotionService — Plano B (gatilho B): promove próximo telefone do lead.
 *
 * Disparado pelo CallTracker quando um attempt termina sem sucesso (NO_ANSWER, BUSY,
 * CONGESTION, CANCEL, FAILED). Procura o próximo telefone elegível do MESMO lead e
 * INSERT uma nova linha PENDING na dial_queue. Se não houver mais nenhum elegível,
 * marca o lead como INVALID (esgotamento — vizinho de BLOCKED no enum).
 *
 * Coexistência com refill streaming:
 *   - Refill (gatilho que enche a fila inicial) usa lead.queued_at IS NULL como filtro.
 *   - PhonePromotion entra em ação DEPOIS do queued_at já estar setado (refill ignora).
 *   - Quando lead esgota, RESETAMOS queued_at = NULL — assim, se telefones forem
 *     reimportados ou desbloqueados depois, o refill volta a considerar o lead.
 *
 * Idempotência:
 *   - UNIQUE (campaign_id, lead_id, phone_id, callback_key) na dial_queue impede que o
 *     mesmo phone vire 2 linhas se PhonePromotion correr 2x para o mesmo attempt.
 *   - Filtro `lp.id != lastPhoneId` evita re-tentar o phone que acabou de falhar.
 *
 * NÃO é chamado para:
 *   - HUNG_UP (atendeu e desligou) — esse é caminho de sucesso/tabulação, não falha.
 *   - ABANDONED — cliente desistiu, não falha de telefone.
 *
 * O PHP TabulationService (SUCCESS) marca phones como SKIPPED — isso desabilita
 * o PhonePromotion naturalmente (phone deixa de ser AVAILABLE).
 */
class PhonePromotionService {
  constructor({ sequelize, log }) {
    this.sequelize = sequelize;
    this.log = log;
  }

  /**
   * Disparado pelo CallTracker em transição final NÃO-sucesso.
   * @param {object} info - { attemptId (db), leadId, phoneId (que falhou), campaignId }
   * @returns {object} { promoted_phone_id, exhausted, reason }
   */
  async promoteNextPhone({ attemptId, leadId, phoneId, campaignId }) {
    if (!leadId || !campaignId) {
      this.log.warn(`[phone-promo] sem leadId/campaignId (attempt=${attemptId}); ignorando`);
      return { exhausted: false, reason: "missing-ids" };
    }

    // Timestamps via NOW(3) do MySQL (NÃO `new Date()` bindado por replacements): o escaping
    // de Date em raw query do Sequelize ignora o `timezone` do DbClient e grava UTC, deixando
    // available_at no futuro → o claim (available_at <= NOW(3)) nunca o pega. NOW(3) é simétrico.

    try {
      return await this.sequelize.transaction(async (t) => {
        // 1) Lê o max_attempts_per_phone da campanha (settings) — fallback 3.
        const [settingsRow] = await this.sequelize.query(
          `SELECT max_attempts_per_phone FROM dialer_campaign_settings
           WHERE campaign_id = :campaignId LIMIT 1`,
          { replacements: { campaignId }, type: QueryTypes.SELECT, transaction: t }
        );
        const maxAttempts = Number(settingsRow?.max_attempts_per_phone) || 3;

        // 1.5) O telefone que FALHOU ainda tem retentativas? attempts_count é incrementado no
        //   createAttempt (não-racy vs o _failOrReschedule, que roda em paralelo). Se < max, o
        //   _failOrReschedule JÁ reagendou ESTE número (+retry_interval) — então NÃO esgota o lead
        //   nem promove: a retentativa do mesmo número vale. Só garante o lead em READY p/ o claim
        //   pegar a retentativa. (Antes: lead de 1 telefone virava INVALID na 1ª falha de N, ignorando
        //   o max_attempts_per_phone.) Só promove/esgota quando o fone que falhou ESTÁ esgotado.
        const [failedDq] = await this.sequelize.query(
          `SELECT attempts_count FROM dialer_campaign_dial_queue
           WHERE lead_id = :leadId AND phone_id = :phoneId LIMIT 1`,
          { replacements: { leadId, phoneId: phoneId || 0 }, type: QueryTypes.SELECT, transaction: t }
        );
        if (failedDq && Number(failedDq.attempts_count) < maxAttempts) {
          await this.sequelize.query(
            `UPDATE dialer_campaign_leads SET status = 'READY', updated_at = NOW(3)
             WHERE id = :leadId AND status NOT IN ('COMPLETED','BLOCKED','SCHEDULED')`,
            { replacements: { leadId }, transaction: t }
          );
          this.log.info(
            `[phone-promo] lead ${leadId}: phone ${phoneId} ainda tem retentativas ` +
              `(${Number(failedDq.attempts_count)}/${maxAttempts}) → mantém READY (sem esgotar)`
          );
          return { exhausted: false, reason: "current-phone-has-retries" };
        }

        // 2) Próximo phone elegível DO MESMO LEAD: AVAILABLE, não bloqueado, válido, != phone que falhou.
        //    ORDER BY priority_order garante "próximo" determinístico.
        const [next] = await this.sequelize.query(
          `
          SELECT id, priority_order
          FROM dialer_campaign_lead_phones
          WHERE lead_id = :leadId
            AND status = 'AVAILABLE'
            AND is_blocked = 0
            AND is_valid = 1
            AND id != :phoneId
          ORDER BY priority_order ASC, id ASC
          LIMIT 1
          FOR UPDATE
          `,
          { replacements: { leadId, phoneId: phoneId || 0 }, type: QueryTypes.SELECT, transaction: t }
        );

        // 3) Sem phone elegível → esgotou. Lead vira INVALID + queued_at=NULL.
        //    Reset do queued_at permite reativação futura (telefones reimportados/desbloqueados).
        if (!next) {
          await this.sequelize.query(
            `UPDATE dialer_campaign_leads
             SET status = 'INVALID', queued_at = NULL, completed_at = NOW(3), updated_at = NOW(3)
             WHERE id = :leadId`,
            { replacements: { leadId }, transaction: t }
          );
          this.log.info(`[phone-promo] lead ${leadId} ESGOTADO (sem mais phones) → INVALID`);
          return { exhausted: true, reason: "no-eligible-phone" };
        }

        // 4) INSERT próxima linha na dial_queue. priority herda do lead.
        //    ON DUPLICATE KEY UPDATE = no-op idempotente (UNIQUE protege).
        const [leadRow] = await this.sequelize.query(
          `SELECT priority FROM dialer_campaign_leads WHERE id = :leadId LIMIT 1`,
          { replacements: { leadId }, type: QueryTypes.SELECT, transaction: t }
        );
        const priority = Number(leadRow?.priority) || 0;

        await this.sequelize.query(
          `
          INSERT INTO dialer_campaign_dial_queue
            (campaign_id, lead_id, phone_id, priority, status, attempts_count, max_attempts, available_at, created_at, updated_at)
          VALUES
            (:campaignId, :leadId, :phoneId, :priority, 'PENDING', 0, :maxAttempts, NOW(3), NOW(3), NOW(3))
          ON DUPLICATE KEY UPDATE
            status        = IF(VALUES(status) = 'PENDING' AND status NOT IN ('RESERVED','DIALING','ANSWERED'), 'PENDING', status),
            available_at  = IF(VALUES(available_at) > available_at, VALUES(available_at), available_at),
            updated_at    = VALUES(updated_at)
          `,
          {
            replacements: { campaignId, leadId, phoneId: next.id, priority, maxAttempts },
            transaction: t,
          }
        );

        // 5) Garante que o lead volta para READY (estado correto p/ o claim do dialer pegar).
        //    Lead pode estar em qualquer status final/intermediário aqui (já que veio de NO_ANSWER).
        //    queued_at fica como está — refill não vai reenfileirar este lead (já está na fila via PhonePromotion).
        await this.sequelize.query(
          `UPDATE dialer_campaign_leads
           SET status = 'READY', updated_at = NOW(3)
           WHERE id = :leadId AND status NOT IN ('COMPLETED','BLOCKED','SCHEDULED','INVALID')`,
          { replacements: { leadId }, transaction: t }
        );

        this.log.info(
          `[phone-promo] lead ${leadId}: phone ${phoneId} falhou → próximo ${next.id} (priority_order=${next.priority_order}) enfileirado`
        );
        return { promoted_phone_id: Number(next.id), exhausted: false };
      });
    } catch (err) {
      this.log.error(`[phone-promo] falha (lead=${leadId} phone=${phoneId}): ${err.message}`);
      return { exhausted: false, error: err.message };
    }
  }
}

module.exports = PhonePromotionService;
