/**
 * PendingDialsTracker
 *
 * Rastreia, EM MEMÓRIA, as chamadas que o dialer originou mas ainda não viu chegar
 * na fila (ou já encerraram). Cada entrada tem TTL — se a chamada não materializar
 * em N segundos, é descartada automaticamente para não viciar o cálculo do PacingService.
 *
 * Por que em memória:
 *   - Dados são curtos (segundos a 1 min)
 *   - Reinício do serviço LIMPA o tracker: aceitável porque o próximo tick refaz QueueStatus
 *     e o Asterisk é a fonte da verdade. No pior caso, perdemos a contabilidade de pendentes
 *     por 1 tick (5s) — sem prejuízo real.
 *
 * Por campanha:
 *   - Indexado por campaignId. O mesmo dialer pode gerenciar várias campanhas, cada uma
 *     com sua própria contagem de pendentes.
 *
 * Cada entrada guarda:
 *   - actionId: usado para correlacionar com OriginateResponse depois (estágio futuro)
 *   - number  : o número discado (debug)
 *   - addedAt : Date.now() do momento que entrou — usado para expirar
 *   - timer   : handle do setTimeout que remove automaticamente após TTL
 */
class PendingDialsTracker {
  constructor({ ttlMs, log }) {
    this.ttlMs = ttlMs;
    this.log = log;
    // Map<campaignId, Map<actionId, entry>>
    this.byCampaign = new Map();
  }

  add(campaignId, actionId, number) {
    if (!this.byCampaign.has(campaignId)) {
      this.byCampaign.set(campaignId, new Map());
    }
    const campaignEntries = this.byCampaign.get(campaignId);

    // Auto-remove após TTL para não inflar contadores indefinidamente
    const timer = setTimeout(() => {
      this.remove(campaignId, actionId, "ttl-expired");
    }, this.ttlMs);
    // unref para não impedir o processo de encerrar
    if (typeof timer.unref === "function") timer.unref();

    campaignEntries.set(actionId, {
      actionId,
      number,
      addedAt: Date.now(),
      timer,
    });

    this.log.debug(`[PendingDials] +1 campaign=${campaignId} actionId=${actionId} number=${number} (total=${campaignEntries.size})`);
  }

  remove(campaignId, actionId, reason = "explicit") {
    const campaignEntries = this.byCampaign.get(campaignId);
    if (!campaignEntries) return false;
    const entry = campaignEntries.get(actionId);
    if (!entry) return false;
    clearTimeout(entry.timer);
    campaignEntries.delete(actionId);
    this.log.debug(`[PendingDials] -1 campaign=${campaignId} actionId=${actionId} reason=${reason} (total=${campaignEntries.size})`);
    return true;
  }

  count(campaignId) {
    const campaignEntries = this.byCampaign.get(campaignId);
    return campaignEntries ? campaignEntries.size : 0;
  }

  /**
   * Para debug/inspeção: snapshot de todas as entradas atuais da campanha.
   */
  snapshot(campaignId) {
    const campaignEntries = this.byCampaign.get(campaignId);
    if (!campaignEntries) return [];
    const now = Date.now();
    return Array.from(campaignEntries.values()).map((e) => ({
      actionId: e.actionId,
      number: e.number,
      ageMs: now - e.addedAt,
    }));
  }

  /**
   * Limpa tudo (usado em shutdown).
   */
  clear() {
    for (const campaignEntries of this.byCampaign.values()) {
      for (const entry of campaignEntries.values()) {
        clearTimeout(entry.timer);
      }
    }
    this.byCampaign.clear();
  }
}

module.exports = PendingDialsTracker;
