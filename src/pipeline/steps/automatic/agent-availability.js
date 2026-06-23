/**
 * Step (automático) — disponibilidade por AGENTES DA CAMPANHA + pacing 1:1.
 *
 * Substitui os steps 02/03/04 do fluxo de fila (no automático não há fila):
 *   - roster = dialer_campaign_agents (ACTIVE) via CampaignRepository.getActiveAgentExtensions
 *   - disponíveis = quantos desses ramais estão IDLE (AgentStateService.isAvailable)
 *   - pacing 1:1 = PacingService com waiting=0 e aggressiveness=1.0
 *
 * Escreve campaign.availability ({available, availableExtensions, source}) e campaign.pacing.
 */
async function agentAvailability(tick, campaign) {
  const { log, campaignRepository, agentStateService, pacingService, pendingDials } = tick.deps;
  const campaignId = campaign.config.id;

  // wrap-up cooldown: ramal que acabou de finalizar uma chamada ANSWERED do dialer fica
  // indisponível por wrapup_time_seconds (piso que coexiste c/ pausa de tabulação). 0 = sem cooldown.
  // Caminho: CampaignRepository.findActive → campaign.config.settings.wrapupSeconds.
  const wrapupMs = (campaign.config.settings?.wrapupSeconds || 0) * 1000;

  const extensions = await campaignRepository.getActiveAgentExtensions(campaignId);
  const availableExtensions = extensions.filter((e) => agentStateService.isAvailable(e, wrapupMs));
  const available = availableExtensions.length;

  campaign.availability = { available, availableExtensions, source: "campaign-agents" };

  campaign.pacing = pacingService.compute({
    available,
    waiting: 0,
    pendingDials: pendingDials.count(campaignId),
    aggressiveness: 1.0,
    averageTalkTime: null,
  });

  log.info(
    `[auto:avail] campanha=${campaignId} agentes=${extensions.length} livres=${available} → ${campaign.pacing.formula}`
  );
  return campaign;
}

module.exports = agentAvailability;
