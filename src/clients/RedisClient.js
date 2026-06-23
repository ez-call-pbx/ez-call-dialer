const { createClient } = require("redis");

/**
 * Cliente Redis com 3 conexões dedicadas:
 *   - `data`       → comandos gerais (XADD, SET, GET, XACK, XGROUP CREATE)
 *   - `streamRead` → XREADGROUP em modo bloqueante (precisa ser exclusivo do reader)
 *   - `subscriber` → SUBSCRIBE (cliente em modo subscribe não aceita outros comandos)
 *
 * O redis@4 entra em modo exclusivo ao fazer SUBSCRIBE/XREAD bloqueante; por isso
 * cada um tem seu próprio client.
 */
class RedisClient {
  constructor(config, log) {
    this.config = config;
    this.log = log;
    this.data = null;
    this.streamRead = null;
    this.subscriber = null;
    this.isConnected = false;
  }

  _opts() {
    return {
      socket: { host: this.config.host, port: this.config.port, connectTimeout: this.config.connectTimeout },
      password: this.config.password || undefined,
      database: this.config.db,
    };
  }

  async connect() {
    this.data       = createClient(this._opts());
    this.streamRead = createClient(this._opts());
    this.subscriber = createClient(this._opts());

    for (const [name, c] of [["data", this.data], ["streamRead", this.streamRead], ["subscriber", this.subscriber]]) {
      c.on("error", (err) => this.log.error(`[REDIS:${name}] erro:`, err.message));
    }

    await this.data.connect();
    await this.streamRead.connect();
    await this.subscriber.connect();

    this.isConnected = true;
    this.log.info(`Redis conectado em ${this.config.host}:${this.config.port} (db ${this.config.db})`);
  }

  async ensureConsumerGroup() {
    const { key, consumerGroup, groupStartId } = this.config.stream;
    try {
      await this.data.xGroupCreate(key, consumerGroup, groupStartId, { MKSTREAM: true });
      this.log.info(`Consumer group criado: stream=${key} group=${consumerGroup} startId=${groupStartId}`);
    } catch (err) {
      // BUSYGROUP = grupo já existe → ok, continua de onde parou
      if (err.message && err.message.includes("BUSYGROUP")) {
        this.log.info(`Consumer group já existe: stream=${key} group=${consumerGroup}`);
      } else {
        throw err;
      }
    }
  }

  /**
   * Lê próximas mensagens do stream usando consumer group.
   * Bloqueia até `blockMs` esperando novas mensagens.
   * Retorna [] quando timeout sem mensagens.
   */
  async readStreamGroup() {
    const { key, consumerGroup, consumerName, blockMs, batchCount } = this.config.stream;
    const result = await this.streamRead.xReadGroup(
      consumerGroup,
      consumerName,
      [{ key, id: ">" }],
      { BLOCK: blockMs, COUNT: batchCount }
    );
    if (!result || result.length === 0) return [];
    // result formato: [{ name: streamKey, messages: [{ id, message: {field:value,...} }, ...] }]
    return result[0].messages || [];
  }

  /**
   * Confirma processamento de uma mensagem (remove do PEL — Pending Entries List).
   */
  async ackStream(messageId) {
    const { key, consumerGroup } = this.config.stream;
    return this.data.xAck(key, consumerGroup, messageId);
  }

  async subscribe(channel, handler) {
    await this.subscriber.subscribe(channel, (message) => {
      try {
        handler(message);
      } catch (err) {
        this.log.error(`[REDIS subscriber] erro em handler de ${channel}:`, err.message);
      }
    });
    this.log.info(`Inscrito em pub/sub: ${channel}`);
  }

  /**
   * Escaneia chaves Redis que casam com um padrão usando SCAN (cursor).
   *
   * NÃO USAR `KEYS` em produção: o `KEYS` bloqueia o Redis enquanto varre todo o keyspace.
   * O `SCAN` itera em lotes (default COUNT=100) sem bloquear. Em servidores com muitas chaves,
   * essa diferença é decisiva — `KEYS *` pode travar Redis por segundos.
   *
   * @param {string} pattern - ex: "app:Event:Agent:login:*"
   * @returns {Promise<string[]>}
   */
  async scanKeys(pattern, batchCount = 100) {
    const keys = [];
    // O cliente redis@4 expõe scanIterator que abstrai o cursor.
    for await (const key of this.data.scanIterator({ MATCH: pattern, COUNT: batchCount })) {
      // scanIterator pode emitir string ou batch de strings dependendo da versão.
      if (Array.isArray(key)) keys.push(...key);
      else keys.push(key);
    }
    return keys;
  }

  /**
   * Publica uma mensagem num canal pub/sub (usa o client `data`). Tolerante: loga warn
   * e devolve 0 em falha — telemetria/push não pode derrubar o fluxo.
   * @returns {Promise<number>} nº de subscribers que receberam.
   */
  async publish(channel, message) {
    if (!this.isConnected) return 0;
    try {
      return await this.data.publish(channel, typeof message === "string" ? message : JSON.stringify(message));
    } catch (err) {
      this.log.warn(`[REDIS] publish falhou (${channel}):`, err.message);
      return 0;
    }
  }

  /**
   * Lê o valor de uma chave Redis. Retorna `null` se não existir.
   */
  async get(key) {
    if (!this.isConnected) return null;
    try {
      return await this.data.get(key);
    } catch (err) {
      this.log.warn(`[REDIS] get falhou (${key}):`, err.message);
      return null;
    }
  }

  /**
   * Lê o valor de N chaves de uma vez (MGET). Mais eficiente que loop de get().
   * Retorna array do mesmo tamanho da entrada, com `null` para chaves inexistentes.
   */
  async mget(keys) {
    if (!this.isConnected || keys.length === 0) return [];
    try {
      return await this.data.mGet(keys);
    } catch (err) {
      this.log.warn(`[REDIS] mget falhou (${keys.length} chaves):`, err.message);
      return new Array(keys.length).fill(null);
    }
  }

  async disconnect() {
    const tasks = [];
    for (const c of [this.data, this.streamRead, this.subscriber]) {
      if (c?.isOpen) tasks.push(c.quit().catch(() => {}));
    }
    await Promise.all(tasks);
    this.isConnected = false;
    this.log.info("Redis desconectado");
  }
}

module.exports = RedisClient;
