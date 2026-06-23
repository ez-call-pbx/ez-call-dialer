/**
 * Step 03 — Quantos agentes disponíveis nesta fila?
 *
 * Input do campaign context:
 *   - campaign.snapshot (do step 02)
 *   - tick.deps.agentAvailabilityService
 *
 * Output (escreve em `campaign`):
 *   - campaign.availability: { available, reasoning }
 *
 * Hoje é simples (encapsula counts.availableMembers), mas no futuro pode aplicar:
 *   - DND
 *   - wrap-up time
 *   - skills
 *   - janela preditiva
 */
async function calcAvailability(tick, campaign) {
  const { log, agentAvailabilityService } = tick.deps;

  // wrap-up cooldown: piso de indisponibilidade do ramal após uma chamada ANSWERED do dialer.
  // Vem de dialer_campaign_settings.wrapup_time_seconds (CampaignRepository → campaign.config.settings).
  // 0 → sem cooldown (comportamento atual).
  const wrapupMs = (campaign.config.settings?.wrapupSeconds || 0) * 1000;

  campaign.availability = agentAvailabilityService.computeAvailable(campaign.snapshot, wrapupMs);

  log.info(`[step 03] availability: ${campaign.availability.reasoning}`);
  return campaign;
}

module.exports = calcAvailability;
