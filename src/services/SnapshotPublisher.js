/**
 * SnapshotPublisher
 *
 * No fim de cada tick, coleta o estado atual de:
 *   - meta do tick (número, tempo, dryRun)
 *   - campanhas processadas (com pacing/resultado)
 *   - estado dos agentes (AgentStateService + QueueRosterService)
 *   - chamadas rastreadas (CallTracker — ativas + últimas closed)
 *
 * E publica num único hash Redis (`config.dialer.snapshotKey`) com TTL.
 *
 * Por que TTL > tickIntervalMs:
 *   O monitor (bin/monitor.js) lê esse hash periodicamente. Se o dialer parar de publicar,
 *   a chave EXPIRA. O monitor detecta "snapshot ausente" e mostra "OFFLINE" sem precisar
 *   de outra forma de coordenação. Se ttl == tickInterval, há janela de race em que o
 *   monitor lê a chave entre expiração e próximo SET. Por isso ttl = 6×tickInterval p/ folga.
 *
 * Formato no Redis:
 *   chave: `dialer:debug:snapshot` (configurável)
 *   tipo:  string contendo JSON serializado (não usamos HSET de hash porque
 *           os valores são complexos/aninhados; SET de string é mais simples e atômico)
 *
 * O publish() NUNCA lança — se o Redis falhar, apenas loga warn e segue.
 * A pipeline NÃO PODE ficar travada por falha de telemetria.
 */
class SnapshotPublisher {
  /**
   * @param {object} deps
   * @param {object} deps.redis - RedisClient (precisa de .data.set + .data.expire)
   * @param {string} deps.key - chave Redis onde escrever
   * @param {number} deps.ttlSec - TTL da chave
   * @param {object} deps.agentStateService
   * @param {object} deps.queueRosterService
   * @param {object} deps.callTracker
   * @param {object} deps.pendingDials
   * @param {number} deps.closedLimit - quantos attempts CLOSED incluir
   * @param {boolean} deps.dryRun - flag para inserir na meta
   * @param {string} deps.serviceName
   * @param {object} deps.log
   */
  constructor({ redis, key, ttlSec, agentStateService, queueRosterService, callTracker, pendingDials, closedLimit, dryRun, serviceName, log, deviceStateService = null, dndStateService = null }) {
    this.redis = redis;
    this.key = key;
    this.ttlSec = ttlSec;
    this.agentStateService = agentStateService;
    this.queueRosterService = queueRosterService;
    this.callTracker = callTracker;
    this.pendingDials = pendingDials;
    this.closedLimit = closedLimit;
    this.dryRun = dryRun;
    this.serviceName = serviceName;
    this.log = log;
    this.deviceStateService = deviceStateService;
    this.dndStateService = dndStateService;
  }

  /**
   * Constrói o payload a partir do tick recém-finalizado e dos services.
   *
   * @param {object} tick - retorno de DialerPipeline.runTick()
   * @returns {object} payload pronto para serializar
   */
  buildPayload(tick) {
    const publishedAt = new Date().toISOString();

    // ─── meta ─────────────────────────────────────────────────────────
    const meta = {
      tickNumber: tick.number,
      publishedAt,
      tickStartedAt: new Date(tick.startedAt).toISOString(),
      tickDurationMs: Date.now() - tick.startedAt,
      dryRun: this.dryRun,
      serviceName: this.serviceName,
    };

    // ─── campanhas ────────────────────────────────────────────────────
    // tick.campaignResults é o sumário gravado pelo DialerPipeline.
    // tick.campaigns tem o config completo. Vamos casar pelos campaignId.
    const campaigns = tick.campaignResults.map((r) => {
      const config = tick.campaigns.find((c) => c.id === r.campaignId);
      return {
        id: r.campaignId,
        name: config?.name || null,
        queueName: r.queueName,
        aggressiveness: config?.aggressiveness ?? null,
        active: config?.active ?? null,
        // Sumário
        toDial: r.toDial ?? 0,
        dialed: r.dialed ?? 0,
        durationMs: r.durationMs ?? 0,
        error: r.error || null,
        // Detalhes (preenchidos pelo DialerPipeline)
        waiting: r.waiting ?? 0,
        available: r.available ?? 0,
        availableSource: r.availableSource ?? null,
        effectiveLoad: r.effectiveLoad,
        formula: r.formula || null,
        // Etapa 6.5 (Plano B streaming): saída do step 04b-refill-dial-queue.
        // Shape: { pendingBefore, refilled, exhausted, low, high, skipped } | { error } | null.
        refill: r.refill ?? null,
      };
    });

    // pendingDials por campanha (já é um dado vivo, independe do tick)
    for (const c of campaigns) {
      c.pendingDials = this.pendingDials?.count(c.id) ?? 0;
    }

    // ─── agentes ─────────────────────────────────────────────────────
    const agents = this.agentStateService.detailedSnapshot().map((a) => ({
      ...a,
      deviceState: this.deviceStateService ? this.deviceStateService.getDeviceState(a.extension) : null,
      dnd: this.dndStateService ? this.dndStateService.getDndState(a.extension) : null,
    }));
    const extToQueues = this.queueRosterService.getExtensionToQueuesMap();
    for (const a of agents) {
      a.queues = extToQueues.get(a.extension) || [];
    }

    // ─── chamadas ────────────────────────────────────────────────────
    const calls = this.callTracker.detailedSnapshot({ closedLimit: this.closedLimit });

    // ─── pacing (cabeçalhos resumidos) ───────────────────────────────
    // Para o painel "Pacing" sem precisar republicar a fórmula inteira,
    // o monitor pode reconstruir do próprio campaigns[]. Mantemos só
    // sumário aqui — fórmula completa fica no log normal do dialer.

    return { meta, campaigns, agents, calls };
  }

  /**
   * Serializa o payload e escreve no Redis com TTL. NÃO lança em caso de erro.
   */
  async publish(tick) {
    if (!this.redis?.data?.isOpen) {
      this.log.debug("Redis indisponível — snapshot ignorado");
      return;
    }
    let payload;
    try {
      payload = this.buildPayload(tick);
    } catch (err) {
      this.log.warn("Falha ao construir snapshot:", err.message);
      return;
    }
    try {
      const serialized = JSON.stringify(payload);
      // SET com EX em uma chamada — atômico, mais barato que SET + EXPIRE separados.
      await this.redis.data.set(this.key, serialized, { EX: this.ttlSec });
      this.log.debug(`Snapshot publicado (${serialized.length} bytes, ttl ${this.ttlSec}s)`);
    } catch (err) {
      this.log.warn(`Falha ao publicar snapshot em ${this.key}:`, err.message);
    }
  }
}

module.exports = SnapshotPublisher;
