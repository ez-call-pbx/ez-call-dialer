/**
 * Step 04b — Reabastece a dial_queue desta campanha sob demanda (Plano B streaming).
 *
 * Roda entre 04-calc-to-dial e 05-pick-numbers — neste ponto já temos `available` real
 * (step 03) para dimensionar low/high watermarks proporcional à carga.
 *
 * Comportamento:
 *   - Se buffer atual já cobre LOW → no-op (skipped:true).
 *   - Senão promove leads READY+queued_at IS NULL para a fila (1 phone prioritário cada).
 *   - Leads sem phone elegível → status='INVALID' (esgotamento).
 *
 * Escreve em `campaign.refill` para o SnapshotPublisher expor no monitor.
 *
 * Falha aqui NÃO derruba a campanha — o step 05 (claim) lida com fila vazia naturalmente
 * (retorna [] e o tick passa em paz).
 */
async function refillDialQueue(tick, campaign) {
  const { log, queueRefillService } = tick.deps;

  if (!queueRefillService) {
    // Dialer em modo mock (sem refill service injetado) — segue como antes.
    campaign.refill = { skipped: true, reason: "no-service" };
    return campaign;
  }

  const available = campaign.availability?.available ?? 0;

  try {
    campaign.refill = await queueRefillService.refill(campaign.config, available);
    // Log enxuto por tick — facilita rastrear quando o refill no-op vs ativo.
    const r = campaign.refill;
    log.info(
      `[step 04b] refill: pending=${r.pendingBefore ?? "?"}/${r.low ?? "?"} ` +
        `refilled=${r.refilled ?? 0} exhausted=${r.exhausted ?? 0}` +
        (r.skipped ? " (buffer ok)" : "")
    );
  } catch (err) {
    log.error(`[step 04b] refill falhou (campaign ${campaign.config.id}): ${err.message}`);
    campaign.refill = { error: err.message };
  }

  return campaign;
}

module.exports = refillDialQueue;
