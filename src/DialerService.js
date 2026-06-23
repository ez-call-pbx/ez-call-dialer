const config = require("./config");
const Logger = require("./logger");
const AmiClient = require("./clients/AmiClient");
const RedisClient = require("./clients/RedisClient");
const DbClient = require("./clients/DbClient");
const { QueryTypes } = require("sequelize");
const { runPendingMigrations } = require("./db/migrator");
const models = require("./models");
const StreamListener = require("./listeners/StreamListener");
const CompletedListener = require("./listeners/CompletedListener");
const AgentEventListener = require("./listeners/AgentEventListener");
const { DndReason } = require("./constants/dndReasons");
const DeviceStateService = require("./services/DeviceStateService");
const DeviceStateListener = require("./listeners/DeviceStateListener");
const DndStateService = require("./services/DndStateService");

// Pipeline (estágio 2 — discagem)
const QueueService = require("./services/QueueService");
const AgentAvailabilityService = require("./services/AgentAvailabilityService");
const PacingService = require("./services/PacingService");
const PendingDialsTracker = require("./state/PendingDialsTracker");
// Repositórios reais (Fase 1) — substituem os mocks em memória.
const CampaignRepository = require("./repositories/CampaignRepository");
const DialQueueRepository = require("./repositories/DialQueueRepository");
const CallAttemptRepository = require("./repositories/CallAttemptRepository");
const SettingsRepository = require("./repositories/SettingsRepository");
const DialerPipeline = require("./pipeline/DialerPipeline");
const DialerScheduler = require("./pipeline/DialerScheduler");

// Estágio 3 — observabilidade rica: estado de agente + roster de fila + histórico de chamadas
const AgentStateService = require("./services/AgentStateService");
const QueueRosterService = require("./services/QueueRosterService");
const CallTracker = require("./state/CallTracker");
const SnapshotPublisher = require("./services/SnapshotPublisher");

// Estágio 5 — HTTP API + originate manual
const CallOriginatorService = require("./services/CallOriginatorService");
const HealthChecker = require("./services/HealthChecker");
// Cenário C — tabulação (qualificação) do agente
const TabulationService = require("./services/TabulationService");
const QueueRefillService = require("./services/QueueRefillService");
const PhonePromotionService = require("./services/PhonePromotionService");
const LeadStatusReconciler = require("./services/LeadStatusReconciler");
const StuckReaper = require("./services/StuckReaper");
const HttpServer = require("./http/HttpServer");
const { buildRingingPayload, buildCancelledPayload } = require("./services/dialerCallPayload");

/**
 * Orquestrador do ez-call-dialer.
 *
 * Estágio 1:
 *   - Conecta no MySQL (Sequelize.authenticate)
 *   - Conecta no Redis (3 clients: data, streamRead, subscriber)
 *   - Conecta no AMI (com filtro por ActionID)
 *   - Inicia StreamListener (XREADGROUP) e CompletedListener (SUBSCRIBE)
 *   - Apenas observa e loga.
 *
 * Estágio 2:
 *   - Adicionar `Scheduler` (loop de discagem com pacing)
 *   - Adicionar `OriginateUseCase` que junta consulta no MySQL + chamada ami.originate()
 *   - Adicionar repositórios em src/repositories/
 *
 * Estágio 3:
 *   - Avaliar uso do shared/call-analyzer do v3 quando precisar pós-analisar tentativas.
 */
class DialerService {
  constructor() {
    const rootLog = new Logger(config.server);
    this.log = rootLog.child("dialer");

    this.amiClient = new AmiClient(config.ami, rootLog.child("ami"));
    this.redisClient = new RedisClient(config.redis, rootLog.child("redis"));
    this.dbClient = new DbClient(config.mysql, rootLog.child("db"));

    this.streamListener = null;
    this.completedListener = null;
    this.agentEventListener = null;

    this.sequelize = null;
    this.models = {};

    // Pipeline de discagem (estágio 2)
    this.pendingDials = null;
    this.pipeline = null;
    this.scheduler = null;

    // Estado e observabilidade (estágio 3)
    this.deviceStateService = null;
    this.deviceStateListener = null;
    this.agentStateService = null;
    this.queueRosterService = null;
    this.callTracker = null;

    // HTTP API (estágio 5)
    this.callOriginator = null;
    this.httpServer = null;

    this._shuttingDown = false;
  }

  async start() {
    this.log.info(`Iniciando ${config.server.name}...`);

    // 1) MySQL (fail-fast)
    await this.dbClient.ensureDatabase(); // cria o schema do discador se não existir (instalação nova)
    this.sequelize = await this.dbClient.connect();
    // 1b) Migrations (umzug): garante o schema dialer_* ANTES de registrar models.
    //     Idempotente — migrations já aplicadas (tabela dialer_migrations) não rodam de novo.
    await runPendingMigrations(this.sequelize, this.log.child("migrator"));
    this.models = models.register(this.sequelize);

    // 2) Redis (3 clients)
    await this.redisClient.connect();

    // 3) Estado e observabilidade — ANTES dos listeners para que tudo se conecte certo.
    const rootLog = new Logger(config.server);

    this.callTracker = new CallTracker({
      retentionMs: config.dialer.callTrackerRetentionMs,
      log: rootLog.child("tracker"),
      // Fim de chamada ANSWERED → inicia o wrap-up cooldown do ramal no AgentStateService.
      // Arrow lazy com `?.`: o CallTracker é construído ANTES do agentStateService (abaixo),
      // mas o hook só dispara em runtime (após o boot completo), quando já existe.
      onCallEnded: ({ extension }) => this.agentStateService?.markDialerCallEnded(extension),
    });
    this.callTracker.start();

    this.deviceStateService = new DeviceStateService({
      redis: this.redisClient,
      log: rootLog.child("device-state"),
    });

    this.dndStateService = new DndStateService({
      amiClient: this.amiClient,
      log: rootLog.child("dnd-state"),
      refreshMs: config.dialer.dndRefreshMs,
      freshTtlMs: config.dialer.dndFreshTtlMs,
    });

    this.agentStateService = new AgentStateService({
      redis: this.redisClient,
      log: rootLog.child("agent-state"),
      callTracker: this.callTracker,
      deviceStateService: this.deviceStateService, // NOVO
      // refreshMs<=0 = kill-switch: não injeta → isAvailable não checa DND (comportamento legado).
      dndStateService: config.dialer.dndRefreshMs > 0 ? this.dndStateService : null,
    });

    // Hidrata o AgentStateService antes de iniciar os listeners — assim mensagens que
    // chegarem durante a hidratação são bufferizadas e drenadas ao final.
    // NOTA: precisamos iniciar a SUBSCRIBE antes da hidratação para não perder eventos
    // que cheguem no meio. O service tem buffer interno para esse caso (isReady=false).
    this.agentEventListener = new AgentEventListener({
      redis: this.redisClient,
      agentStateService: this.agentStateService,
      channel: config.redis.agentEventChannel,
      log: rootLog.child("agent-event"),
    });
    await this.agentEventListener.start();

    this.deviceStateListener = new DeviceStateListener({
      redis: this.redisClient,
      deviceStateService: this.deviceStateService,
      channel: config.redis.deviceStateChannel,
      log: rootLog.child("device-state"),
    });
    await this.deviceStateListener.start();

    await this.agentStateService.hydrate();
    await this.deviceStateService.hydrate();

    // Conecta hook do AMI → CallTracker (vincula uniqueid quando OriginateResponse chega)
    this.amiClient.onOriginateResponse = (actionId, evt) => {
      this.callTracker.attachOriginateResponse(actionId, evt);
    };

    // 4) AMI (não bloqueia: reconecta automaticamente se falhar)
    this.amiClient.connect();

    // 5) Listeners do Stream + Pub/Sub de fim de chamada
    this.streamListener = new StreamListener({
      redis: this.redisClient,
      log: new Logger({ ...config.server, scope: "stream" }),
      callTracker: this.callTracker,
    });
    this.completedListener = new CompletedListener({
      redis: this.redisClient,
      channel: config.redis.completedChannel,
      log: new Logger({ ...config.server, scope: "completed" }),
    });

    await this.streamListener.start();
    await this.completedListener.start();

    // 6) Services do pipeline de discagem.
    //    Monta services puros + state em memória + repositórios (mocks no MVP).
    //    Tudo é injetado no DialerPipeline como `deps` — facilita trocar implementações depois.
    const pipelineLog = new Logger({ ...config.server, scope: "pipeline" });

    const queueService = new QueueService({
      ami: this.amiClient,
      log: rootLog.child("queue-svc"),
      queueStatusTimeoutMs: config.dialer.queueStatusTimeoutMs,
    });
    // QueueRosterService entra DEPOIS de queueService (depende dele) e ANTES do pipeline
    // arrancar (precisa estar instanciado para receber updateFromSnapshot a cada tick).
    this.queueRosterService = new QueueRosterService({
      queueService,
      queues: [], // será populado dinamicamente via addQueue() conforme campanhas aparecem
      calibrationMs: config.dialer.rosterCalibrationMs,
      log: rootLog.child("roster"),
    });
    await this.queueRosterService.start();

    const agentAvailabilityService = new AgentAvailabilityService({
      agentStateService: this.agentStateService,
      queueRosterService: this.queueRosterService,
      log: rootLog.child("avail-svc"),
    });
    const pacingService = new PacingService({
      log: rootLog.child("pacing-svc"),
    });

    this.pendingDials = new PendingDialsTracker({
      ttlMs: config.dialer.pendingTtlMs,
      log: rootLog.child("pending"),
    });

    // Repositórios reais (Fase 1) — leem/escrevem as tabelas dialer_campaign_*.
    //   campaignRepository → campanhas ACTIVE (settings 1:1 deve existir; status é o gate único)
    //   numberPicker       → claim transacional da dial_queue (Opção 1/3): pacing decide
    //                        QUANTOS, o claim decide QUAIS (FOR UPDATE SKIP LOCKED).
    //   numberStatus       → persiste attempts + transições de status (fila/lead/phone).
    const campaignRepository = new CampaignRepository({ models: this.models, log: rootLog.child("repo-camp") });
    // Config GLOBAL do discador (trunk_prefix/did) — lida da tabela `settings` (prefix='dialer').
    // Substitui o antigo type_config por-campanha; o pipeline lê 1×/tick.
    const settingsRepository = new SettingsRepository({ models: this.models, log: rootLog.child("repo-settings") });
    const numberPicker = new DialQueueRepository({
      sequelize: this.sequelize,
      models: this.models,
      log: rootLog.child("repo-queue"),
    });
    // Recuperação GLOBAL no boot: libera reservas presas em RESERVED/DIALING que vazaram de
    // uma execução anterior derrubada (crash/kill). O claim já varre por campanha a cada tick,
    // mas isto cobre campanhas que ficaram inativas e itens órfãos do shutdown anterior.
    await numberPicker.recoverExpiredReservations();
    const numberStatus = new CallAttemptRepository({
      sequelize: this.sequelize,
      models: this.models,
      log: rootLog.child("repo-attempt"),
    });

    // Liga o hook de persistência do CallTracker → grava uniqueid/linkedid no attempt do banco
    // quando a OriginateResponse (uniqueid) ou o Newchannel do Stream (linkedid) chegam.
    // O CallTracker já existe (criado no passo 3); aqui só conectamos o callback agora que o
    // repositório está instanciado. Em DRY_RUN não há dbAttemptId, então nada é gravado.
    this.callTracker.onAsteriskIds = (dbAttemptId, ids) => numberStatus.attachAsterisk(dbAttemptId, ids);
    // Liga o hook de transição de estado → reflete RINGING/ANSWERED/FINISHED/FAILED no banco
    // (attempt + dial_queue + lead). Sem isto, o attempt fica eternamente em ORIGINATED.
    this.callTracker.onStateChange = (patch) => numberStatus.applyTransition(patch);
    // Liga o hook de ATENDIMENTO → trava o agente via AMI (DND+QueuePause reason=DIALER-TABULATION)
    // + publica dialer-call no Redis (push do form ao painel). Só roda com DRY_RUN=false.
    this.callTracker.onAnswered = (info) => this._handleAnswered(info);
    // Liga os hooks de TOQUE (Etapa 1) → publica dialer-call phase=ringing/cancelled no Redis.
    // INFORMATIVO: ao contrário do onAnswered, NÃO trava o agente.
    this.callTracker.onRinging = (info) => this._handleRinging(info);
    this.callTracker.onRingCancelled = (info) => this._handleRingCancelled(info);

    // Descobre filas das campanhas atuais e cadastra no roster (para calibração de backup).
    // Em produção isso vai ser dinâmico (cada tick pode descobrir nova campanha) — por ora,
    // pegamos as fixas e adicionamos.
    const initialCampaigns = await campaignRepository.findActive();
    for (const c of initialCampaigns) {
      await this.queueRosterService.addQueue(c.queueName);
    }

    // DND: refresh periódico (fora do tick) da UNIÃO dos ramais que o dialer avalia —
    // filas conhecidas (preditivo) ∪ agentes ACTIVE das campanhas ativas (automático).
    // Lê o ground-truth do AstDB via AMI. isAvailable() bloqueia quem está em DND.
    this.dndStateService.start(async () => {
      const exts = new Set(this.queueRosterService.getExtensionToQueuesMap().keys());
      const active = await campaignRepository.findActive();
      for (const c of active) {
        const agents = await campaignRepository.getActiveAgentExtensions(c.id);
        for (const e of agents) exts.add(String(e));
      }
      return [...exts];
    });

    // SnapshotPublisher: publica estado completo em Redis no fim de cada tick (para o monitor).
    const snapshotPublisher = new SnapshotPublisher({
      redis: this.redisClient,
      key: config.dialer.snapshotKey,
      ttlSec: config.dialer.snapshotTtlSec,
      closedLimit: config.dialer.snapshotClosedLimit,
      agentStateService: this.agentStateService,
      queueRosterService: this.queueRosterService,
      callTracker: this.callTracker,
      pendingDials: this.pendingDials,
      dryRun: config.dialer.dryRun,
      serviceName: config.server.name,
      log: rootLog.child("snapshot"),
      deviceStateService: this.deviceStateService,
      dndStateService: config.dialer.dndRefreshMs > 0 ? this.dndStateService : null,
    });

    // QueueRefillService (Plano B streaming): preenche dial_queue sob demanda no step 04b,
    // proporcional ao available real do step 03. Substitui a ideia de "ativar campanha"
    // materializar 50k linhas — ativar agora é instantâneo (PHP só promove leads → READY).
    const queueRefillService = new QueueRefillService({
      sequelize: this.sequelize,
      models: this.models,
      log: rootLog.child("refill"),
    });

    // PhonePromotionService (Plano B gatilho B): quando attempt falha (NO_ANSWER/BUSY/...),
    // tenta promover o próximo telefone elegível do MESMO lead. Sem mais phones → INVALID.
    // Ligado ao CallTracker via onAttemptFailed (definido logo abaixo, junto com onStateChange).
    const phonePromotionService = new PhonePromotionService({
      sequelize: this.sequelize,
      log: rootLog.child("phone-promo"),
    });
    this.callTracker.onAttemptFailed = (info) => phonePromotionService.promoteNextPhone(info);

    // LeadStatusReconciler (Plano B): alinha lead.status preso à verdade da dial_queue, no tick.
    // grace = 120s (mesma ordem do reservationTtlMs) — não toca lead recém-marcado DIALING.
    const leadStatusReconciler = new LeadStatusReconciler({
      sequelize: this.sequelize,
      log: rootLog.child("reconciler"),
      graceMs: 120000,
    });

    // Deep reaper (Plano B hardening): fecha os residuais que o tick (só-ACTIVE) não pega —
    // campanha pausada, ANSWERED preso, DIALING com reserva NULL. Roda fora do tick.
    this.stuckReaper = new StuckReaper({
      dialQueueRepository: numberPicker, // = DialQueueRepository (reclaim + reapStaleInFlight)
      leadStatusReconciler,
      log: rootLog.child("reaper"),
      intervalMs: config.dialer.reaperIntervalMs,
      maxCallAgeMs: config.dialer.maxCallAgeMs,
    });
    this.stuckReaper.start();

    // CallOriginatorService: centro de verdade para originar chamadas (callQueue/callExtension).
    // Instanciado ANTES do pipeline para ser injetado no step 07 — assim a regra do CDR
    // (channel/context/callerid com marcador DISC_*) fica em UM lugar só, compartilhado entre
    // pipeline e rotas HTTP (`/call/*`).
    this.callOriginator = new CallOriginatorService({
      amiClient: this.amiClient,
      callTracker: this.callTracker,
      defaultTimeoutMs: config.http.originateTimeoutMs,
      defaultDid: config.dialer.defaultDid, // carimba CDR(did) nas chamadas de URA (callIvr)
      log: rootLog.child("originator"),
    });

    this.pipeline = new DialerPipeline({
      log: pipelineLog,
      campaignRepository,
      settingsRepository,
      queueService,
      queueRosterService: this.queueRosterService,
      agentAvailabilityService,
      agentStateService: this.agentStateService, // usado direto pelos steps automatic/ura (disponibilidade por agente)
      pacingService,
      queueRefillService,
      leadStatusReconciler,
      pendingDials: this.pendingDials,
      callTracker: this.callTracker,
      numberPicker,
      numberStatus,
      // step 07 persiste o attempt via callAttemptRepository (é o mesmo objeto que numberStatus,
      // exposto sob esse nome para deixar a intenção explícita no step real).
      callAttemptRepository: numberStatus,
      amiClient: this.amiClient,
      callOriginator: this.callOriginator,
      dryRun: config.dialer.dryRun,
      defaultAggressiveness: config.dialer.defaultAggressiveness,
      // TZ usado pelo gate de horário (dayparting) — schedule da campanha é resolvido neste fuso.
      timezone: config.server.timezone,
      snapshotPublisher,
    });

    this.scheduler = new DialerScheduler({
      redisConnection: config.redis,
      bullPrefix: config.redis.bullPrefix,
      tickIntervalMs: config.dialer.tickIntervalMs,
      tickTimeoutMs: config.dialer.tickTimeoutMs,
      pipeline: this.pipeline,
      log: rootLog.child("scheduler"),
    });
    await this.scheduler.start();

    // 7) HTTP API (estágio 5) — espelha makeCall/makeCallByQueue/hangupCall do PHP.
    //    `callOriginator` já foi instanciado antes do pipeline (compartilhado).
    // TabulationService (Cenário C): aplica disposition a um attempt → regra de sucesso/bloqueio/callback.
    this.tabulationService = new TabulationService({
      sequelize: this.sequelize,
      models: this.models,
      log: rootLog.child("tabulation"),
    });

    if (config.http.enabled) {
      const healthChecker = new HealthChecker({
        amiClient: this.amiClient,
        redisClient: this.redisClient,
        dbClient: this.dbClient,
        agentStateService: this.agentStateService,
        callTracker: this.callTracker,
        pendingDials: this.pendingDials,
        startedAt: Date.now(),
      });
      this.httpServer = new HttpServer({
        config: config.http,
        log: rootLog.child("http"),
        callOriginator: this.callOriginator,
        healthChecker,
        tabulationService: this.tabulationService,
      });
      await this.httpServer.start();
    } else {
      this.log.info("HTTP API desabilitada (DIALER_HTTP_ENABLED=false)");
    }

    this.log.info(
      `${config.server.name} pronto. ` +
      `Pipeline ATIVA (tick=${config.dialer.tickIntervalMs}ms, dryRun=${config.dialer.dryRun}).` +
      (config.http.enabled ? ` HTTP em ${config.http.host}:${config.http.port}.` : "")
    );
  }

  /**
   * Chamado pelo CallTracker quando o agente ATENDE uma chamada do dialer (hook onAnswered).
   * Faz duas coisas, tolerantes a erro (uma falha não afeta a outra):
   *   1. TRAVA o agente via AMI: DND (DBPut) + QueuePause (reason=DIALER-TABULATION). Só com DRY_RUN=false.
   *   2. PUBLICA `dialer-call` no Redis (payload mínimo: identificadores + dados do lead p/ exibição).
   * O frontend carrega a definição do formulário via API com o campaignId (não vai no Redis).
   */
  async _handleAnswered({ attemptId, leadId, campaignId, agentExtension, number }) {
    const log = this.log;
    // Busca campanha (queueName + pauseAllQueues) e lead (nome) p/ montar o payload e decidir as filas.
    let campaign = null;
    let lead = null;
    try {
      campaign = await this.models.Campaign.findByPk(campaignId, {
        include: [{ model: this.models.CampaignSettings, as: "settings" }],
      });
      lead = await this.models.CampaignLead.findByPk(leadId);
    } catch (err) {
      log.warn(`[answered] falha ao carregar campanha/lead (attempt=${attemptId}): ${err.message}`);
    }

    const pauseAllQueues = campaign && campaign.settings ? !!campaign.settings.pause_all_queues : true;
    const queueName = campaign ? campaign.queue_name : null;

    // 0) Resolve o agente pelo ramal que atendeu (Redis app:Agent:active:<ext>, .id → fallback banco).
    //    `agentId` nulo = o ramal NÃO é agente (ex.: membro de fila comum que atendeu uma URA→fila).
    let agentId = null;
    if (agentExtension) {
      try {
        const raw = await this.redisClient.get(`app:Agent:active:${agentExtension}`);
        if (raw) {
          const a = JSON.parse(raw);
          if (a && a.id) agentId = Number(a.id);
        }
      } catch (err) {
        log.warn(`[answered] lookup Redis do agente ${agentExtension} falhou: ${err.message}`);
      }
      if (!agentId) {
        try {
          const rows = await this.sequelize.query(
            "SELECT id FROM agents WHERE extension = :ext AND deleted_at IS NULL ORDER BY active DESC, id LIMIT 1",
            { replacements: { ext: String(agentExtension) }, type: QueryTypes.SELECT }
          );
          if (rows && rows[0]) agentId = Number(rows[0].id);
        } catch (err) {
          log.warn(`[answered] fallback banco do agente ${agentExtension} falhou: ${err.message}`);
        }
      }
    }

    // GUARD (Opção A, 2026-06-13): card + tabulação + trava SÓ quando quem atendeu é AGENTE
    // (∈ agents) E está LOGADO no painel (state ≠ OFFLINE). Sem isso, um ramal não-agente — ou
    // agente sem painel — seria travado (DND+QueuePause) sem nunca poder tabular → preso em pausa
    // eterna. Não-elegível: marca o attempt e segue como chamada comum (sem trava/sem push).
    const loggedIn = agentExtension && this.agentStateService
      ? this.agentStateService.getState(agentExtension) !== "OFFLINE"
      : false;
    const eligible = !!agentId && loggedIn;

    // Carimba o attempt: quem atendeu (extension) + agent_id (se conhecido). Não-elegível recebe
    // o marcador ANSWERED_NO_TABULATION (failure_reason; sobrevive ao FINISHED — _stateToPatch
    // não toca failure_reason). disposition_id fica NULL (não inventa desfecho sintético).
    if (attemptId) {
      const patch = { extension: agentExtension || null };
      if (agentId) patch.agent_id = agentId;
      if (!eligible) patch.failure_reason = "ANSWERED_NO_TABULATION";
      try {
        await this.models.CampaignCallAttempt.update(patch, { where: { id: attemptId } });
      } catch (err) {
        log.warn(`[answered] carimbar attempt ${attemptId} falhou: ${err.message}`);
      }
    }

    if (!eligible) {
      log.info(`[answered] attempt=${attemptId} ramal ${agentExtension} NÃO-elegível (agente=${!!agentId} logado=${loggedIn}) — sem trava/tabulação; marcado ANSWERED_NO_TABULATION`);
      return;
    }

    log.info(`[answered] attempt=${attemptId} dono agent_id=${agentId} (ramal ${agentExtension})`);

    // 1) TRAVAR via AMI (só em discagem real). queue=null pausa em TODAS as filas do agente.
    if (!config.dialer.dryRun && agentExtension) {
      const queueArg = pauseAllQueues ? null : queueName;
      this.amiClient.setDnd(agentExtension, true)
        .catch((err) => log.warn(`[answered] setDnd ${agentExtension} falhou: ${err.message}`));
      this.amiClient.queuePause(agentExtension, queueArg, DndReason.DIALER_TABULATION)
        .catch((err) => log.warn(`[answered] queuePause ${agentExtension} falhou: ${err.message}`));
      log.info(`[answered] travado ${agentExtension} (DND + QueuePause ${pauseAllQueues ? "todas as filas" : queueName}) attempt=${attemptId}`);
    }

    // 2) PUBLICAR dialer-call (push do form ao painel). Payload mínimo — fields vêm via API no front.
    const payload = {
      extension: agentExtension,
      content: {
        phase: "answered",
        extension: agentExtension,
        attemptId,
        leadId,
        campaignId,
        campaignName: campaign ? campaign.name : null,
        phoneNumber: number,
        lead: lead
          ? { id: Number(lead.id), name: lead.name, externalReference: lead.external_reference }
          : { id: leadId },
      },
    };
    await this.redisClient.publish("dialer-call", payload);
    log.info(`[answered] dialer-call publicado p/ ${agentExtension} (lead=${leadId} campanha=${campaignId})`);
  }

  /**
   * Etapa 1 (toque) — chamado pelo CallTracker quando a fila/automático toca o ramal de um
   * agente (hook onRinging). Carrega nome do lead + nome da campanha e publica dialer-call
   * phase=ringing (o front abre o card). NÃO trava o agente (informativo). Tolerante a erro.
   */
  async _handleRinging({ attemptId, leadId, campaignId, agentExtension, number }) {
    if (!agentExtension) return;
    let campaign = null;
    let lead = null;
    try {
      campaign = await this.models.Campaign.findByPk(campaignId);
      lead = await this.models.CampaignLead.findByPk(leadId);
    } catch (err) {
      this.log.warn(`[ringing] falha ao carregar campanha/lead (attempt=${attemptId}): ${err.message}`);
    }
    const payload = buildRingingPayload({
      attemptId,
      leadId,
      campaignId,
      campaignName: campaign ? campaign.name : null,
      agentExtension,
      number,
      lead,
    });
    await this.redisClient.publish("dialer-call", payload);
    this.log.info(`[ringing] dialer-call(ringing) publicado p/ ${agentExtension} (lead=${leadId} campanha=${campaignId})`);
  }

  /**
   * Etapa 1 (cancelamento) — chamado pelo CallTracker quando um ramal que estava tocando para
   * sem atender (hook onRingCancelled). Publica dialer-call phase=cancelled (fecha o card).
   * Payload mínimo, sem query.
   */
  async _handleRingCancelled({ attemptId, extension }) {
    if (!extension) return;
    await this.redisClient.publish("dialer-call", buildCancelledPayload({ attemptId, extension }));
    this.log.debug(`[cancelled] dialer-call(cancelled) publicado p/ ${extension} (attempt=${attemptId})`);
  }

  async stop(signal) {
    if (this._shuttingDown) return;
    this._shuttingDown = true;
    this.log.info(`Encerrando (${signal})...`);

    // Ordem: parar de receber requests/jobs → timers/trackers → clients
    try { if (this.httpServer) await this.httpServer.stop(); } catch (e) { this.log.error("stop http:", e.message); }
    try { if (this.scheduler) await this.scheduler.stop(); } catch (e) { this.log.error("stop scheduler:", e.message); }
    try { if (this.queueRosterService) await this.queueRosterService.stop(); } catch (e) { this.log.error("stop roster:", e.message); }
    try { if (this.stuckReaper) this.stuckReaper.stop(); } catch (e) { this.log.error("stop reaper:", e.message); }
    try { if (this.dndStateService) this.dndStateService.stop(); } catch (e) { this.log.error("stop dnd:", e.message); }
    try { if (this.callTracker) this.callTracker.stop(); } catch (e) { this.log.error("stop tracker:", e.message); }
    try { if (this.pendingDials) this.pendingDials.clear(); } catch (e) { this.log.error("stop pendingDials:", e.message); }
    try { if (this.streamListener) await this.streamListener.stop(); } catch (e) { this.log.error("stop StreamListener:", e.message); }
    try { await this.amiClient.disconnect(); } catch (e) { this.log.error("stop AMI:", e.message); }
    try { await this.redisClient.disconnect(); } catch (e) { this.log.error("stop Redis:", e.message); }
    try { await this.dbClient.disconnect(); } catch (e) { this.log.error("stop MySQL:", e.message); }

    this.log.info("Encerramento concluído.");
  }
}

module.exports = DialerService;
