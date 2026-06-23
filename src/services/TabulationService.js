const { Op } = require("sequelize");

/**
 * TabulationService — aplica uma disposition (qualificação) a um attempt e executa a
 * consequência no domínio: regra de sucesso, bloqueio, callback ou retentativa.
 *
 * É o coração do Cenário C do handoff. Tudo roda numa transação para que attempt + lead +
 * telefones + fila + histórico fiquem coerentes (ou nada muda).
 *
 * Regra de SUCESSO (disposition.is_success = 1):
 *   1. lead.status = COMPLETED + successful_phone_id/attempt_id/successful_at/completed_at
 *   2. telefone bem-sucedido → ANSWERED (+ successful_at)
 *   3. demais telefones elegíveis do lead → SKIPPED
 *   4. itens restantes da fila do lead → SKIPPED (não originar mais para esse lead)
 *
 * Outras ações:
 *   blocks_lead       → lead BLOCKED; telefones e fila do lead cancelados
 *   blocks_phone      → só o telefone vira BLOCKED (lead segue para outros telefones)
 *   requires_callback → cria dialer_campaign_callbacks + lead SCHEDULED
 *   is_final (sem is_success) → lead COMPLETED (encerrado sem sucesso, ex.: "Sem interesse")
 *   nenhuma das acima → lead volta a READY (permite próxima tentativa/telefone)
 *
 * SEMPRE registra uma linha em dialer_campaign_disposition_history (auditoria, nunca deletada)
 * e grava last_disposition_id no attempt e na fila.
 */
class TabulationService {
  constructor({ sequelize, models, log }) {
    this.sequelize = sequelize;
    this.m = models;
    this.log = log;
  }

  /**
   * @param {object} p
   * @param {number} p.attemptId       - attempt a ser tabulado (obrigatório)
   * @param {number} p.dispositionId   - qualificação escolhida (obrigatório)
   * @param {number} [p.agentId]       - quem tabulou
   * @param {string} [p.extension]     - ramal de quem tabulou
   * @param {string} [p.notes]         - observação livre
   * @param {string} [p.callbackAt]    - ISO datetime do callback (se requires_callback)
   * @returns {object} resumo do que mudou
   */
  async apply({ attemptId, dispositionId, agentId = null, extension = null, notes = null, callbackAt = null }) {
    if (!attemptId) throw this._badRequest("attemptId é obrigatório");
    if (!dispositionId) throw this._badRequest("dispositionId é obrigatório");

    return this.sequelize.transaction(async (t) => {
      const attempt = await this.m.CampaignCallAttempt.findByPk(attemptId, { transaction: t });
      if (!attempt) throw this._notFound(`attempt ${attemptId} não encontrado`);

      const disposition = await this.m.CampaignDisposition.findByPk(dispositionId, { transaction: t });
      if (!disposition) throw this._notFound(`disposition ${dispositionId} não encontrada`);
      if (Number(disposition.campaign_id) !== Number(attempt.campaign_id)) {
        throw this._badRequest("disposition não pertence à campanha do attempt");
      }

      const campaignId = Number(attempt.campaign_id);
      const leadId = Number(attempt.lead_id);
      const phoneId = Number(attempt.phone_id);
      const now = new Date();

      // 1) marca a disposition no attempt + fila
      await this.m.CampaignCallAttempt.update(
        { disposition_id: dispositionId },
        { where: { id: attemptId }, transaction: t }
      );
      await this.m.CampaignDialQueue.update(
        { last_disposition_id: dispositionId },
        { where: { id: attempt.dial_queue_id }, transaction: t }
      );

      let outcome = "RETRY";

      if (disposition.is_success) {
        outcome = "SUCCESS";
        await this._applySuccess(t, { campaignId, leadId, phoneId, attemptId, now });
      } else if (disposition.blocks_lead) {
        outcome = "BLOCKED_LEAD";
        await this._blockLead(t, { leadId, now });
      } else if (disposition.requires_callback) {
        outcome = "CALLBACK";
        await this._scheduleCallback(t, { campaignId, leadId, phoneId, dispositionId, agentId, extension, callbackAt, now });
      } else if (disposition.blocks_phone) {
        outcome = "BLOCKED_PHONE";
        await this._blockPhone(t, { leadId, phoneId, now });
      } else if (disposition.is_final) {
        outcome = "FINAL";
        await this.m.CampaignLead.update(
          { status: "COMPLETED", current_disposition_id: dispositionId, completed_at: now },
          { where: { id: leadId }, transaction: t }
        );
      } else {
        // sem ação especial → libera o lead p/ próxima tentativa/telefone
        await this.m.CampaignLead.update(
          { status: "READY", current_disposition_id: dispositionId },
          { where: { id: leadId }, transaction: t }
        );
      }

      // 2) histórico (sempre)
      await this.m.CampaignDispositionHistory.create(
        {
          campaign_id: campaignId, lead_id: leadId, phone_id: phoneId,
          attempt_id: attemptId, disposition_id: dispositionId,
          agent_id: agentId, extension, notes,
        },
        { transaction: t }
      );

      this.log.info(`[tabulation] attempt=${attemptId} disposition=${dispositionId} (${disposition.name}) → ${outcome}`);
      return { attemptId, dispositionId, disposition: disposition.name, outcome, leadId, phoneId };
    });
  }

  // ── Regra de sucesso ──
  async _applySuccess(t, { leadId, phoneId, attemptId, now }) {
    // lead concluído + ponteiros de sucesso
    await this.m.CampaignLead.update(
      {
        status: "COMPLETED",
        successful_phone_id: phoneId,
        successful_attempt_id: attemptId,
        successful_at: now,
        completed_at: now,
      },
      { where: { id: leadId }, transaction: t }
    );
    // telefone vencedor → ANSWERED
    await this.m.CampaignLeadPhone.update(
      { status: "ANSWERED", successful_at: now },
      { where: { id: phoneId }, transaction: t }
    );
    // demais telefones elegíveis do lead → SKIPPED
    await this.m.CampaignLeadPhone.update(
      { status: "SKIPPED" },
      {
        where: {
          lead_id: leadId,
          id: { [Op.ne]: phoneId },
          status: { [Op.in]: ["AVAILABLE", "DIALING", "NO_ANSWER", "BUSY", "FAILED"] },
        },
        transaction: t,
      }
    );
    // itens restantes da fila do lead → SKIPPED (não originar mais)
    await this.m.CampaignDialQueue.update(
      { status: "SKIPPED" },
      {
        where: {
          lead_id: leadId,
          status: { [Op.in]: ["PENDING", "RESERVED", "DIALING", "ANSWERED", "FAILED"] },
        },
        transaction: t,
      }
    );
  }

  // ── Bloqueios ──
  async _blockLead(t, { leadId, now }) {
    await this.m.CampaignLead.update(
      { status: "BLOCKED", completed_at: now },
      { where: { id: leadId }, transaction: t }
    );
    await this.m.CampaignLeadPhone.update(
      { status: "SKIPPED" },
      { where: { lead_id: leadId, status: { [Op.in]: ["AVAILABLE", "DIALING"] } }, transaction: t }
    );
    await this.m.CampaignDialQueue.update(
      { status: "CANCELED" },
      { where: { lead_id: leadId, status: { [Op.in]: ["PENDING", "RESERVED", "DIALING"] } }, transaction: t }
    );
  }

  async _blockPhone(t, { leadId, phoneId, now }) {
    await this.m.CampaignLeadPhone.update(
      { status: "BLOCKED", is_blocked: true },
      { where: { id: phoneId }, transaction: t }
    );
    // o lead segue tentando outros telefones
    await this.m.CampaignLead.update(
      { status: "READY" },
      { where: { id: leadId }, transaction: t }
    );
  }

  // ── Callback ──
  async _scheduleCallback(t, { campaignId, leadId, phoneId, dispositionId, agentId, extension, callbackAt, now }) {
    const scheduledAt = callbackAt ? new Date(callbackAt) : new Date(now.getTime() + 60 * 60 * 1000); // default +1h
    await this.m.CampaignCallback.create(
      {
        campaign_id: campaignId, lead_id: leadId, phone_id: phoneId,
        disposition_id: dispositionId, agent_id: agentId, extension,
        scheduled_at: scheduledAt, status: "PENDING",
      },
      { transaction: t }
    );
    await this.m.CampaignLead.update(
      { status: "SCHEDULED", current_disposition_id: dispositionId, next_attempt_at: scheduledAt },
      { where: { id: leadId }, transaction: t }
    );
  }

  _badRequest(msg) {
    const e = new Error(msg);
    e.status = 422; e.code = "BAD_REQUEST";
    return e;
  }
  _notFound(msg) {
    const e = new Error(msg);
    e.status = 404; e.code = "NOT_FOUND";
    return e;
  }
}

module.exports = TabulationService;
