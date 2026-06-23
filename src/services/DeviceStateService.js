// src/services/DeviceStateService.js
/**
 * DeviceStateService
 *
 * Mantém em memória, por ramal (extension), o ESTADO DE DEVICE (ocupação) do
 * Asterisk — para complementar o estado de presença do AgentStateService.
 * Espelha o par AgentStateService/AgentEventListener.
 *
 * Fontes:
 *   1. Hidratação na partida: SCAN `app:Device:State:*` (escrito pelo ez-call-api
 *      em tempo real a cada DeviceStateChange do AMI; valor JSON-encodado, TTL=-1).
 *   2. Pub/Sub `device-state-change`: payload cru `{extension, state}` (publicado
 *      pelo ez-call-api só para agente logado — exatamente a população que nos
 *      interessa). Delegado pelo DeviceStateListener.
 *
 * Estados possíveis: NOT_INUSE (livre) | INUSE | BUSY | RINGING | UNAVAILABLE.
 *
 * Regra de "livre para discagem": deviceState === NOT_INUSE.
 * FAIL-OPEN: ramal SEM entrada conhecida é tratado como livre (confia só na
 * presença login/pausa) — não trava discagem se a infra de device-state estiver
 * incompleta para algum ramal.
 *
 * INVARIANTE: este serviço NÃO conhece presença (login/pausa) nem filas — só o
 * device state por ramal. Quem combina é o AgentStateService.isAvailable().
 */
const KEY_PATTERN = "app:Device:State:*";
const FREE_STATE = "NOT_INUSE";

class DeviceStateService {
  constructor({ redis, log }) {
    this.redis = redis;
    this.log = log;
    // Map<extension, state>
    this.states = new Map();
  }

  /** Lê todas as chaves app:Device:State:* e popula o Map. Roda 1x na partida. */
  async hydrate() {
    const startedAt = Date.now();
    const keys = await this.redis.scanKeys(KEY_PATTERN);
    if (keys.length > 0) {
      const values = await this.redis.mget(keys);
      for (let i = 0; i < keys.length; i++) {
        const ext = this._extractExt(keys[i]);
        const state = this._parseState(values[i]);
        if (ext && state) this.states.set(ext, state);
      }
    }
    this.log.info(
      `DeviceState hidratado em ${Date.now() - startedAt}ms: ${this.states.size} ramal(is). ` +
      JSON.stringify(this.snapshot().byState)
    );
  }

  /** Aplica um evento do canal `device-state-change` (payload {extension, state}). */
  handleDeviceStateChange(content) {
    const ext = content && (content.extension || content.ext);
    const state = content && content.state;
    if (!ext || !state) {
      this.log.debug("device-state-change sem extension/state, ignorado");
      return;
    }
    const prev = this.states.get(String(ext));
    this.states.set(String(ext), state);
    if (prev !== state) this.log.debug(`[device] ${ext}: ${prev || "-"} → ${state}`);
  }

  /** Estado atual do device (ou null se desconhecido). */
  getDeviceState(extension) {
    return this.states.get(String(extension)) || null;
  }

  /**
   * `true` se o ramal está LIVRE (não em chamada).
   * NOT_INUSE → livre. Qualquer outro estado conhecido → ocupado.
   * Estado DESCONHECIDO (sem chave) → FAIL-OPEN (livre).
   */
  isFree(extension) {
    const state = this.states.get(String(extension));
    if (state == null) return true; // fail-open
    return state === FREE_STATE;
  }

  /** Snapshot agregado para observabilidade. */
  snapshot() {
    const byState = {};
    for (const state of this.states.values()) {
      byState[state] = (byState[state] || 0) + 1;
    }
    return { total: this.states.size, byState };
  }

  // ─── helpers ──────────────────────────────────────────────
  _extractExt(redisKey) {
    // "app:Device:State:1001" → "1001"
    const parts = String(redisKey).split(":");
    return parts[parts.length - 1] || null;
  }

  _parseState(value) {
    if (value == null) return null;
    if (typeof value === "object") return null;
    // valor vem JSON-encodado: '"NOT_INUSE"' → "NOT_INUSE"
    try {
      const parsed = JSON.parse(value);
      return typeof parsed === "string" ? parsed : null;
    } catch {
      // tolerante: se já vier sem aspas
      return typeof value === "string" ? value : null;
    }
  }
}

module.exports = DeviceStateService;
