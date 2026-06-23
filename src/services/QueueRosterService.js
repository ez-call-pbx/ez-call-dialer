/**
 * QueueRosterService
 *
 * Mantém o mapeamento "fila → conjunto de ramais (members)" do Asterisk.
 * Esse mapeamento não vem nos eventos de `agent-event` (que falam só de ramal, não de fila),
 * então precisamos calibrar periodicamente via `Action: QueueStatus`.
 *
 * Cadência: definida em config.dialer.rosterCalibrationMs (default 60000 = 60s).
 *
 * Por que não tirar de uma tabela MySQL? Em alguns ambientes Asterisk a relação
 * membro↔fila é gerenciada dinamicamente (AddQueueMember/RemoveQueueMember via dialplan).
 * O Asterisk é a fonte da verdade dessa relação no momento atual — a tabela pode estar defasada.
 *
 * Funcionamento:
 *   - O dialer JÁ chama QueueStatus por fila a cada tick (5s) via QueueService.
 *     Aproveitamos esses snapshots para atualizar o roster (não precisa de extra Action).
 *     Mas, se nenhum tick passar pela fila X (ex: campanha inativa), o roster fica defasado.
 *     Daí o calibrationTimer de fallback a cada 60s.
 */
class QueueRosterService {
  constructor({ queueService, queues, calibrationMs, log }) {
    this.queueService = queueService;
    // Lista inicial de filas a calibrar. Pode ser estendida em runtime via `addQueue()`.
    this.queues = new Set(queues || []);
    this.calibrationMs = calibrationMs;
    this.log = log;

    // Map<queueName, Set<extension>>
    this.rosters = new Map();
    // Map<queueName, Map<extension, { paused:boolean, status:number }>> — estado-de-fila por membro
    // (paralelo ao rosters p/ NÃO mudar o tipo do valor que os consumidores tratam como Set).
    this.memberStates = new Map();
    this.lastCalibratedAt = new Map();

    this._timer = null;
  }

  /**
   * Adiciona uma fila ao conjunto monitorado e calibra imediatamente.
   * Útil quando uma campanha é descoberta com queueName novo.
   */
  async addQueue(queueName) {
    if (this.queues.has(queueName)) return;
    this.queues.add(queueName);
    await this.calibrateOne(queueName);
  }

  async start() {
    this.log.info(`QueueRosterService iniciado (calibração=${this.calibrationMs}ms, filas=${[...this.queues].join(",")})`);
    // Primeira calibração imediata (não esperar 60s pra ter algum estado)
    await this.calibrateAll();
    this._timer = setInterval(() => {
      this.calibrateAll().catch((err) => this.log.warn("Erro em calibrateAll:", err.message));
    }, this.calibrationMs);
    // unref para não impedir o processo de encerrar
    if (typeof this._timer.unref === "function") this._timer.unref();
  }

  async stop() {
    if (this._timer) {
      clearInterval(this._timer);
      this._timer = null;
    }
  }

  /**
   * Calibra TODAS as filas conhecidas. Em paralelo (Promise.allSettled — uma falha não derruba o resto).
   */
  async calibrateAll() {
    const all = [...this.queues];
    if (all.length === 0) return;
    const results = await Promise.allSettled(all.map((q) => this.calibrateOne(q)));
    const failed = results.filter((r) => r.status === "rejected").length;
    if (failed > 0) {
      this.log.warn(`Calibração: ${failed}/${all.length} fila(s) falharam`);
    }
  }

  /**
   * Calibra UMA fila — dispara QueueStatus + atualiza o roster.
   * Também pode ser chamado externamente (ex: pelo pipeline) para reaproveitar snapshot já feito.
   */
  async calibrateOne(queueName) {
    try {
      const snapshot = await this.queueService.getSnapshot(queueName);
      this.updateFromSnapshot(snapshot);
    } catch (err) {
      this.log.warn(`Falha ao calibrar fila ${queueName}: ${err.message}`);
      throw err;
    }
  }

  /**
   * Atualiza o roster a partir de um snapshot JÁ disponível (sem fazer AMI extra).
   * Chamado também pelo pipeline depois do step 02, aproveitando o QueueStatus do tick.
   */
  updateFromSnapshot(snapshot) {
    const queueName = snapshot.queueName;
    const extensions = new Set();
    const states = new Map();
    for (const m of snapshot.members) {
      const ext = this._extractExtension(m);
      if (ext) {
        extensions.add(ext);
        states.set(ext, { paused: !!m.paused, status: Number(m.status) });
      }
    }
    const previous = this.rosters.get(queueName);
    this.rosters.set(queueName, extensions);
    this.memberStates.set(queueName, states);
    this.lastCalibratedAt.set(queueName, Date.now());

    if (previous) {
      // Log diff: ramais entraram/saíram do roster
      const added = [...extensions].filter((e) => !previous.has(e));
      const removed = [...previous].filter((e) => !extensions.has(e));
      if (added.length > 0 || removed.length > 0) {
        this.log.info(`[roster:${queueName}] diff: +${added.join(",")} -${removed.join(",")} (total=${extensions.size})`);
      }
    } else {
      this.log.info(`[roster:${queueName}] inicial: ${extensions.size} membro(s) [${[...extensions].join(",")}]`);
    }
  }

  /**
   * Retorna ramais da fila (Set vazio se desconhecida).
   */
  getExtensions(queueName) {
    return this.rosters.get(queueName) || new Set();
  }

  /**
   * Ramais que a FILA realmente rotearia: status===1 (NotInUse) E não-pausado.
   * Usado pelo pacing do Preditivo (computeAvailable) para não contar membro pausado.
   * Fila sem estado conhecido → Set vazio.
   */
  getRoutableExtensions(queueName) {
    const states = this.memberStates.get(queueName);
    if (!states) return new Set();
    const out = new Set();
    for (const [ext, st] of states.entries()) {
      if (st.status === 1 && st.paused === false) out.add(ext);
    }
    return out;
  }

  /**
   * Retorna o mapa inverso: para cada ramal, em quais filas ele está.
   * Usado pelo SnapshotPublisher para exibir "fila(s)" por agente.
   */
  getExtensionToQueuesMap() {
    const inverted = new Map(); // Map<extension, string[]>
    for (const [queueName, extensions] of this.rosters.entries()) {
      for (const ext of extensions) {
        if (!inverted.has(ext)) inverted.set(ext, []);
        inverted.get(ext).push(queueName);
      }
    }
    return inverted;
  }

  /**
   * Extrai a extension de um QueueMember normalizado.
   *
   * IMPORTANTE: priorizar os campos TÉCNICOS (location/interface/stateinterface) sobre `name`.
   * O `name` (QueueMember.name) costuma ser um RÓTULO HUMANO no Asterisk ("Ramal 6666",
   * "Carlos 9999"), do qual não dá para extrair o ramal — só quando o membro não tem nome
   * configurado é que `name` cai para "Local/7777@from-queue/n". Confiar em `name` primeiro
   * fazia o roster perder todos os membros com rótulo humano (bug: fila 100 trazia só 1 de 4).
   *
   * Formatos esperados nos campos técnicos:
   *   "Local/6666@from-queue/n"  → 6666
   *   "SIP/6666-0000abcd"        → 6666
   *   "PJSIP/6666"               → 6666
   *   "hint:6666@ext-local"      → 6666   (stateinterface)
   */
  _extractExtension(member) {
    const candidates = [member.location, member.interface, member.stateinterface, member.membername, member.name];
    for (const candidate of candidates) {
      const ext = this._parseExtension(candidate);
      if (ext) return ext;
    }
    return null;
  }

  _parseExtension(candidate) {
    if (!candidate || typeof candidate !== "string") return null;
    // "Local/6666@...", "SIP/6666-xxx", "PJSIP/6666"
    let match = candidate.match(/\/(\d+)(?:[-@/]|$)/);
    if (match) return match[1];
    // "hint:6666@ext-local"
    match = candidate.match(/:(\d+)@/);
    if (match) return match[1];
    // só dígitos
    if (/^\d+$/.test(candidate)) return candidate;
    return null;
  }
}

module.exports = QueueRosterService;
