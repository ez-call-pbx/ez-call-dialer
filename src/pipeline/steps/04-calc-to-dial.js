/**
 * Step 04 — Calcula quantas chamadas disparar agora.
 *
 * Input do campaign context:
 *   - campaign.config         → aggressiveness
 *   - campaign.snapshot.counts → waiting
 *   - campaign.availability   → available
 *   - tick.deps.pendingDials  → quantos Originates pendentes
 *   - tick.deps.queueService  → TMA (mock no MVP)
 *   - tick.deps.pacingService → fórmula
 *
 * Output (escreve em `campaign`):
 *   - campaign.pacing: { toDial, effectiveLoad, deficit, formula }
 */
async function calcToDial(tick, campaign) {
  const { log, pendingDials, queueService, pacingService } = tick.deps;

  const aggressiveness = campaign.config.aggressiveness ?? tick.deps.defaultAggressiveness;
  const averageTalkTime = await queueService.getAverageTalkTime(campaign.config.queueName);

  campaign.pacing = pacingService.compute({
    available: campaign.availability.available,
    waiting: campaign.snapshot.counts.waiting,
    pendingDials: pendingDials.count(campaign.config.id),
    aggressiveness,
    averageTalkTime,
  });

  log.info(`[step 04] calcToDial: ${campaign.pacing.formula}`);
  return campaign;
}

module.exports = calcToDial;
