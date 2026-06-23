const AsteriskManager = require("asterisk-manager");
const crypto = require("crypto");
const { DndReason } = require("../constants/dndReasons");

/**
 * Cliente AMI especializado em ORIGINATE.
 *
 * Recebe TODOS os managerevents, mas filtra para deixar passar apenas:
 *   - eventos com `actionid` começando com `actionIdPrefix` (são respostas/ecos dos nossos Originates)
 *   - eventos OriginateResponse (cobertura redundante caso a lib AMI não propague o ActionID em todos os campos)
 *
 * Isso evita conflito de log com outros consumidores AMI (server-ws, agent-events, api, ami-events)
 * que também estão escutando o mesmo Asterisk.
 *
 * Reconexão automática via backoff exponencial, igual padrão do ami-events.
 */
class AmiClient {
  constructor(config, log) {
    this.config = config;
    this.log = log;
    this.ami = null;

    this.isReconnecting = false;
    this.reconnectTimer = null;
    this.reconnectAttempts = 0;
    this.maxReconnectAttempts = 50;
    this.lastReconnectTime = 0;
    this.reconnectBackoffBase = 5000;

    // Map<actionId, { resolve, reject, timer }> para callbacks de Originate
    this.pendingOriginates = new Map();
    // Map<actionId, { resolve, reject, timer, params, members, entries }> para coleta de QueueStatus.
    // O Asterisk responde QueueStatus emitindo vários eventos no `managerevent` com o mesmo
    // actionid, terminando em QueueStatusComplete — daí a estrutura de "coletor" em andamento.
    this.pendingQueueStatus = new Map();
    // Hook OPCIONAL: chamado quando uma OriginateResponse nossa chega.
    // Usado pelo CallTracker para correlacionar actionId → uniqueid sem acoplar o AmiClient ao tracker.
    // Assinatura: (actionId: string, originateResponseEvent: object) => void
    this.onOriginateResponse = null;
  }

  connect() {
    if (this.isReconnecting) {
      this.log.warn("Reconexão AMI já em andamento, ignorando nova tentativa.");
      return;
    }

    // Limpar conexão anterior
    if (this.ami) {
      try {
        this.ami.removeAllListeners();
        if (typeof this.ami.disconnect === "function") this.ami.disconnect();
      } catch (err) {
        this.log.debug("Erro ao limpar conexão AMI anterior:", err.message);
      }
      this.ami = null;
    }

    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }

    // Limite de tentativas com reset por inatividade
    if (this.reconnectAttempts >= this.maxReconnectAttempts) {
      const idle = Date.now() - this.lastReconnectTime;
      const resetInterval = 60 * 60 * 1000;
      if (idle > resetInterval) {
        this.log.info("Resetando contador de reconexão AMI.");
        this.reconnectAttempts = 0;
      } else {
        this.log.error(`Limite de reconexão AMI atingido (${this.maxReconnectAttempts}). Aguardando reset.`);
        return;
      }
    }

    this.ami = new AsteriskManager(
      this.config.port,
      this.config.host,
      this.config.user,
      this.config.password,
      true
    );

    this.ami.on("error", (err) => {
      if (this.isReconnecting) {
        this.log.debug("Erro AMI ignorado (reconexão em andamento):", err.message);
        return;
      }
      this.log.error("AMI error:", { message: err.message, attempt: this.reconnectAttempts + 1 });
      this._scheduleReconnect();
    });

    this.ami.on("connect", () => {
      this.isReconnecting = false;
      this.reconnectAttempts = 0;
      this.lastReconnectTime = 0;
      if (this.reconnectTimer) { clearTimeout(this.reconnectTimer); this.reconnectTimer = null; }
      this.log.info(`Conectado ao AMI em ${this.config.host}:${this.config.port} (user=${this.config.user})`);
    });

    this.ami.on("managerevent", (evt) => this._handleEvent(evt));

    this.ami.keepConnected();
  }

  _scheduleReconnect() {
    if (this.isReconnecting) return;
    this.reconnectAttempts++;
    this.lastReconnectTime = Date.now();
    const backoff = Math.min(
      this.reconnectBackoffBase * Math.pow(2, Math.min(this.reconnectAttempts - 1, 3)),
      30000
    );
    this.isReconnecting = true;
    this.log.warn(`Reconectando AMI em ${backoff}ms... (${this.reconnectAttempts}/${this.maxReconnectAttempts})`);
    this.reconnectTimer = setTimeout(() => {
      this.isReconnecting = false;
      this.reconnectTimer = null;
      this.connect();
    }, backoff);
  }

  /**
   * Filtra eventos AMI para deixar passar APENAS:
   *   - eventos com ActionID começando com `actionIdPrefix` (são respostas dos nossos comandos)
   *   - eventos OriginateResponse (cobertura redundante caso o ActionID não venha em todos os campos)
   *   - eventos de QueueStatus em andamento (QueueParams/QueueMember/QueueEntry/QueueStatusComplete)
   *
   * Sem isso, o dialer veria toda a conversa AMI (centenas de eventos/s em prod).
   */
  _handleEvent(evt) {
    const actionId = evt.actionid || evt.ActionID || evt.actionId || "";
    const isOurs = typeof actionId === "string" && actionId.startsWith(this.config.actionIdPrefix);
    const isOriginateResponse = evt.event === "OriginateResponse";
    // QueueStatus emite QueueParams/QueueMember/QueueEntry/QueueStatusComplete carregando
    // o actionid da Action original. Se temos um coletor ativo para esse actionid, deixamos passar.
    const hasActiveQueueStatusCollection = actionId && this.pendingQueueStatus.has(actionId);

    if (!isOurs && !isOriginateResponse && !hasActiveQueueStatusCollection) return;

    // 1) OriginateResponse com nosso ActionID → resolve promise pendente
    if (isOriginateResponse && isOurs) {
      const pending = this.pendingOriginates.get(actionId);
      if (pending) {
        clearTimeout(pending.timer);
        this.pendingOriginates.delete(actionId);
        pending.resolve(evt);
      }
      // Notifica hook externo (CallTracker) sobre a OriginateResponse — independente
      // de haver promise pendente (no MVP, o originate() em step 07 é fire-and-forget).
      if (typeof this.onOriginateResponse === "function") {
        try {
          this.onOriginateResponse(actionId, evt);
        } catch (err) {
          this.log.warn(`onOriginateResponse hook lançou: ${err.message}`);
        }
      }
    }

    // 2) Coleta de QueueStatus em andamento → acumula os subeventos e resolve no Complete
    // Estes subeventos são "ruído" no log porque o QueueService já loga o snapshot agregado;
    // marcamos para suprimir o log debug abaixo.
    let isQueueStatusSubevent = false;
    if (hasActiveQueueStatusCollection) {
      const collection = this.pendingQueueStatus.get(actionId);
      switch (evt.event) {
        case "QueueParams":
          collection.params.push(evt);
          isQueueStatusSubevent = true;
          break;
        case "QueueMember":
          collection.members.push(evt);
          isQueueStatusSubevent = true;
          break;
        case "QueueEntry":
          collection.entries.push(evt);
          isQueueStatusSubevent = true;
          break;
        case "QueueStatusComplete":
          clearTimeout(collection.timer);
          this.pendingQueueStatus.delete(actionId);
          collection.resolve({
            params: collection.params,
            members: collection.members,
            entries: collection.entries,
          });
          isQueueStatusSubevent = true;
          break;
        // outros eventos vinculados ao actionid caem no log abaixo normalmente
      }
    }

    // Log debug só para eventos "interessantes" — pula subeventos de QueueStatus
    // (o snapshot agregado já é logado pelo QueueService).
    if (!isQueueStatusSubevent) {
      this.log.debug("[AMI evt para dialer]", {
        event: evt.event,
        actionid: actionId,
        response: evt.response,
        uniqueid: evt.uniqueid,
        channel: evt.channel,
        reason: evt.reason,
      });
    }
  }

  /**
   * Gera um ActionID único para um Originate.
   * Formato: <prefix><base36 do timestamp>-<6 chars hex random>
   * Ex: "dialer-l1a2b3c4-d5e6f7"
   */
  newActionId() {
    return `${this.config.actionIdPrefix}${Date.now().toString(36)}-${crypto.randomBytes(3).toString("hex")}`;
  }

  /**
   * Origina uma chamada via AMI.
   *
   * IMPORTANTE: este método ainda NÃO é chamado pelo serviço no estágio 1. Está
   * implementado para estar pronto no estágio 2 (loop de discagem).
   *
   * @param {object} params - Parâmetros do Originate (Channel, Context, Exten, Priority, Callerid, Variable, etc.)
   * @param {number} timeoutMs - Tempo máximo para OriginateResponse chegar (default 30000)
   * @returns {Promise<object>} - OriginateResponse com Response: Success|Failure
   */
  originate(params, timeoutMs = 30000) {
    if (!this.ami) {
      return Promise.reject(new Error("AMI não conectado"));
    }

    // Permite override do actionId via params (útil quando o caller já registrou
    // a chamada num tracker externo e quer correlacionar). Caso contrário gera um novo.
    const actionId = params.actionid || this.newActionId();
    const action = {
      action: "Originate",
      async: true,           // permite múltiplos Originates concorrentes
      ...params,
      actionid: actionId,    // ⚠️ DEPOIS do spread — garante que o actionId final é o que vamos rastrear
    };

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingOriginates.delete(actionId);
        reject(new Error(`Originate timeout (${timeoutMs}ms) actionId=${actionId}`));
      }, timeoutMs);

      this.pendingOriginates.set(actionId, { resolve, reject, timer });

      this.ami.action(action, (err) => {
        if (err) {
          clearTimeout(timer);
          this.pendingOriginates.delete(actionId);
          reject(err);
        }
        // Sucesso aqui significa "comando aceito pelo AMI", não "chamada originada".
        // A confirmação real vem em OriginateResponse, tratada em _handleEvent.
      });
    });
  }

  /**
   * Envia `Action: QueueStatus [Queue: <queueName>]` e agrega a resposta.
   *
   * O Asterisk responde emitindo eventos no `managerevent` (não no callback do action):
   *   - 1..N QueueParams (1 por fila quando não filtra; 1 quando filtra por Queue)
   *   - 0..N QueueMember (membros logados na fila)
   *   - 0..N QueueEntry (chamadas aguardando)
   *   - 1   QueueStatusComplete (sinaliza fim)
   * Todos carregam o mesmo `actionid` da Action original.
   *
   * @param {string|null} queueName - filtra por uma fila específica (null = todas)
   * @param {number} timeoutMs - tempo máximo para QueueStatusComplete chegar
   * @returns {Promise<{params:[], members:[], entries:[]}>}
   */
  queueStatus(queueName = null, timeoutMs = 5000) {
    if (!this.ami) {
      return Promise.reject(new Error("AMI não conectado"));
    }

    const actionId = this.newActionId();
    const action = { action: "QueueStatus", actionid: actionId };
    if (queueName) action.queue = queueName;

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingQueueStatus.delete(actionId);
        reject(new Error(`QueueStatus timeout (${timeoutMs}ms) queue=${queueName || "*"} actionId=${actionId}`));
      }, timeoutMs);

      this.pendingQueueStatus.set(actionId, {
        resolve,
        reject,
        timer,
        params: [],
        members: [],
        entries: [],
      });

      this.ami.action(action, (err) => {
        if (err) {
          clearTimeout(timer);
          this.pendingQueueStatus.delete(actionId);
          reject(err);
        }
        // Sucesso aqui = "Action aceita". O agregado real vem em QueueStatusComplete.
      });
    });
  }

  /**
   * Envia Action: Hangup. Espelha terminateCall() do PHP.
   *
   * O Asterisk responde com um "Response: Success" no callback do `ami.action()`
   * (não via managerevent), então a Promise resolve direto com o objeto da lib.
   *
   * @param {string} channel - canal a derrubar (ex.: "SIP/8888-0000abcd" ou "SIP/8888")
   * @returns {Promise<object>} - resposta do AMI
   */
  hangup(channel) {
    if (!this.ami) return Promise.reject(new Error("AMI não conectado"));
    const action = { action: "Hangup", channel };
    return new Promise((resolve, reject) => {
      this.ami.action(action, (err, res) => {
        if (err) reject(err);
        else resolve(res);
      });
    });
  }

  /**
   * Pausa um membro na(s) fila(s) — espelha queuePauseMember do ez-call-api PHP.
   * Interface no formato Local/<member>@from-queue/n (igual ao membro cadastrado na fila).
   *
   * @param {string} member   - ramal (ex.: "6666")
   * @param {string|null} queue - fila específica; null/omitido = TODAS as filas do membro
   * @param {string} reason   - motivo da pausa (ex.: "DIALER-TABULATION")
   */
  queuePause(member, queue = null, reason = DndReason.DIALER_TABULATION) {
    if (!this.ami) return Promise.reject(new Error("AMI não conectado"));
    const action = {
      action: "QueuePause",
      interface: `Local/${member}@from-queue/n`,
      paused: true,
      reason,
    };
    if (queue) action.queue = queue;
    return new Promise((resolve, reject) => {
      this.ami.action(action, (err, res) => (err ? reject(err) : resolve(res)));
    });
  }

  /**
   * Despausa um membro. NB: a lib asterisk-manager (Node) NÃO suporta o action `QueueUnpause`
   * (retorna erro) — o jeito que funciona é `QueuePause` com `paused: false`. (O ez-call-api PHP
   * usa PAMI com QueueUnpauseAction, que funciona lá, mas aqui é outra lib.) Confirmado em teste 2026-05-27.
   * O "destravar" oficial do fluxo é feito pela api PHP; este método existe p/ recuperação (timeout, etc.).
   */
  queueUnpause(member, queue = null) {
    if (!this.ami) return Promise.reject(new Error("AMI não conectado"));
    const action = { action: "QueuePause", interface: `Local/${member}@from-queue/n`, paused: false };
    if (queue) action.queue = queue;
    return new Promise((resolve, reject) => {
      this.ami.action(action, (err, res) => (err ? reject(err) : resolve(res)));
    });
  }

  /**
   * Liga/desliga DND de um ramal via AstDB — espelha putDND/delDnd do ez-call-api
   * (DBPut/DBDel família=DND, key=<ext>).
   *
   * O valor gravado é um MOTIVO (default "DIALER-TABULATION"), não "YES". Fundamentado na doc
   * do Asterisk/FreePBX: o dialplan checa DND por NÃO-VAZIO (`GotoIf($["${DB(DND/${ext})}" = ""]...)`),
   * não por `== "YES"` — então qualquer valor não-vazio = DND ativo (chamada bloqueada/rerroteada).
   * O `inDND()` do ez-call-api também usa presença (`dbGet ? true : false`), e `getDndValue()`
   * permite distinguir "tabulação do dialer" de DND manual. Espelha o `reason` do QueuePause.
   * Ressalva: integração externa que compare estritamente `== "YES"` não reconheceria — no EzCall não é o caso.
   *
   * @param {string} extension
   * @param {boolean} on - true = liga DND (DBPut); false = remove (DBDel)
   * @param {string} value - motivo gravado quando on=true (default "DIALER-TABULATION")
   */
  setDnd(extension, on = true, value = DndReason.DIALER_TABULATION) {
    if (!this.ami) return Promise.reject(new Error("AMI não conectado"));
    const action = on
      ? { action: "DBPut", family: "DND", key: extension, val: value }
      : { action: "DBDel", family: "DND", key: extension };
    return new Promise((resolve, reject) => {
      this.ami.action(action, (err, res) => (err ? reject(err) : resolve(res)));
    });
  }

  /**
   * Lê o DND de um ramal no AstDB (DBGet família=DND, key=<ext>). Espelha o setDnd.
   * O valor do DBGet chega num EVENTO `dbgetresponse` correlacionado por actionid (o callback
   * da ação só dá Response:Success); chave inexistente vem como ERRO "Database entry not found".
   * Resolve: string (em DND) | null (sem DND) ; reject em erro real de AMI / timeout.
   * @param {string} extension
   * @param {number} timeoutMs
   * @returns {Promise<string|null>}
   */
  getDnd(extension, timeoutMs = 5000) {
    if (!this.ami) return Promise.reject(new Error("AMI não conectado"));
    const actionId = this.newActionId();
    return new Promise((resolve, reject) => {
      let settled = false;
      const cleanup = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.ami.removeListener("dbgetresponse", onResponse);
      };
      const onResponse = (evt) => {
        const id = evt && (evt.actionid || evt.ActionID);
        if (id !== actionId) return; // não é a nossa resposta
        const val = evt.val != null ? evt.val : evt.value;
        cleanup();
        resolve(val != null && val !== "" ? String(val) : null);
      };
      const timer = setTimeout(() => {
        cleanup();
        reject(new Error(`DBGet DND/${extension} timeout`));
      }, timeoutMs);
      if (typeof timer.unref === "function") timer.unref();

      this.ami.on("dbgetresponse", onResponse);
      this.ami.action(
        { action: "DBGet", family: "DND", key: extension, actionid: actionId },
        (err) => {
          if (settled) return;
          if (err) {
            const msg = ((err && err.message) || String(err)).toLowerCase();
            if (msg.includes("not found") || msg.includes("no such") || msg.includes("entry not")) {
              cleanup();
              return resolve(null); // chave ausente = sem DND
            }
            cleanup();
            return reject(err);
          }
          // Response: Success → o valor virá no evento dbgetresponse (onResponse) ou timeout.
        }
      );
    });
  }

  async disconnect() {
    if (this.reconnectTimer) { clearTimeout(this.reconnectTimer); this.reconnectTimer = null; }
    // Cancela promises pendentes
    for (const [actionId, pending] of this.pendingOriginates.entries()) {
      clearTimeout(pending.timer);
      pending.reject(new Error("AMI desconectando"));
    }
    this.pendingOriginates.clear();
    for (const [actionId, collection] of this.pendingQueueStatus.entries()) {
      clearTimeout(collection.timer);
      collection.reject(new Error("AMI desconectando"));
    }
    this.pendingQueueStatus.clear();
    if (this.ami) {
      try {
        this.ami.removeAllListeners();
        if (typeof this.ami.disconnect === "function") this.ami.disconnect();
      } catch (err) {
        this.log.error("Erro ao desconectar AMI:", err.message);
      }
      this.ami = null;
    }
  }
}

module.exports = AmiClient;
