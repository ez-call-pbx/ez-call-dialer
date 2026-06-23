/**
 * DialerScheduler
 *
 * Agenda o tick recorrente do dialer usando Bull (mesma stack do `ez-call-agent-events`
 * e `ez-call-stats` da v2). Bull usa o Redis como backend de fila — reaproveitamos a
 * mesma instância de Redis, com prefixo dedicado (`bull:dialer`) para não colidir com
 * outras filas Bull do ecossistema.
 *
 * Decisões deste agendador:
 *   - Job recorrente (`repeat: { every }`) em vez de setInterval: Bull persiste o schedule
 *     no Redis, então restart do serviço não "perde" o ritmo nem dispara um tick imediato
 *     duplicado.
 *   - `concurrency: 1`: garante que apenas 1 tick por vez execute. Bull mantém os próximos
 *     na fila — se um tick demorar mais que o intervalo, o próximo não roda em paralelo.
 *   - Sem `attempts`/retry no MVP: se um tick falhar (erro catastrófico, fora de campaign),
 *     simplesmente o próximo no schedule vai rodar 5s depois. Reprocessar um tick antigo
 *     é INÚTIL — discador não tem semântica de "evento que precisa terminar". O importante
 *     é o estado atual da fila.
 *   - `removeOnComplete`/`removeOnFail`: mantém poucos jobs no Redis (debug/inspeção em
 *     Bull Board futuramente).
 *
 * Limpeza pré-start:
 *   - Antes de subir, limpamos jobs `delayed` existentes do nosso job name. Sem isso,
 *     reinícios sucessivos acumulariam schedules duplicados (cada `add(repeat)` cria
 *     uma nova entrada repeatable). É uma armadilha clássica do Bull.
 */
const Bull = require("bull");

const QUEUE_NAME = "dialer:tick";
const JOB_NAME = "dialer-tick";

class DialerScheduler {
  /**
   * @param {object} opts
   * @param {object} opts.redisConnection - { host, port, password, db } do config.redis
   * @param {string} opts.bullPrefix - prefixo Bull no Redis (ex: "bull:dialer")
   * @param {number} opts.tickIntervalMs - cadência (ex: 5000)
   * @param {number} opts.tickTimeoutMs - timeout máximo de um tick antes de Bull marcar falhou
   * @param {object} opts.pipeline - instância de DialerPipeline (tem runTick())
   * @param {object} opts.log
   */
  constructor({ redisConnection, bullPrefix, tickIntervalMs, tickTimeoutMs, pipeline, log }) {
    this.redisConnection = redisConnection;
    this.bullPrefix = bullPrefix;
    this.tickIntervalMs = tickIntervalMs;
    this.tickTimeoutMs = tickTimeoutMs;
    this.pipeline = pipeline;
    this.log = log;

    this.queue = null;
  }

  async start() {
    this.queue = new Bull(QUEUE_NAME, {
      prefix: this.bullPrefix,
      redis: {
        host: this.redisConnection.host,
        port: this.redisConnection.port,
        password: this.redisConnection.password || undefined,
        db: this.redisConnection.db,
      },
      defaultJobOptions: {
        // Job recorrente expira sozinho — não acumula histórico no Redis
        removeOnComplete: 50,
        removeOnFail: 50,
        // Sem retry automático — ver decisão na doc da classe
        attempts: 1,
      },
    });

    // Logs de fila para diagnosticar problemas de conexão Bull <-> Redis
    this.queue.on("error", (err) => this.log.error("[bull:dialer:tick] erro:", err.message));
    this.queue.on("stalled", (job) => this.log.warn(`[bull:dialer:tick] job ${job.id} stalled (tick passou de ${this.tickTimeoutMs}ms?)`));

    // Limpa schedules repeatable antigos antes de registrar o novo
    // (evita múltiplos schedules em reinícios sucessivos)
    const existingRepeatables = await this.queue.getRepeatableJobs();
    for (const rj of existingRepeatables) {
      await this.queue.removeRepeatableByKey(rj.key);
      this.log.debug(`[bull:dialer:tick] removed repeatable antigo: ${rj.key}`);
    }

    // Processor: o que Bull executa quando um job vira de "delayed" para "active".
    // concurrency 1 = só 1 tick por vez.
    this.queue.process(JOB_NAME, 1, async (job) => {
      // Timeout manual: se runTick() não terminar em tickTimeoutMs, lançamos erro
      // (não há `job.timeout` em Bull v4 direto na execução, então fazemos manual).
      const tickPromise = this.pipeline.runTick();
      const timeoutPromise = new Promise((_, reject) =>
        setTimeout(() => reject(new Error(`tick excedeu ${this.tickTimeoutMs}ms`)), this.tickTimeoutMs).unref()
      );
      const result = await Promise.race([tickPromise, timeoutPromise]);
      return {
        tickNumber: result.number,
        campaignsCount: result.campaigns.length,
        results: result.campaignResults,
      };
    });

    // Agenda o job recorrente
    await this.queue.add(JOB_NAME, {}, {
      repeat: { every: this.tickIntervalMs },
      jobId: "dialer-tick-recurring", // jobId fixo evita duplicação em add() repetido
    });

    this.log.info(`DialerScheduler iniciado: tick a cada ${this.tickIntervalMs}ms (Bull prefix=${this.bullPrefix})`);
  }

  async stop() {
    if (!this.queue) return;
    try {
      // Remove o job recorrente antes de fechar — senão fica fantasma no Redis
      const repeatables = await this.queue.getRepeatableJobs();
      for (const rj of repeatables) {
        await this.queue.removeRepeatableByKey(rj.key);
      }
      await this.queue.close();
      this.log.info("DialerScheduler encerrado.");
    } catch (err) {
      this.log.error("Erro ao encerrar DialerScheduler:", err.message);
    }
  }
}

module.exports = DialerScheduler;
