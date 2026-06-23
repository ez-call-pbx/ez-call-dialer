/**
 * AgentStateService
 *
 * Mantém em memória, para cada ramal (extension), o estado atual do agente.
 * Reage a 3 fontes:
 *
 *   1. **Reidratação na partida** — varre chaves Redis `app:Event:Agent:login:*` e
 *      `app:Event:Agent:pause:*` (alimentadas por `ez-call-cache-generate` + `ez-call-api`)
 *      para reconstruir estado inicial. Sem isso, o dialer começaria "cego" e levaria
 *      minutos pra povoar via Pub/Sub.
 *
 *   2. **Pub/Sub `agent-event`** — eventos publicados pela API quando o operador faz
 *      login/logout/pause/unpause via painel. Subjects relevantes:
 *        - agent-login           → ramal entra como IDLE
 *        - agent-logout          → ramal sai (OFFLINE)
 *        - agent-pause           → ramal vira PAUSED (qualquer pausa, incl. tabulação)
 *        - agent-unpause         → ramal volta a IDLE
 *        - agent-pause-locked    → PAUSED_LOCKED (estourou tolerância, supervisor precisa liberar)
 *        - agent-pause-unlocked  → volta a PAUSED ou IDLE conforme contexto
 *        - agent-login-locked    → LOGIN_LOCKED (raríssimo)
 *        - agent-login-unlocked  → volta a IDLE
 *
 *   3. **CallTracker** (estágio futuro, opcional) — quando rastreamos uma chamada nossa
 *      ANSWERED pelo ramal X, podemos forçar X para IN_CALL mesmo sem evento agent-event.
 *      Hoje não precisamos: o evento de pausa "Tabulação" já é o sinal de pós-call.
 *
 * Estados derivados expostos:
 *   - OFFLINE       : ramal sem chave de login
 *   - IDLE          : logado, sem pausa → pode receber discagem
 *   - PAUSED        : logado, em pausa qualquer
 *   - PAUSED_LOCKED : pausa estourou tolerância
 *   - LOGIN_LOCKED  : login estourou tolerância
 *
 * Para "elegível para discagem" usamos a regra simples: state === IDLE.
 *
 * INVARIANTE: este serviço NÃO conhece filas. Quem mapeia ramal→fila é o
 * QueueRosterService. Aqui só sabemos o estado por ramal.
 */
class AgentStateService {
  constructor({ redis, log, callTracker = null, deviceStateService = null, dndStateService = null }) {
    this.redis = redis;
    this.log = log;

    // CallTracker é OPCIONAL: quando presente, recebe notificações de pause/unpause
    // para transitar attempts entre HUNG_UP → WRAP_UP → CLOSED.
    this.callTracker = callTracker;

    // Opcional: quando presente, isAvailable() também exige device livre (NOT_INUSE).
    this.deviceStateService = deviceStateService;

    // Opcional: quando presente, isAvailable() também exige NÃO estar em DND (AstDB family=DND).
    this.dndStateService = dndStateService;

    // Map<extension, { state, since, raw: <último JSON do evento> }>
    this.states = new Map();

    // Map<extension, timestamp(ms)> do FIM da última chamada ANSWERED do dialer atribuída
    // ao ramal. Base do "wrap-up cooldown": após desligar, o ramal fica indisponível ao
    // dialer por `wrapup_time_seconds` independente de pausa de painel. 0 → sem cooldown.
    this._callEndedAt = new Map();

    // Buffer de eventos `agent-event` que chegaram durante a reidratação.
    // Drenado quando `isReady` vira true. Evita race: reidratação SET ext=PAUSED
    // sobrescrevendo um agent-unpause que chegou no meio (e que deveria ter prevalecido).
    this.preReadyBuffer = [];
    this.isReady = false;
  }

  /**
   * Lê todas as chaves de login e pausa do Redis e povoa o Map.
   * Roda 1x na partida do dialer, antes de qualquer tick.
   */
  async hydrate() {
    this.log.info("Hidratação iniciada...");
    const startedAt = Date.now();

    // Reidratamos PAUSE primeiro: assim, no fim, se um ramal tem login E pause,
    // o estado final fica PAUSED (correto). Login fica em `raw` mas o state vence pausa.
    const pauseKeys = await this.redis.scanKeys("app:Event:Agent:pause:*");
    if (pauseKeys.length > 0) {
      const pauseValues = await this.redis.mget(pauseKeys);
      for (let i = 0; i < pauseKeys.length; i++) {
        const ext = this._extractExt(pauseKeys[i]);
        const parsed = this._parseJson(pauseValues[i]);
        if (ext) {
          this.states.set(ext, {
            state: "PAUSED",
            since: parsed?.start || new Date().toISOString(),
            raw: parsed,
          });
        }
      }
    }

    const loginKeys = await this.redis.scanKeys("app:Event:Agent:login:*");
    if (loginKeys.length > 0) {
      const loginValues = await this.redis.mget(loginKeys);
      for (let i = 0; i < loginKeys.length; i++) {
        const ext = this._extractExt(loginKeys[i]);
        const parsed = this._parseJson(loginValues[i]);
        if (!ext) continue;
        // Se já temos PAUSED desse ramal, NÃO sobrescrever (pausa vence login para elegibilidade)
        if (this.states.has(ext)) continue;
        this.states.set(ext, {
          state: "IDLE",
          since: parsed?.start || new Date().toISOString(),
          raw: parsed,
        });
      }
    }

    // LOCKED — última passagem, marca em cima do que já existir
    const pauseLockedKeys = await this.redis.scanKeys("app:Event:Agent:pause-locked:*");
    for (const k of pauseLockedKeys) {
      const ext = this._extractExt(k);
      if (!ext) continue;
      const existing = this.states.get(ext) || { since: new Date().toISOString(), raw: null };
      this.states.set(ext, { ...existing, state: "PAUSED_LOCKED" });
    }
    const loginLockedKeys = await this.redis.scanKeys("app:Event:Agent:login-locked:*");
    for (const k of loginLockedKeys) {
      const ext = this._extractExt(k);
      if (!ext) continue;
      const existing = this.states.get(ext) || { since: new Date().toISOString(), raw: null };
      this.states.set(ext, { ...existing, state: "LOGIN_LOCKED" });
    }

    // Marca pronto e drena eventos bufferizados durante a hidratação
    this.isReady = true;
    const buffered = this.preReadyBuffer;
    this.preReadyBuffer = [];
    for (const ev of buffered) this.handleAgentEvent(ev.subject, ev.content);

    this.log.info(
      `Hidratação concluída em ${Date.now() - startedAt}ms: ${this.states.size} ramal(is) com estado conhecido ` +
      `(buffered durante reidratação: ${buffered.length})`
    );
    this._logSummary();
  }

  /**
   * Aplica um evento `agent-event` ao estado.
   * Chamado pelo AgentEventListener. Se chegar antes da reidratação terminar, vai pro buffer.
   */
  handleAgentEvent(subject, content) {
    if (!this.isReady) {
      this.preReadyBuffer.push({ subject, content });
      return;
    }

    const ext = this._extractExtFromContent(content);
    if (!ext) {
      this.log.debug(`agent-event sem extension, ignorado (subject=${subject})`);
      return;
    }

    const previous = this.states.get(ext)?.state || "OFFLINE";

    switch (subject) {
      case "agent-login":
        this.states.set(ext, { state: "IDLE", since: this._now(), raw: content });
        break;
      case "agent-logout":
        this.states.delete(ext);
        break;
      case "agent-pause":
        this.states.set(ext, { state: "PAUSED", since: this._now(), raw: content });
        break;
      case "agent-unpause":
        // Após despausar volta a IDLE (a menos que login não exista mais — improvável)
        this.states.set(ext, { state: "IDLE", since: this._now(), raw: content });
        break;
      case "agent-pause-locked":
        this.states.set(ext, { state: "PAUSED_LOCKED", since: this._now(), raw: content });
        break;
      case "agent-pause-unlocked":
        this.states.set(ext, { state: "PAUSED", since: this._now(), raw: content });
        break;
      case "agent-login-locked":
        this.states.set(ext, { state: "LOGIN_LOCKED", since: this._now(), raw: content });
        break;
      case "agent-login-unlocked":
        this.states.set(ext, { state: "IDLE", since: this._now(), raw: content });
        break;
      default:
        this.log.debug(`agent-event subject desconhecido, ignorado: ${subject}`);
        return;
    }

    const newState = this.states.get(ext)?.state || "OFFLINE";
    if (previous !== newState) {
      this.log.debug(`[state] ${ext}: ${previous} → ${newState} (subject=${subject})`);
    }

    // Notifica CallTracker para transições WRAP_UP / CLOSED.
    // Só agem em ramais que estão atualmente vinculados a uma chamada nossa.
    if (this.callTracker) {
      if (subject === "agent-pause") {
        this.callTracker.notifyAgentPaused(ext);
      } else if (subject === "agent-unpause") {
        this.callTracker.notifyAgentUnpaused(ext);
      }
    }
  }

  /**
   * Retorna o estado atual de um ramal (ou OFFLINE se desconhecido).
   */
  getState(extension) {
    return this.states.get(extension)?.state || "OFFLINE";
  }

  /**
   * Marca que uma chamada ANSWERED do dialer atribuída a `extension` ACABOU agora.
   * Inicia (ou reinicia) a janela de wrap-up cooldown desse ramal.
   * No-op para extension nula/vazia (chamadas sem agente, ex.: URA).
   */
  markDialerCallEnded(extension) {
    if (extension != null && extension !== "") this._callEndedAt.set(String(extension), Date.now());
  }

  /**
   * Retorna `true` se o ramal ainda está dentro da janela de wrap-up cooldown.
   * `wrapupMs=0` (default) → cooldown desligado, sempre false (comportamento atual).
   */
  isInWrapup(extension, wrapupMs = 0) {
    if (!wrapupMs) return false;
    const t = this._callEndedAt.get(String(extension));
    return t != null && (Date.now() - t) < wrapupMs;
  }

  /**
   * Retorna `true` se o ramal está apto a receber uma nova discagem.
   * Regra: state === IDLE, fora da janela de wrap-up, E (se houver
   * deviceStateService) com o device LIVRE (NOT_INUSE). Device desconhecido
   * é tratado como livre (fail-open) pelo próprio DeviceStateService.isFree().
   */
  isAvailable(extension, wrapupMs = 0) {
    if (this.getState(extension) !== "IDLE") return false;
    if (this.isInWrapup(extension, wrapupMs)) return false;
    if (this.deviceStateService && !this.deviceStateService.isFree(extension)) return false;
    if (this.dndStateService && this.dndStateService.isBlocking(extension)) return false;
    return true;
  }

  /**
   * Conta quantos ramais de uma lista estão disponíveis.
   * Usado pelo AgentAvailabilityService quando combinado com QueueRosterService.
   * `wrapupMs` propaga o cooldown de wrap-up (default 0 = sem cooldown).
   */
  countAvailable(extensions, wrapupMs = 0) {
    if (!Array.isArray(extensions)) return 0;
    return extensions.reduce((acc, ext) => (this.isAvailable(ext, wrapupMs) ? acc + 1 : acc), 0);
  }

  /**
   * Snapshot do estado para debug/observabilidade (agregado).
   */
  snapshot() {
    const summary = { OFFLINE: 0, IDLE: 0, PAUSED: 0, PAUSED_LOCKED: 0, LOGIN_LOCKED: 0 };
    for (const { state } of this.states.values()) {
      summary[state] = (summary[state] || 0) + 1;
    }
    return { total: this.states.size, byState: summary };
  }

  /**
   * Snapshot DETALHADO para o monitor: lista completa de ramais com estado e `since`.
   * Não inclui `queues` aqui — isso é responsabilidade do QueueRosterService.
   * Ordenado por extension (string) para apresentação estável.
   */
  detailedSnapshot() {
    const list = [];
    for (const [extension, info] of this.states.entries()) {
      list.push({
        extension,
        state: info.state,
        since: info.since || null,
      });
    }
    list.sort((a, b) => a.extension.localeCompare(b.extension, "pt", { numeric: true }));
    return list;
  }

  // ─── helpers internos ──────────────────────────────────────────────────

  _extractExt(redisKey) {
    // "app:Event:Agent:login:8888" → "8888"
    const parts = redisKey.split(":");
    return parts[parts.length - 1] || null;
  }

  _extractExtFromContent(content) {
    if (!content) return null;
    // payload do `agent-event` pode vir como objeto ou apenas a extension string,
    // dependendo do subject (alguns sendAgentEvent passam só $extension).
    if (typeof content === "string") return content;
    return content.extension || content.ext || null;
  }

  _parseJson(value) {
    if (!value) return null;
    if (typeof value === "object") return value;
    try {
      return JSON.parse(value);
    } catch {
      return null;
    }
  }

  _now() {
    return new Date().toISOString();
  }

  _logSummary() {
    const snap = this.snapshot();
    this.log.info(`AgentState atual: total=${snap.total} ${JSON.stringify(snap.byState)}`);
  }
}

module.exports = AgentStateService;
