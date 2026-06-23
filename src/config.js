const env = process.env;

function requireEnv(name) {
  const v = env[name];
  if (!v) {
    throw new Error(`Variável de ambiente obrigatória ausente: ${name}`);
  }
  return v;
}

module.exports = {
  ami: {
    host: requireEnv("ASTERISK_MANAGER_HOST"),
    port: parseInt(env.ASTERISK_MANAGER_PORT || "5038", 10),
    user: requireEnv("ASTERISK_MANAGER_USER"),
    password: requireEnv("ASTERISK_MANAGER_PASS"),
    // Prefixo único do dialer: usado para filtrar eventos de Originate emitidos por ESTE serviço
    actionIdPrefix: env.AMI_ACTION_ID_PREFIX || "dialer-",
  },
  redis: {
    host: requireEnv("REDIS_HOST"),
    port: parseInt(env.REDIS_PORT || "6379", 10),
    password: env.REDIS_PASSWORD || env.REDIS_PASS || null,
    db: parseInt(env.REDIS_DB || "0", 10),
    connectTimeout: 5000,
    // Prefixo das chaves Bull (não colide com outros serviços que usam Bull no mesmo Redis)
    bullPrefix: env.BULL_PREFIX || "bull:dialer",
    stream: {
      key: env.REDIS_STREAM_CALL_EVENTS || "stream:call:events",
      consumerGroup: env.REDIS_STREAM_GROUP || "dialer-cg",
      consumerName: env.REDIS_STREAM_CONSUMER || "dialer-1",
      // "$" = começa do "agora" na primeira criação do group (ignora histórico).
      // Reinício posterior continua de onde parou (estado no servidor Redis).
      groupStartId: env.REDIS_STREAM_GROUP_START_ID || "$",
      blockMs: parseInt(env.REDIS_STREAM_BLOCK_MS || "5000", 10),
      batchCount: parseInt(env.REDIS_STREAM_BATCH_COUNT || "32", 10),
    },
    completedChannel: env.REDIS_CHANNEL_CALL_COMPLETED || "ezcall:call:completed",
    // Canal pub/sub publicado pelo ez-call-api quando o operador faz login/logout/pause/unpause.
    // Já existe em produção desde o v2.
    agentEventChannel: env.REDIS_CHANNEL_AGENT_EVENT || "agent-event",
    // canal Pub/Sub do device state (ez-call-api publica a cada DeviceStateChange)
    deviceStateChannel: process.env.REDIS_CHANNEL_DEVICE_STATE || "device-state-change",
  },
  mysql: {
    host: env.DIALER_DB_HOST || requireEnv("EZCALL_DB_HOST"),
    port: parseInt(env.DIALER_DB_PORT || env.EZCALL_DB_PORT || "3306", 10),
    user: env.DIALER_DB_USER || requireEnv("EZCALL_DB_USER"),
    password: env.DIALER_DB_PASS || requireEnv("EZCALL_DB_PASS"),
    database: env.DIALER_DB_NAME || requireEnv("EZCALL_DB_NAME"),
    pool: {
      max: parseInt(env.DB_POOL_MAX || "10", 10),
      min: parseInt(env.DB_POOL_MIN || "0", 10),
      acquire: parseInt(env.DB_POOL_ACQUIRE_MS || "30000", 10),
      idle: parseInt(env.DB_POOL_IDLE_MS || "10000", 10),
    },
  },
  server: {
    timezone: env.TIMEZONE || "America/Sao_Paulo",
    logLevel: env.LOG_LEVEL || "INFO",
    name: "ez-call-dialer",
  },
  dialer: {
    // Cadência do tick principal. Valor baixo = mais reativo, mais carga no AMI.
    tickIntervalMs: parseInt(env.DIALER_TICK_INTERVAL_MS || "5000", 10),
    // Tempo máximo de um tick antes de Bull considerá-lo travado.
    tickTimeoutMs: parseInt(env.DIALER_TICK_TIMEOUT_MS || "60000", 10),
    // DRY-RUN: pipeline roda inteira, mas step de Originate APENAS loga (não chama AMI).
    // Default true: seguro por padrão. Trocar para "false" só quando quiser ligar discagem real.
    dryRun: (env.DIALER_DRY_RUN || "true").toLowerCase() === "true",
    // Agressividade global default (multiplicador na fórmula toDial). 1 = power dialer (1×1).
    // Cada campanha pode sobrescrever esse valor.
    defaultAggressiveness: parseFloat(env.DIALER_DEFAULT_AGGRESSIVENESS || "1.0"),
    // TTL de entradas em PendingDialsTracker: se a chamada não atender em N segundos,
    // a entrada é descartada automaticamente para o cálculo não ficar viciado.
    pendingTtlMs: parseInt(env.DIALER_PENDING_TTL_MS || "60000", 10),
    // Timeout do Action: QueueStatus (resposta esperada do AMI).
    queueStatusTimeoutMs: parseInt(env.DIALER_QUEUE_STATUS_TIMEOUT_MS || "5000", 10),
    // QueueRosterService: backup periódico de calibração (o tick principal já alimenta
    // o roster a cada 5s; este timer só importa para filas que não passam pelo pipeline).
    rosterCalibrationMs: parseInt(env.DIALER_ROSTER_CALIBRATION_MS || "60000", 10),
    // Deep reaper (hardening dos residuais de "preso"): job periódico FORA do tick.
    // 0 desliga. Default 5 min.
    reaperIntervalMs: parseInt(env.DIALER_REAPER_INTERVAL_MS || "300000", 10),
    // Teto do backstop: item DIALING/ANSWERED parado mais que isso = morto. Default 1h.
    maxCallAgeMs: parseInt(env.DIALER_MAX_CALL_AGE_MS || "3600000", 10),
    // DND na disponibilidade: cadência do poll do AstDB (family=DND), fora do tick.
    // 0 = desliga o serviço (isAvailable não checa DND — comportamento legado).
    dndRefreshMs: parseInt(env.DIALER_DND_REFRESH_MS || "5000", 10),
    // Teto de frescor da leitura de DND: acima disso vira "desconhecida" → fail-closed.
    dndFreshTtlMs: parseInt(env.DIALER_DND_FRESH_TTL_MS || "15000", 10),
    // CallTracker: tempo que um attempt CLOSED fica em memória antes de ser purgado.
    callTrackerRetentionMs: parseInt(env.DIALER_CALL_TRACKER_RETENTION_MS || "300000", 10),
    // SnapshotPublisher: chave Redis para o monitor consumir + TTL.
    // TTL > tickIntervalMs garante que monitor sempre encontre dado fresco; se o dialer
    // parar, a chave expira e o monitor detecta "offline".
    snapshotKey: env.DIALER_SNAPSHOT_KEY || "dialer:debug:snapshot",
    snapshotTtlSec: parseInt(env.DIALER_SNAPSHOT_TTL_SEC || "30", 10),
    // Limite de attempts CLOSED a expor no snapshot (os ativos vão todos).
    snapshotClosedLimit: parseInt(env.DIALER_SNAPSHOT_CLOSED_LIMIT || "10", 10),
    // DID carimbado nas chamadas de URA (callIvr) via `Variable: CDR(did)=<valor>`.
    // Chamada de URA é SAÍDA (sem DID de entrada) — carimbar um (ex.: número da empresa)
    // dá paridade com chamadas inbound nos relatórios. Vazio = não carimba (coluna fica vazia).
    defaultDid: env.DIALER_DEFAULT_DID || null,
  },
  http: {
    // Servidor HTTP interno do dialer. Em produção, NÃO publicar a porta no compose —
    // só serviços na network ez-net acessam. Em dev local, acessível via 127.0.0.1.
    enabled: (env.DIALER_HTTP_ENABLED || "true").toLowerCase() === "true",
    host: env.DIALER_HTTP_HOST || "0.0.0.0",
    port: parseInt(env.DIALER_HTTP_PORT || "3030", 10),
    // Auth opcional via header X-Api-Key. Vazio = endpoint público (modo dev).
    apiKey: env.DIALER_HTTP_API_KEY || null,
    // Timeout default para Originate via HTTP. Acima do timeout do AmiClient (30s) para
    // não cortar antes da resposta natural.
    originateTimeoutMs: parseInt(env.DIALER_HTTP_ORIGINATE_TIMEOUT_MS || "35000", 10),
  },
};
