/**
 * CampaignRepository — substitui MockCampaignRepository.
 *
 * Lê campanhas elegíveis do banco e as mapeia para o shape ESTÁVEL que o pipeline espera
 * (o mesmo contrato do mock), para que steps 01/05/07 não precisem mudar:
 *
 *   {
 *     id: number,                 // dialer_campaigns.id (BIGINT) — vira campaignId no resto
 *     name: string,
 *     queueName: string,          // <- dialer_campaigns.queue_name
 *     aggressiveness: number,     // <- settings.aggressiveness_level
 *     active: true,               // só retornamos ativas, então sempre true
 *     callerIdNumber: string|null,
 *     dialContext: string,        // contexto do Local/ no Originate
 *     // extras úteis para a Fase 1 (não atrapalham o pipeline):
 *     settings: { maxAttemptsPerPhone, callTimeoutSeconds, minAvailableAgents, maxParallelCalls },
 *   }
 *
 * Elegibilidade (handoff): campaign.status='ACTIVE' (settings 1:1 deve existir).
 * NOTA (2026-06-08): `status` é o gate ÚNICO de "está discando?" (PAUSED é a forma de parar).
 * O antigo 2º gate `settings.is_enabled` foi REMOVIDO e a coluna dropada (migration 0011).
 */
class CampaignRepository {
  // defaultDialContext = "EZSOFT": FALLBACK apenas. Em runtime o DialerPipeline sobrescreve
  // campaign.dialContext POR TICK com a setting pbx/extension_context (banco/Redis, via
  // SettingsRepository) — mesma fonte que o ez-call-api usa na provisão/discagem.
  constructor({ models, log, defaultDialContext = "EZSOFT" }) {
    this.Campaign = models.Campaign;
    this.CampaignSettings = models.CampaignSettings;
    this.CampaignAgent = models.CampaignAgent;
    this.log = log;
    this.defaultDialContext = defaultDialContext;
  }

  async findActive() {
    const rows = await this.Campaign.findAll({
      where: { status: "ACTIVE" },
      include: [{ model: this.CampaignSettings, as: "settings", required: true }],
    });

    const mapped = rows.map((c) => {
      const s = c.settings;
      return {
        id: Number(c.id),
        name: c.name,
        queueName: c.queue_name,
        aggressiveness: s ? Number(s.aggressiveness_level) : 1.0,
        dialerType: s ? s.dialer_type : "PREDICTIVE",
        typeConfig: s ? (s.type_config ?? null) : null,
        schedule: s ? (s.schedule ?? null) : null,
        active: true,
        callerIdNumber: null,
        dialContext: this.defaultDialContext,
        // pauseAllQueues: ao travar o agente p/ tabulação, pausa em TODAS as filas (true)
        // ou só na fila da campanha (false). Default true (wrap-up típico, anti-fantasma).
        pauseAllQueues: s ? !!s.pause_all_queues : true,
        // Vigência da campanha (gate de data). Sequelize retorna como string (dateStrings:true).
        // null = sem restrição naquele extremo (starts_at null → começa já; ends_at null → sem fim).
        startsAt: c.starts_at ?? null,
        endsAt: c.ends_at ?? null,
        settings: s
          ? {
              maxAttemptsPerPhone: s.max_attempts_per_phone,
              callTimeoutSeconds: s.call_timeout_seconds,
              minAvailableAgents: s.min_available_agents,
              maxParallelCalls: s.max_parallel_calls,
              pauseAllQueues: !!s.pause_all_queues,
              // wrap-up cooldown: após uma chamada ANSWERED do dialer, o agente fica
              // indisponível ao dialer por estes segundos (piso que coexiste c/ a pausa
              // de tabulação). 0 = sem cooldown.
              wrapupSeconds: Number(s.wrapup_time_seconds ?? 0),
            }
          : null,
      };
    });

    this.log.debug(`[CampaignRepository] findActive → ${mapped.length} campanha(s)`);
    return mapped;
  }

  /**
   * Extensões dos agentes ACTIVE associados à campanha (dialer_campaign_agents).
   * Fonte do "roster" do tipo AUTOMATIC (substitui a fila). Filtra nulos/vazios.
   */
  async getActiveAgentExtensions(campaignId) {
    const rows = await this.CampaignAgent.findAll({
      where: { campaign_id: campaignId, status: "ACTIVE" },
      attributes: ["extension"],
    });
    return rows.map((r) => r.extension).filter((e) => e != null && e !== "");
  }
}

module.exports = CampaignRepository;
