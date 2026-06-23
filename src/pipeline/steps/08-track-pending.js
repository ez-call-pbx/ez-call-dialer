/**
 * Step 08 — Registra os Originates feitos como "pendentes" para o próximo tick.
 *
 * O PendingDialsTracker é o que faz o cálculo do PacingService ficar honesto entre
 * ticks: se acabamos de mandar 2 chamadas para a fila e elas ainda não atenderam,
 * NÃO podemos contar de novo os mesmos slots de agente livre no próximo tick.
 *
 * Entradas expiram automaticamente via TTL (config.dialer.pendingTtlMs) — se a chamada
 * nunca materializou em N segundos, sai do tracker (e o slot vira "deficit" de novo).
 *
 * Input:
 *   - campaign.originateResults (do step 07)
 *   - tick.deps.pendingDials
 *
 * Output:
 *   - sem mutação no context — efeito está no tracker
 */
async function trackPending(tick, campaign) {
  const { log, pendingDials } = tick.deps;
  if (!campaign.originateResults || campaign.originateResults.length === 0) return campaign;

  let added = 0;
  for (const r of campaign.originateResults) {
    // Só rastreamos os que efetivamente saíram (ou simulamos sair em DRY_RUN).
    // Erros não viram pendência — não tem nada esperando do outro lado.
    if (r.status === "ORIGINATED" || r.status === "DRY_RUN") {
      pendingDials.add(campaign.config.id, r.actionId, r.number);
      added++;
    }
  }

  const totalForCampaign = pendingDials.count(campaign.config.id);
  log.info(`[step 08] trackPending: +${added} → tracker tem ${totalForCampaign} pendente(s) p/ ${campaign.config.id}`);
  return campaign;
}

module.exports = trackPending;
