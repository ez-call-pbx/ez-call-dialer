/**
 * Step (URA) — pacing por chamadas SIMULTÂNEAS.
 *
 * toDial = max(0, max_parallel_calls − chamadas ativas da campanha) [CallTracker.countActive].
 * Sem max_parallel_calls → não disca.
 *
 * SEM gate de agentes (decisão 2026-06-13, Opção A): a URA não pré-decide disponibilidade de
 * agentes — o destino (qual fila, ou nenhuma) só se define depois que o humano navega o IVR,
 * conhecimento que o dialer não tem no pré-originate. A proteção "fila vazia" vive na fila do
 * Asterisk (joinempty/leavewhenempty). `dialer_campaign_agents` é exclusivo do Automático.
 * Spec: docs/superpowers/specs/2026-06-13-ura-drop-agent-gate-and-answer-guard-design.md
 */
async function uraAvailability(tick, campaign) {
  const { log, callTracker } = tick.deps;
  const cfg = campaign.config;
  const maxParallel =
    cfg.settings && cfg.settings.maxParallelCalls != null ? cfg.settings.maxParallelCalls : null;

  const active = callTracker ? callTracker.countActive(cfg.id) : 0;

  let toDial = 0;
  if (maxParallel == null) {
    log.warn(`[ura:avail] campanha=${cfg.id} sem max_parallel_calls — toDial=0 (configure o limite de simultâneas)`);
  } else {
    toDial = Math.max(0, maxParallel - active);
  }

  campaign.availability = {
    available: maxParallel || 0,
    active,
    source: "ura",
  };
  campaign.pacing = {
    toDial,
    formula: `ura: maxParallel=${maxParallel} - active=${active} → toDial=${toDial}`,
  };

  log.info(`[ura:avail] campanha=${cfg.id} → ${campaign.pacing.formula}`);
  return campaign;
}

module.exports = uraAvailability;
