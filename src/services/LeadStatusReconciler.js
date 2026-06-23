/**
 * LeadStatusReconciler (Plano B)
 *
 * Alinha `lead.status` preso à verdade da `dial_queue`. Um lead fica "preso" quando o ciclo
 * de vida de um attempt não fecha (evento AMI perdido / crash): o `createAttempt` setou
 * `lead.status='DIALING'` e nada o corrigiu. A `dial_queue` se auto-cura via
 * `recoverExpiredReservations`, mas NÃO mexe no `lead.status` — este serviço fecha esse gap.
 *
 * Roda no tick (por campanha). Reconciliação PURA: deriva o status do lead pela `dial_queue`,
 * sem tomar decisão de discagem (isso é do ciclo de vida + cap).
 *
 * @module services/LeadStatusReconciler
 */

const { QueryTypes } = require("sequelize");

class LeadStatusReconciler {
  constructor({ sequelize, log, graceMs = 120000 }) {
    this.sequelize = sequelize;
    this.log = log;
    // grace: lead recém-marcado DIALING não é tocado (evita corrida com attempt em criação).
    this.graceMs = graceMs;
  }

  /**
   * Reconcilia leads presos de uma campanha.
   * @returns {Promise<{reconciled:number, byStatus:object}>}
   */
  async reconcile(campaignId) {
    const graceSec = Math.round(this.graceMs / 1000);

    // Presos: SÓ DIALING (lead atendido fica para a TABULAÇÃO, não p/ o reconciler — Gap B),
    // sem item em-voo (RESERVED/DIALING/ANSWERED) e parados > grace.
    // graceSec aplicado via NOW(3) do banco (não `new Date()` bindado — evita skew de timezone).
    const stuck = await this.sequelize.query(
      `
      SELECT l.id AS id,
             SUM(dq.status = 'PENDING')   AS pend,
             SUM(dq.status = 'COMPLETED') AS comp,
             SUM(dq.id IS NOT NULL)       AS total
      FROM dialer_campaign_leads l
      LEFT JOIN dialer_campaign_dial_queue dq
        ON dq.lead_id = l.id AND dq.campaign_id = :campaignId
      WHERE l.campaign_id = :campaignId
        AND l.status = 'DIALING'
        AND l.updated_at < DATE_SUB(NOW(3), INTERVAL :graceSec SECOND)
        AND l.id NOT IN (
          -- "em-voo" = lead com item RESERVED/DIALING (discando) ou ANSWERED (atendido em curso).
          -- Reconcilia só DIALING SEM item em-voo (createAttempt marcou DIALING mas o evento de
          -- fim se perdeu). Lead atendido (em tabulação) NÃO entra no escopo — é dono da tabulação (Gap B).
          SELECT lead_id FROM dialer_campaign_dial_queue
          WHERE campaign_id = :campaignId AND status IN ('RESERVED', 'DIALING', 'ANSWERED')
        )
      GROUP BY l.id
      `,
      { replacements: { campaignId, graceSec }, type: QueryTypes.SELECT }
    );

    if (!stuck || stuck.length === 0) return { reconciled: 0, byStatus: {} };

    const byStatus = {};
    for (const row of stuck) {
      const next = this._derive(row);
      await this.sequelize.query(
        `UPDATE dialer_campaign_leads SET status = :next, updated_at = NOW(3)
         WHERE id = :id AND status = 'DIALING'`,
        { replacements: { next, id: row.id } }
      );
      byStatus[next] = (byStatus[next] || 0) + 1;
    }

    this.log.warn(
      `[reconciler] campaign=${campaignId}: ${stuck.length} lead(s) preso(s) reconciliado(s) ${JSON.stringify(byStatus)}`
    );
    return { reconciled: stuck.length, byStatus };
  }

  /**
   * Variante all-campaigns: lista os campaign_id DISTINTOS com lead candidato a preso e roda o
   * `reconcile(campaignId)` (já testado) para cada um. Usado pelo deep reaper (fora do tick),
   * cobrindo campanhas não-ACTIVE que o tick não processa.
   * @returns {Promise<{reconciled:number, byStatus:object, campaigns:number}>}
   */
  async reconcileAll() {
    const graceSec = Math.round(this.graceMs / 1000);
    const rows = await this.sequelize.query(
      `SELECT DISTINCT campaign_id AS campaignId
         FROM dialer_campaign_leads
        WHERE status = 'DIALING'
          AND updated_at < DATE_SUB(NOW(3), INTERVAL :graceSec SECOND)`,
      { replacements: { graceSec }, type: QueryTypes.SELECT }
    );

    let reconciled = 0;
    const byStatus = {};
    for (const row of rows) {
      // try/catch POR campanha: uma campanha que falha (ex.: erro de banco) não pode impedir
      // as demais nessa rodada — senão uma campanha problemática bloquearia o reconcile da
      // "cauda" a cada ciclo do reaper.
      try {
        const res = await this.reconcile(row.campaignId);
        reconciled += res.reconciled;
        for (const [k, v] of Object.entries(res.byStatus)) {
          byStatus[k] = (byStatus[k] || 0) + v;
        }
      } catch (err) {
        this.log.warn(`[reconciler] reconcile campaign=${row.campaignId} falhou: ${err.message}`);
      }
    }
    return { reconciled, byStatus, campaigns: rows.length };
  }

  /** Precedência: PENDING→READY; COMPLETED→COMPLETED (contato feito vence); tem item→INVALID; sem item→READY. */
  _derive(row) {
    const pend = Number(row.pend) || 0;
    const comp = Number(row.comp) || 0;
    const total = Number(row.total) || 0;
    if (pend > 0) return "READY";
    if (comp > 0) return "COMPLETED";
    if (total > 0) return "INVALID"; // tem item, nenhum PENDING/COMPLETED/em-voo → todos FAILED
    return "READY"; // sem item de fila
  }
}

module.exports = LeadStatusReconciler;
