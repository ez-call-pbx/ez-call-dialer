/**
 * StuckReaper (deep reaper) — Plano B, hardening.
 *
 * Job periódico FORA do tick de 5s (que só processa campanhas ACTIVE). Roda all-campaigns e
 * orquestra 3 passos idempotentes, nesta ordem (a reconciliação lê a dial_queue já terminalizada
 * pelo backstop):
 *   1. recoverExpiredReservations(null) — reclaim+cap em TODAS as campanhas.
 *   2. reapStaleInFlight(maxCallAgeMs)   — backstop de duração (ANSWERED/DIALING velho → terminal).
 *   3. reconcileAll()                    — alinha lead.status preso em todas as campanhas.
 *
 * Cada passo é isolado (try/catch): um erro loga warn e NÃO impede os demais nem derruba o serviço.
 *
 * @module services/StuckReaper
 */

class StuckReaper {
  constructor({ dialQueueRepository, leadStatusReconciler, log, intervalMs = 300000, maxCallAgeMs = 3600000 }) {
    this.dialQueueRepository = dialQueueRepository;
    this.leadStatusReconciler = leadStatusReconciler;
    this.log = log;
    this.intervalMs = intervalMs;
    this.maxCallAgeMs = maxCallAgeMs;
    this._timer = null;
  }

  async runOnce() {
    // 1) reclaim all-campaigns (reserva vencida → PENDING / FAILED se esgotada).
    try {
      await this.dialQueueRepository.recoverExpiredReservations(null);
    } catch (e) {
      this.log.warn(`[reaper] reclaim falhou: ${e.message}`);
    }
    // 2) backstop de duração (ANSWERED/DIALING parado > maxCallAgeMs → terminal).
    try {
      await this.dialQueueRepository.reapStaleInFlight(this.maxCallAgeMs);
    } catch (e) {
      this.log.warn(`[reaper] backstop falhou: ${e.message}`);
    }
    // 3) reconcilia lead.status preso em todas as campanhas.
    try {
      await this.leadStatusReconciler.reconcileAll();
    } catch (e) {
      this.log.warn(`[reaper] reconcile falhou: ${e.message}`);
    }
  }

  start() {
    if (!this.intervalMs || this.intervalMs <= 0) {
      this.log.info("StuckReaper desativado (DIALER_REAPER_INTERVAL_MS=0)");
      return;
    }
    this.log.info(`StuckReaper iniciado (intervalo=${this.intervalMs}ms, teto=${this.maxCallAgeMs}ms)`);
    this._timer = setInterval(() => {
      this.runOnce().catch((e) => this.log.error(`[reaper] runOnce: ${e.message}`));
    }, this.intervalMs);
    // unref: não impede o processo de encerrar.
    if (typeof this._timer.unref === "function") this._timer.unref();
  }

  stop() {
    if (this._timer) {
      clearInterval(this._timer);
      this._timer = null;
    }
  }
}

module.exports = StuckReaper;
