/**
 * DndStateService — estado de DND (Do Not Disturb) por ramal, lido do AstDB via AMI.
 *
 * Diferente de AgentStateService/DeviceStateService (event-driven), este é por POLLING:
 * DND não tem stream de eventos no sistema (vive no AstDB family=DND, escrito pelo painel,
 * pelo código *78 do telefone, por device, etc.). refresh() lê o ground-truth periodicamente.
 *
 * Fail-closed: isBlocking() só LIBERA com leitura fresca dizendo "sem DND". Sem leitura,
 * leitura velha (> freshTtlMs) ou DND ativo → bloqueia (cobre boot, AMI fora e DND real).
 * Last-known: falha transitória de um getDnd mantém o valor anterior (não rebaixa um ramal
 * sabidamente livre por um hiccup), envelhecendo só até o freshTtlMs.
 *
 * @module services/DndStateService
 */
class DndStateService {
  constructor({ amiClient, log, freshTtlMs = 15000, refreshMs = 5000, now = () => Date.now() }) {
    this.amiClient = amiClient;
    this.log = log;
    this.freshTtlMs = freshTtlMs;
    this.refreshMs = refreshMs;
    this.now = now;
    this.states = new Map(); // ext -> { dnd:boolean, readAt:ms }
    this._timer = null;
    this._getExtensions = null;
  }

  /** Atualiza o DND dos ramais. Falha de um getDnd mantém o valor anterior (last-known). */
  async refresh(extensions) {
    const list = Array.from(new Set((extensions || []).map(String).filter((e) => e !== "")));
    for (const ext of list) {
      try {
        const val = await this.amiClient.getDnd(ext);
        this.states.set(ext, { dnd: val != null, readAt: this.now() });
      } catch (err) {
        // last-known: NÃO atualiza (mantém valor/readAt anteriores). debug p/ não floodar.
        this.log.debug(`[dnd] getDnd ${ext} falhou (mantém last-known): ${err.message}`);
      }
    }
  }

  /** true = BLOQUEAR discagem. Fail-closed: só libera com leitura fresca dizendo dnd=false. */
  isBlocking(extension) {
    const s = this.states.get(String(extension));
    if (!s) return true;                                       // sem leitura → fail-closed
    if (this.now() - s.readAt > this.freshTtlMs) return true;  // leitura velha → fail-closed
    return s.dnd === true;                                     // fresca: bloqueia só se em DND
  }

  /**
   * Estado de DND para OBSERVABILIDADE (snapshot/monitor) — espelha DeviceStateService.getDeviceState.
   * Diferente de isBlocking (que é fail-closed p/ DECISÃO de discagem), aqui distinguimos o
   * "desconhecido": retorna `true` (em DND), `false` (sem DND) ou `null` (sem leitura fresca).
   */
  getDndState(extension) {
    const s = this.states.get(String(extension));
    if (!s) return null;                                       // sem leitura → desconhecido
    if (this.now() - s.readAt > this.freshTtlMs) return null;  // leitura velha → desconhecido
    return s.dnd === true;
  }

  /** Inicia o refresh periódico. getExtensions: async () => string[] (união dos ramais de interesse). */
  start(getExtensions) {
    this._getExtensions = getExtensions;
    if (!this.refreshMs || this.refreshMs <= 0) {
      this.log.info("DndStateService desativado (DIALER_DND_REFRESH_MS=0)");
      return;
    }
    const tick = () => {
      Promise.resolve()
        .then(() => this._getExtensions())
        .then((exts) => this.refresh(exts))
        .catch((e) => this.log.warn(`[dnd] refresh falhou: ${e.message}`));
    };
    tick(); // imediato no start (senão o boot fica fail-closed total até o 1º ciclo)
    this._timer = setInterval(tick, this.refreshMs);
    if (typeof this._timer.unref === "function") this._timer.unref();
    this.log.info(`DndStateService iniciado (refresh=${this.refreshMs}ms, freshTtl=${this.freshTtlMs}ms)`);
  }

  stop() {
    if (this._timer) { clearInterval(this._timer); this._timer = null; }
  }
}

module.exports = DndStateService;
