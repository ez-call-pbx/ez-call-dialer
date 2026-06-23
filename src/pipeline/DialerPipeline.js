/**
 * DialerPipeline
 *
 * Orquestrador da sequência de steps que decide e dispara discagens por tick.
 *
 * Estrutura do "context" que flui:
 *
 *   tick = {
 *     number: number,                 // id sequencial do tick
 *     startedAt: number,              // Date.now()
 *     deps: { ...injetadas... },      // serviços, mocks, repositórios
 *     campaigns: Array<Campaign>,     // preenchido pelo step 01
 *     campaignResults: Array<{        // resumo por campanha (pra log final)
 *       campaignId, queueName,
 *       toDial, dialed, skipped,
 *       error?, durationMs
 *     }>,
 *   }
 *
 *   campaign = {                      // contexto criado por iteração
 *     config: Campaign,
 *     snapshot?, availability?, pacing?, numbers?, originateResults?
 *   }
 *
 * Falha em um step PARA a campanha atual (try/catch dentro do loop) mas NÃO o tick.
 */
const fetchCampaigns = require("./steps/01-fetch-campaigns");
const { pickStrategy } = require("./strategies");
const { isWithinSchedule, isWithinDateRange } = require("../services/scheduleWindow");

class DialerPipeline {
  /**
   * @param {object} deps - todas as dependências injetadas (services, mocks, log, etc.)
   */
  constructor(deps) {
    this.deps = deps;
    this.log = deps.log;
    this.tickCounter = 0;
  }

  /**
   * Executa um tick completo. Lança apenas em erro CATASTRÓFICO (falha de infra fora dos steps).
   * Erros normais por campanha viram entrada em `campaignResults[].error` e o tick segue.
   */
  async runTick() {
    // Config GLOBAL do discador (trunk_prefix/did) — lida 1×/tick da tabela `settings`
    // (mesma filosofia de "config é leitura direta por tick"). Falha → mantém nulls e loga;
    // o gate URA abaixo trata trunkPrefix vazio como "não configurado" (pula a URA).
    let dialerConfig = { trunkPrefix: null, did: null, uraMinAnswerSec: 2, extensionContext: "EZSOFT" };
    if (this.deps.settingsRepository) {
      try {
        dialerConfig = await this.deps.settingsRepository.getDialerConfig();
      } catch (err) {
        this.log.warn(`[tick] falha ao ler config global do discador: ${err.message}`);
      }
    }

    // Propaga o limiar de answer-mínimo da URA ao CallTracker (que decide o HUNG_UP fora do tick).
    // Relido por tick → mudança no setting global reflete sem restart (igual ao trunk_prefix).
    if (this.deps.callTracker && Number.isFinite(dialerConfig.uraMinAnswerSec)) {
      this.deps.callTracker.uraMinAnswerSec = dialerConfig.uraMinAnswerSec;
    }

    const tick = {
      number: ++this.tickCounter,
      startedAt: Date.now(),
      deps: { ...this.deps, dialerConfig },
      campaigns: [],
      campaignResults: [],
    };

    const header = `=== TICK #${tick.number} (${new Date(tick.startedAt).toISOString()}) ===`;
    this.log.info(header);

    // Step 01 (uma vez por tick, antes do loop)
    await fetchCampaigns(tick);

    // Contexto de saída do Originate (dialContext) vem da setting pbx/extension_context
    // (banco/Redis), lida por tick em dialerConfig — sobrescreve o default do
    // CampaignRepository. Cobre Preditivo (step 07 → callQueue, Local/<num>@<ctx>) e
    // Automático (originate-extension), que ambos leem campaign.config.dialContext.
    // Mudança no setting reflete no tick seguinte, sem restart (igual ao trunk_prefix).
    if (dialerConfig.extensionContext) {
      for (const c of tick.campaigns) c.dialContext = dialerConfig.extensionContext;
    }

    // Steps por-campanha
    for (const campaignConfig of tick.campaigns) {
      const campaign = { config: campaignConfig };
      const campaignStartedAt = Date.now();

      this.log.info(`──── processando ${campaignConfig.id} (queue=${campaignConfig.queueName}) ────`);

      // Reconciliador (Plano B): alinha lead.status preso à verdade da dial_queue. Roda p/ toda
      // campanha do tick, independente de gate/discagem. Erro aqui NÃO derruba o tick.
      if (this.deps.leadStatusReconciler) {
        try {
          await this.deps.leadStatusReconciler.reconcile(campaignConfig.id);
        } catch (err) {
          this.log.warn(`[tick] reconciler falhou (campaign ${campaignConfig.id}): ${err.message}`);
        }
      }

      // Gate composto (vigência + dayparting): se "agora" está fora do período de vigência
      // da campanha (starts_at/ends_at) OU fora da janela de horário (schedule), NÃO roda a
      // strategy → não origina nada novo. Chamadas em curso seguem normalmente (o gate só
      // impede NOVAS discagens; CallTracker/AMI não são tocados aqui).
      const tz = this.deps.timezone || "America/Sao_Paulo";
      const nowD = new Date();
      const dateOk = isWithinDateRange(campaignConfig.startsAt, campaignConfig.endsAt, nowD, tz);
      const scheduleOk = isWithinSchedule(campaignConfig.schedule, nowD, tz);
      if (!dateOk || !scheduleOk) {
        const reason = !dateOk ? "fora da vigência (período)" : "fora do horário (schedule)";
        campaign.pacing = { toDial: 0, formula: reason };
        campaign.scheduleSkipped = true;
        this.log.info(`[tick] campanha ${campaignConfig.id} ${reason} — pulando`);
        tick.campaignResults.push({
          campaignId: campaignConfig.id,
          queueName: campaignConfig.queueName,
          toDial: 0,
          dialed: 0,
          skipped: true,
          scheduleSkipped: true,
          durationMs: Date.now() - campaignStartedAt,
          // Mantém o mesmo shape dos demais resultados para o SnapshotPublisher não quebrar.
          waiting: 0,
          available: 0,
          availableSource: null,
          effectiveLoad: 0,
          formula: reason,
          refill: null,
        });
        continue; // NÃO roda a strategy → não origina; chamadas em curso seguem (gate só bloqueia novas)
      }

      // Gate B — URA exige trunk_prefix GLOBAL (Configurações → Discador). Sem o prefixo
      // de operadora a ligada não toca (atendimento falso). Vazio → não disca nenhuma URA.
      const uraNoPrefix =
        campaignConfig.dialerType === "URA" &&
        !(tick.deps.dialerConfig && tick.deps.dialerConfig.trunkPrefix);
      if (uraNoPrefix) {
        const reason = "URA sem trunk_prefix global (configurar em Configurações)";
        campaign.pacing = { toDial: 0, formula: reason };
        campaign.scheduleSkipped = true;
        this.log.info(`[tick] campanha ${campaignConfig.id} ${reason} — pulando`);
        tick.campaignResults.push({
          campaignId: campaignConfig.id,
          queueName: campaignConfig.queueName,
          toDial: 0,
          dialed: 0,
          skipped: true,
          scheduleSkipped: true,
          durationMs: Date.now() - campaignStartedAt,
          waiting: 0,
          available: 0,
          availableSource: null,
          effectiveLoad: 0,
          formula: reason,
          refill: null,
        });
        continue;
      }

      try {
        const strategy = pickStrategy(campaignConfig.dialerType, this.log);
        await strategy.run(tick, campaign);

        tick.campaignResults.push({
          campaignId: campaignConfig.id,
          queueName: campaignConfig.queueName,
          // Sumário básico do tick
          toDial: campaign.pacing?.toDial ?? 0,
          dialed: campaign.originateResults?.length ?? 0,
          durationMs: Date.now() - campaignStartedAt,
          // Detalhes que o SnapshotPublisher usa para alimentar o monitor.
          // Sem isso o monitor mostraria apenas contadores grosseiros.
          waiting: campaign.snapshot?.counts?.waiting ?? 0,
          available: campaign.availability?.available ?? 0,
          availableSource: campaign.availability?.source ?? null,
          effectiveLoad: campaign.pacing?.effectiveLoad ?? null,
          formula: campaign.pacing?.formula ?? null,
          refill: campaign.refill ?? null, // plano B: telemetria do enchedor streaming
        });
      } catch (err) {
        this.log.error(`[campaign ${campaignConfig.id}] ERRO no tick:`, err.message);
        tick.campaignResults.push({
          campaignId: campaignConfig.id,
          queueName: campaignConfig.queueName,
          error: err.message,
          durationMs: Date.now() - campaignStartedAt,
        });
        // Não propaga — outras campanhas seguem
      }
    }

    const totalMs = Date.now() - tick.startedAt;
    this.log.info(`=== TICK #${tick.number} finalizado em ${totalMs}ms ===`);

    // Publica snapshot para o monitor. Falha NÃO derruba o tick — publisher trata
    // internamente e só loga warn se Redis estiver indisponível.
    if (this.deps.snapshotPublisher) {
      await this.deps.snapshotPublisher.publish(tick);
    }

    return tick;
  }
}

module.exports = DialerPipeline;
