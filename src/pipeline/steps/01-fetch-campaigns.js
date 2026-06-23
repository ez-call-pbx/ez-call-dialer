/**
 * Step 01 — Busca campanhas ativas.
 *
 * Input do context que usa:
 *   - tick.deps.campaignRepository
 *
 * O que faz:
 *   - chama `findActive()` no repositório (mock no MVP, banco depois)
 *
 * Output (escreve em `tick`):
 *   - tick.campaigns: Array<Campaign>
 *
 * Nota: este step NÃO faz por-campanha. Roda 1x por tick, antes do loop.
 */
async function fetchCampaigns(tick) {
  const { log, campaignRepository } = tick.deps;

  const campaigns = await campaignRepository.findActive();
  tick.campaigns = campaigns;

  log.info(`[step 01] fetchActiveCampaigns: ${campaigns.length} campanha(s)`);
  for (const c of campaigns) {
    log.info(`  - ${c.id} (queue=${c.queueName}, aggressiveness=${c.aggressiveness})`);
  }

  return tick;
}

module.exports = fetchCampaigns;
