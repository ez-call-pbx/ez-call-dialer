/**
 * CallTracker
 *
 * Acompanha SOMENTE as chamadas originadas pelo dialer (correlação via ActionID).
 *
 * Por que não rastrear todas as chamadas das filas observadas:
 *   Em poucos minutos teríamos milhares de attempts em memória de chamadas inbound,
 *   transferências, callbacks, etc. — coisas que NÃO são responsabilidade do discador.
 *   Métricas globais de fila são responsabilidade do consumer-metrics (no roadmap).
 *
 * Estados de um Attempt (máquina de estado simplificada):
 *
 *      ORIGINATED ──► RINGING ──► ANSWERED ──► HUNG_UP ──► WRAP_UP ──► CLOSED
 *           │           │            │            │            │
 *           └─ NO_ANSWER (DialEnd com dialstatus != ANSWER + Hangup)
 *           └─ BUSY (dialstatus=BUSY)
 *           └─ FAILED (dialstatus=CONGESTION ou erro)
 *
 * Mapeamento de eventos AMI → transição:
 *
 *   Step `07-originate` chama `originate()` e marca attempt via `register(actionId, campaign, lead)`.
 *      → estado = ORIGINATED, originated_at = now
 *
 *   OriginateResponse com nosso ActionID chega (vinda do AmiClient via `attachOriginate()`):
 *      → vincula linkedid + uniqueid; status passa para REGISTERED (esperando eventos do Stream)
 *
 *   StreamListener vê eventos com esse linkedid:
 *      - DialBegin destchannel apontando para ramal de agente → RINGING + agent_extension
 *      - BridgeEnter no canal do agente (uniqueid==agent channel)
 *           OU AgentConnect → ANSWERED, answered_at = now
 *      - Hangup com uniqueid===linkedid → HUNG_UP, hangup_at = now, calcula talk_time_sec
 *      - DialEnd com dialstatus em {BUSY, NOANSWER, CONGESTION} → status final correspondente
 *
 *   AgentStateService detecta `agent-pause` (subject "agent-pause") do agente envolvido após HUNG_UP:
 *      → WRAP_UP, wrap_up_started_at = now
 *
 *   AgentStateService detecta `agent-unpause` do mesmo agente:
 *      → CLOSED, wrap_up_ended_at = now, calcula wrap_up_sec
 *
 *   Limpeza automática: attempts em estado CLOSED são purgados após `retentionMs` (default 5min).
 */

// Estados "em voo" (chamada ainda tocando/falando) — usados por countActive() para o pacing
// da URA. Terminais (HUNG_UP, NO_ANSWER, BUSY, FAILED, CONGESTION, CANCEL, ABANDONED, WRAP_UP,
// CLOSED) NÃO contam: a chamada já acabou, não ocupa slot de "simultânea".
const IN_FLIGHT_STATES = new Set(["ORIGINATED", "REGISTERED", "RINGING", "ANSWERED"]);

// Estados TERMINAIS purgáveis por idade no _cleanup(). Inclui CLOSED (fluxo normal) E os
// "terminados sem fechar": HUNG_UP/NO_ANSWER/BUSY/etc. Sem isso, uma chamada de URA atendida
// (ANSWERED→HUNG_UP, sem agente p/ wrap-up→CLOSED) — ou uma de fila sem tabulação — ficaria
// no Map para sempre (vazamento de memória). EM_VOO e WRAP_UP NÃO são purgados por idade.
const PURGEABLE_TERMINAL_STATES = new Set([
  "CLOSED", "HUNG_UP", "NO_ANSWER", "BUSY", "CONGESTION", "CANCEL", "ABANDONED", "FAILED",
]);

// Estados em que um attempt terminou SEM atender → todos os ramais que tocaram devem ter o
// card fechado (phase=cancelled). HUNG_UP implica atendimento (tratado pelo ramo answered_at),
// incluído por robustez.
// NOTA: NOANSWER/CANCELED são as variantes CRUAS do dialstatus do Asterisk (attempt.state é
// setado cru no DialEnd, ANTES de _stateToPatch normalizar p/ NO_ANSWER/CANCELED) — NÃO remover
// como se fossem "duplicatas".
const RING_TERMINAL_STATES = new Set([
  "NO_ANSWER", "NOANSWER", "BUSY", "CONGESTION", "CANCEL", "CANCELED", "FAILED", "ABANDONED", "HUNG_UP",
]);

class CallTracker {
  constructor({ retentionMs, log, uraMinAnswerSec = 2, onAsteriskIds = null, onStateChange = null, onAnswered = null, onAttemptFailed = null, onCallEnded = null, onRinging = null, onRingCancelled = null }) {
    this.retentionMs = retentionMs || 5 * 60 * 1000;
    this.log = log;

    // Limiar (segundos) abaixo do qual um atendimento de URA SEM agente é tratado como answer
    // falso da operadora. Setado por tick pelo DialerPipeline a partir do setting global
    // `dialer/ura_min_answer_seconds`. 0 (ou inválido) → regra desligada / default 2.
    this.uraMinAnswerSec = Number.isFinite(uraMinAnswerSec) ? uraMinAnswerSec : 2;

    // Hook opcional de persistência: chamado quando uniqueid/linkedid de um attempt
    // que tem dbAttemptId ficam conhecidos. Mantém o CallTracker puro (sem dependência
    // de banco) — o DialerService liga isso ao CallAttemptRepository.attachAsterisk.
    //   onAsteriskIds(dbAttemptId, { uniqueid, linkedid })
    this.onAsteriskIds = onAsteriskIds;

    // Hook opcional de persistência de transição de estado da chamada (RINGING/ANSWERED/
    // FINISHED/NO_ANSWER/...). O DialerService liga ao CallAttemptRepository.applyTransition.
    // Mantém o CallTracker dono da máquina de estado e sem dependência de banco.
    //   onStateChange({ attemptId, dialQueueId, leadId, attempt, dialQueueStatus, leadStatus })
    this.onStateChange = onStateChange;

    // Hook opcional disparado quando o agente ATENDE uma chamada do dialer. O DialerService
    // liga isso a: (a) travar o agente via AMI (DND+QueuePause) e (b) publicar dialer-call no
    // Redis (push do form ao painel). Mantém o tracker puro (sem AMI/Redis/banco).
    //   onAnswered({ attemptId(db), leadId, campaignId, agentExtension, number, linkedid })
    this.onAnswered = onAnswered;

    // Hook opcional disparado em transições FINAIS NÃO-sucesso (NO_ANSWER, BUSY, CONGESTION,
    // CANCEL, FAILED). NÃO dispara para HUNG_UP (sucesso) nem ABANDONED (cliente desistiu).
    // DialerService liga ao PhonePromotionService — Plano B: tenta o próximo phone do lead
    // ou marca lead como INVALID (esgotamento).
    //   onAttemptFailed({ attemptId(db), leadId, phoneId, campaignId, finalState })
    this.onAttemptFailed = onAttemptFailed;

    // Hook opcional disparado quando uma chamada ANSWERED do dialer TERMINA (HUNG_UP) num
    // ramal de agente. DialerService liga ao AgentStateService.markDialerCallEnded — inicia
    // a janela de wrap-up cooldown desse ramal. Só dispara em ANSWERED (NO_ANSWER/BUSY não).
    //   onCallEnded({ extension, campaignId })
    this.onCallEnded = onCallEnded;

    // Hook opcional disparado quando a fila/automático TOCA o ramal de um agente (Etapa 1 —
    // notificação de toque, ANTES do atendimento). DialerService liga ao _handleRinging →
    // publica dialer-call phase=ringing. INFORMATIVO: NÃO trava o agente. Só dispara com
    // dbAttemptId (chamada real; espelha o guard do onAnswered).
    //   onRinging({ attemptId(db), leadId, campaignId, agentExtension, number })
    this.onRinging = onRinging;

    // Hook opcional disparado quando um ramal que estava tocando PARA de tocar sem virar o
    // atendente (perdedor de ringall, abandono, no-answer). DialerService → _handleRingCancelled
    // → publica dialer-call phase=cancelled (fecha o card). Só p/ ramais que receberam onRinging.
    //   onRingCancelled({ attemptId(db), extension })
    this.onRingCancelled = onRingCancelled;

    // Map<attemptId, Attempt>
    this.attempts = new Map();
    // Map<actionId, attemptId>
    this.byActionId = new Map();
    // Map<linkedid, attemptId>
    this.byLinkedId = new Map();
    // Map<agent_extension_que_ESTÁ_em_chamada_nossa, attemptId>
    // Permite reagir a `agent-pause` do agente envolvido em uma chamada que terminou.
    this.activeAgents = new Map();

    this._nextId = 1;
    this._cleanupTimer = null;
  }

  start() {
    // Cleanup periódico a cada 30s — remove attempts CLOSED há mais de retentionMs
    this._cleanupTimer = setInterval(() => this._cleanup(), 30000);
    if (typeof this._cleanupTimer.unref === "function") this._cleanupTimer.unref();
    this.log.info(`CallTracker iniciado (retenção pós-fechamento = ${this.retentionMs}ms)`);
  }

  stop() {
    if (this._cleanupTimer) {
      clearInterval(this._cleanupTimer);
      this._cleanupTimer = null;
    }
  }

  /**
   * Registra um Originate que o dialer disparou. Chamado pelo step 07.
   * Retorna o attemptId (uso interno e p/ log).
   */
  register({ actionId, campaignId, leadId, number, phoneId = null, attemptId: dbAttemptId = null, dialQueueId = null, agentExtension = null, directExtension = false, kind = null }) {
    const attemptId = `att-${this._nextId++}`;
    const now = Date.now();
    const attempt = {
      attemptId,
      // dbAttemptId/dialQueueId: ponteiros para a linha real no banco (dialer_campaign_*).
      // Em DRY_RUN ficam null (o step 07 não persiste); aí o hook de persistência não dispara.
      dbAttemptId,
      dialQueueId,
      campaignId,
      leadId,
      // phoneId: identifica QUAL telefone do lead foi discado nesta tentativa. Usado pelo
      // onAttemptFailed (Plano B) para promover o PRÓXIMO phone do mesmo lead.
      phoneId,
      number,
      actionId,
      linkedid: null,
      uniqueid: null,
      // agentExtension CONHECIDO no register (callExtension/AUTOMÁTICO: originamos SIP/<ext>).
      // Quando vem preenchido, o DialBegin NÃO o sobrescreve do destchannel (que é o tronco).
      // Em fila (Preditivo) nasce null e o DialBegin o extrai do destchannel (= agente, destino do Dial).
      agentExtension: agentExtension || null,
      // directExtension: discagem direta ao ramal (Automático), sem fila. Nesse modo o ANSWERED
      // vem do BridgeEnter (agente↔lead); em fila vem do AgentConnect (BridgeEnter é ignorado).
      directExtension: !!directExtension,
      // kind: tipo de discagem. "URA" liga o ramo sem-agente (atende via Newstate=Up,
      // sem AgentConnect/BridgeEnter). null/ausente = fluxo de fila/ramal de sempre.
      kind: kind || null,
      state: "ORIGINATED",
      originated_at: now,
      answered_at: null,
      hangup_at: null,
      wrap_up_started_at: null,
      wrap_up_ended_at: null,
      talk_time_sec: null,
      wrap_up_sec: null,
      lastError: null,
      // Etapa 1 (notificação de toque): ramais que JÁ receberam onRinging / onRingCancelled
      // para este attempt. Transitórios (só UI) — nunca persistidos no banco.
      _ringEmitted: new Set(),
      _ringCancelled: new Set(),
      // URA→fila→agente: garante que o onAnswered do agente dispare só uma vez (AgentConnect
      // pode repetir). Só usado quando kind==="URA". Transitório.
      _uraAgentAnswered: false,
    };
    this.attempts.set(attemptId, attempt);
    this.byActionId.set(actionId, attemptId);
    this.log.debug(`[tracker] register ${attemptId} campaign=${campaignId} number=${number}`);
    return attemptId;
  }

  /**
   * Associa uma OriginateResponse a um attempt já registrado.
   * Chamado pelo AmiClient (via hook em `_handleEvent`) quando o ActionID casa.
   */
  attachOriginateResponse(actionId, originateResponse) {
    const attemptId = this.byActionId.get(actionId);
    if (!attemptId) return; // não é uma chamada do dialer

    const attempt = this.attempts.get(attemptId);
    if (!attempt) return;

    // OriginateResponse traz uniqueid; o linkedid SOMENTE chega via eventos do Stream.
    // Em chamadas do tipo Local/, o linkedid normalmente == uniqueid da primeira metade.
    // "<unknown>" é o valor que o Asterisk devolve quando o Originate FALHA (nenhum canal
    // foi criado) — não é um uniqueid real, então tratamos como ausente (null).
    const rawUniqueid = originateResponse.uniqueid;
    attempt.uniqueid = rawUniqueid && rawUniqueid !== "<unknown>" ? rawUniqueid : null;
    if (attempt.uniqueid && !attempt.linkedid) {
      // Heurística: assumimos linkedid == uniqueid (Asterisk garante isso para canais "raiz").
      // Newchannel vindo do Stream confirma e sobrescreve se diferente.
      attempt.linkedid = attempt.uniqueid;
      this.byLinkedId.set(attempt.linkedid, attemptId);
    }
    attempt.lastError = originateResponse.response === "Success" ? null : (originateResponse.reason || "originate-failure");
    this.log.debug(`[tracker] originateResponse ${attemptId} uniqueid=${attempt.uniqueid} response=${originateResponse.response}`);

    // Persiste uniqueid/linkedid no banco (se este attempt tem linha real e há hook).
    this._persistAsteriskIds(attempt);

    // Gap A — originate FALHOU e SEM uniqueid p/ correlacionar (Asterisk devolve "<unknown>"
    // quando o canal não atendeu): o Stream NUNCA vai terminalizar este attempt → ficaria preso
    // em ORIGINATED e a fila só se curaria pelo TTL de reserva (~2min). Fecha aqui como NO_ANSWER
    // (→ dial_queue FAILED → reagenda/esgota + promove o próximo telefone), desde que ainda não
    // tenha atendido. O caso COM uniqueid real é deixado p/ o Stream (Hangup/DialEnd → desfecho
    // preciso); o dedup do _persistTransition evita dupla-transição se ambos dispararem.
    if (
      originateResponse.response !== "Success" &&
      !attempt.uniqueid &&
      !attempt.answered_at &&
      (attempt.state === "ORIGINATED" || attempt.state === "REGISTERED" || attempt.state === "RINGING")
    ) {
      attempt.state = "NO_ANSWER";
      attempt.hangup_at = attempt.hangup_at || Date.now();
      // Carimbo de auditoria (não muda o desfecho): no Automático (directExtension) o ramal do AGENTE
      // é a origem do Originate e o número do lead NUNCA chega a ser discado → distingue, na timeline
      // do lead, "agente não atendeu" de "número não atendeu". URA/Preditivo discam o número (sem carimbo).
      if (attempt.directExtension) {
        attempt.failure_reason = "AGENT_NO_ANSWER";
      }
      this.log.info(
        `[tracker] ${attempt.attemptId} originate falhou sem uniqueid → NO_ANSWER (reason=${originateResponse.reason})`
      );
      this._persistTransition(attempt);
    }
  }

  /**
   * Dispara o hook de persistência com os ids Asterisk conhecidos do attempt.
   * No-op se o attempt não tem dbAttemptId (DRY_RUN) ou não há hook configurado.
   * Idempotente: só dispara quando há algo novo a gravar (evita writes repetidos).
   */
  _persistAsteriskIds(attempt) {
    if (!this.onAsteriskIds || !attempt.dbAttemptId) return;
    if (!attempt.uniqueid && !attempt.linkedid) return;

    // Evita re-gravar os mesmos valores: guarda o último par persistido.
    const signature = `${attempt.uniqueid || ""}|${attempt.linkedid || ""}`;
    if (attempt._persistedIdsSignature === signature) return;
    attempt._persistedIdsSignature = signature;

    Promise.resolve(
      this.onAsteriskIds(attempt.dbAttemptId, { uniqueid: attempt.uniqueid, linkedid: attempt.linkedid })
    ).catch((err) => this.log.warn(`[tracker] falha ao persistir ids Asterisk (attempt db#${attempt.dbAttemptId}): ${err.message}`));
  }

  /**
   * Traduz o estado atual (memória) para um patch no banco e dispara onStateChange.
   * No-op se o attempt não tem dbAttemptId (DRY_RUN) ou não há hook.
   *
   * Mapa tracker-state → (attempt.status, dial_queue.status, lead.status):
   *   RINGING                    → RINGING   | DIALING  | (lead inalterado: já DIALING)
   *   ANSWERED                   → ANSWERED  | ANSWERED | IN_ATTENDANCE
   *   HUNG_UP (atendeu+desligou) → FINISHED  | COMPLETED| (lead segue p/ tabulação — Cenário C depois)
   *   NO_ANSWER/BUSY/CONGESTION  → <mesmo>   | FAILED   | READY (libera p/ próxima tentativa/telefone)
   */
  _persistTransition(attempt) {
    if (!this.onStateChange || !attempt.dbAttemptId) return;

    const map = this._stateToPatch(attempt);
    if (!map) return;

    // Dedup: não re-disparar o mesmo status de attempt.
    if (attempt._persistedState === map.attempt.status) return;
    attempt._persistedState = map.attempt.status;

    Promise.resolve(
      this.onStateChange({
        attemptId: attempt.dbAttemptId,
        dialQueueId: attempt.dialQueueId || null,
        leadId: attempt.leadId || null,
        attempt: map.attempt,
        dialQueueStatus: map.dialQueueStatus,
        leadStatus: map.leadStatus,
      })
    ).catch((err) => this.log.warn(`[tracker] falha ao persistir transição (attempt db#${attempt.dbAttemptId} → ${map.attempt.status}): ${err.message}`));

    // Plano B (gatilho B): se a transição é FALHA final do attempt (dial_queue → FAILED),
    // promove o próximo telefone do lead. Discriminador robusto: o _stateToPatch só devolve
    // dialQueueStatus='FAILED' para NO_ANSWER/BUSY/CONGESTION/CANCEL/FAILED — exatamente os
    // estados em que queremos tentar outro phone. HUNG_UP devolve 'COMPLETED', ABANDONED
    // tem caminho próprio sem onStateChange p/ FAILED.
    if (this.onAttemptFailed && map.dialQueueStatus === "FAILED") {
      Promise.resolve(
        this.onAttemptFailed({
          attemptId: attempt.dbAttemptId,
          leadId: attempt.leadId || null,
          phoneId: attempt.phoneId || null,
          campaignId: attempt.campaignId || null,
          finalState: map.attempt.status,
        })
      ).catch((err) => this.log.warn(`[tracker] falha em onAttemptFailed (attempt db#${attempt.dbAttemptId}): ${err.message}`));
    }
  }

  /**
   * Etapa 1 — dispara onRinging para um ramal que a fila/automático começou a tocar.
   * Idempotente por ramal. Só com dbAttemptId (chamada real) — espelha o guard do onAnswered.
   */
  _emitRinging(attempt, extension) {
    if (!this.onRinging || !attempt.dbAttemptId || !extension) return;
    if (attempt._ringEmitted.has(extension)) return;
    attempt._ringEmitted.add(extension);
    Promise.resolve(
      this.onRinging({
        attemptId: attempt.dbAttemptId,
        leadId: attempt.leadId,
        campaignId: attempt.campaignId,
        agentExtension: extension,
        number: attempt.number,
      })
    ).catch((err) => this.log.warn(`[tracker] onRinging hook falhou (attempt db#${attempt.dbAttemptId}): ${err.message}`));
  }

  /**
   * Etapa 1 — dispara onRingCancelled para um ramal que parou de tocar sem atender.
   * Só p/ ramais que receberam onRinging; idempotente.
   */
  _emitRingCancelled(attempt, extension) {
    if (!this.onRingCancelled || !attempt.dbAttemptId || !extension) return;
    if (!attempt._ringEmitted.has(extension)) return; // nunca tocou → nada a cancelar
    if (attempt._ringCancelled.has(extension)) return;
    attempt._ringCancelled.add(extension);
    Promise.resolve(
      this.onRingCancelled({ attemptId: attempt.dbAttemptId, extension })
    ).catch((err) => this.log.warn(`[tracker] onRingCancelled hook falhou (attempt db#${attempt.dbAttemptId}): ${err.message}`));
  }

  /**
   * Resolve os cards de toque numa transição: se a chamada ATENDEU, cancela todos os ramais
   * que tocaram EXCETO o atendente (agentExtension — mesmo valor que o onAnswered usa). Se
   * terminou SEM atender, cancela TODOS. O atendente NÃO é cancelado: seu card vira modal via
   * phase=answered no front.
   */
  _resolveRingingOnTransition(attempt) {
    if (!attempt._ringEmitted || attempt._ringEmitted.size === 0) return;
    if (attempt.answered_at) {
      for (const ext of attempt._ringEmitted) {
        if (ext !== attempt.agentExtension) this._emitRingCancelled(attempt, ext);
      }
    } else if (RING_TERMINAL_STATES.has(attempt.state)) {
      for (const ext of attempt._ringEmitted) this._emitRingCancelled(attempt, ext);
    }
  }

  /**
   * URA→fila→agente: a URA caiu numa fila e um AGENTE atendeu (AgentConnect). O `answered_at` já
   * foi marcado no `Newstate=Up` (atendimento do CLIENTE, antes da fila); aqui disparamos o MESMO
   * fluxo do preditivo para o agente: persiste quem atendeu (`extension`), cancela os cards dos
   * ramais perdedores e dispara `onAnswered` → DialerService limpa o card do atendente, abre a
   * `TabulationModal` e trava o agente p/ tabulação (DND+QueuePause). Idempotente: `AgentConnect`
   * pode repetir (transferência/ringall), mas o atendimento do agente notifica uma única vez.
   */
  _handleUraAgentConnect(attempt) {
    if (attempt._uraAgentAnswered) return;
    if (!attempt.agentExtension) {
      // AgentConnect sem ramal conhecido (não houve DialBegin @from-queue antes) — não há p/ quem
      // notificar. Não deveria ocorrer no fluxo real (o Dial da fila precede o AgentConnect).
      this.log.warn(`[tracker] ${attempt.attemptId} URA→fila AgentConnect sem agentExtension — sem notificação`);
      return;
    }
    attempt._uraAgentAnswered = true;
    this.activeAgents.set(attempt.agentExtension, attempt.attemptId);
    this.log.info(`[tracker] ${attempt.attemptId} URA→fila ATENDIDA pelo agente ${attempt.agentExtension}`);
    // Estado já é ANSWERED (cliente). Re-persistir grava o `extension` do agente (na URA→fila ficava
    // nulo, pois antes o AgentConnect era ignorado) — `_stateToPatch` ANSWERED usa `agentExtension`.
    this._persistTransition(attempt);
    // Cancela os cards dos ramais perdedores (ringall); o do atendente vira modal via phase=answered.
    this._resolveRingingOnTransition(attempt);
    // Notifica o atendimento → DialerService trava o agente (AMI) + publica dialer-call (Redis).
    if (this.onAnswered && attempt.dbAttemptId) {
      Promise.resolve(
        this.onAnswered({
          attemptId: attempt.dbAttemptId,
          leadId: attempt.leadId,
          campaignId: attempt.campaignId,
          agentExtension: attempt.agentExtension,
          number: attempt.number,
          linkedid: attempt.linkedid,
        })
      ).catch((err) => this.log.warn(`[tracker] onAnswered (URA→fila) hook falhou (attempt db#${attempt.dbAttemptId}): ${err.message}`));
    }
  }

  /**
   * Calcula os campos TEMPORAIS derivados a partir dos marcos em memória (Frente A).
   * Retorna só o que é calculável com os marcos disponíveis — não força 0/null onde não se aplica.
   *   ring_seconds       = answered_at − ringing_at   (tocou até atender)
   *   queue_wait_seconds = (answered_at | hangup_at) − queue_joined_at  (tempo na fila)
   *   total_seconds      = ended_at − originated_at   (duração ponta a ponta)
   *   bridged_at         = answered_at                (no fluxo atual, BridgeEnter == answer)
   *   hangup_cause       = event.cause capturado no Hangup
   */
  _timingFields(attempt) {
    const f = {};
    const ended = attempt.hangup_at || null;

    if (attempt.answered_at && attempt.ringing_at) {
      f.ring_seconds = Math.max(0, Math.round((attempt.answered_at - attempt.ringing_at) / 1000));
    }
    if (attempt.queue_joined_at) {
      // Fim da espera na fila: atendeu (saiu p/ agente), abandonou (QueueCallerAbandon) ou caiu.
      const leftQueueAt = attempt.answered_at || attempt.abandoned_at || ended;
      if (leftQueueAt) {
        f.queue_wait_seconds = Math.max(0, Math.round((leftQueueAt - attempt.queue_joined_at) / 1000));
      }
    }
    if (ended) {
      f.total_seconds = Math.max(0, Math.round((ended - attempt.originated_at) / 1000));
    }
    if (attempt.answered_at) {
      f.bridged_at = new Date(attempt.answered_at);
    }
    if (attempt.hangupCause) {
      f.hangup_cause = attempt.hangupCause;
    }
    return f;
  }

  /**
   * Answer falso da URA: a URA "atendeu" (Newstate=Up) mas a chamada durou menos que o
   * limiar E não houve atendimento de AGENTE (URA→fila). Caso clássico de answer supervision
   * falso da operadora (billsec≈1). Só URA sem agente → reclassificável sem efeito colateral.
   */
  _isUraFalseAnswer(attempt) {
    return (
      attempt.kind === "URA" &&
      !attempt._uraAgentAnswered &&
      attempt.talk_time_sec != null &&
      this.uraMinAnswerSec > 0 &&
      attempt.talk_time_sec < this.uraMinAnswerSec
    );
  }

  /** Converte o estado do tracker no patch de colunas do banco. Retorna null se não há o que persistir. */
  _stateToPatch(attempt) {
    const s = attempt.state;
    const toDate = (ms) => (ms ? new Date(ms) : null);

    switch (s) {
      case "RINGING":
        return {
          // `extension` no RINGING só p/ Automático (ramal-alvo direto, vale mesmo sem atender →
          // AGENT_NO_ANSWER). No Preditivo a fila toca VÁRIOS ramais; o agentExtension aqui é só "o
          // último membro que tocou" — gravá-lo relacionaria um agente a uma chamada que pode abandonar
          // sem ninguém atender. No Preditivo o extension só é gravado no AgentConnect/ANSWERED (quem conectou).
          attempt: {
            status: "RINGING",
            ringing_at: new Date(),
            extension: attempt.directExtension ? attempt.agentExtension || null : null,
          },
          dialQueueStatus: "DIALING",
          leadStatus: null,
        };
      case "ANSWERED":
        return {
          attempt: {
            status: "ANSWERED",
            answered_at: toDate(attempt.answered_at),
            queue_joined_at: toDate(attempt.queue_joined_at),
            extension: attempt.agentExtension || null,
            ...this._timingFields(attempt), // ring_seconds, queue_wait_seconds, bridged_at (já há answer)
          },
          dialQueueStatus: "ANSWERED",
          // URA não tem atendimento de agente → não marca o lead como IN_ATTENDANCE.
          leadStatus: attempt.kind === "URA" ? null : "IN_ATTENDANCE",
        };
      case "HUNG_UP":
        // Answer falso da URA (sem agente, duração < limiar): reclassifica como NO_ANSWER puro
        // (não-contato) → lead volta a discável/reciclável, em vez de COMPLETED. Limpa answered_at
        // ANTES de _timingFields para não derivar ring_seconds/bridged_at de um atendimento descartado.
        if (this._isUraFalseAnswer(attempt)) {
          const talk = attempt.talk_time_sec || 0;
          attempt.answered_at = null;
          return {
            attempt: {
              status: "NO_ANSWER",
              failure_reason: "FALSE_ANSWER",
              answered_at: null,
              ended_at: toDate(attempt.hangup_at),
              talk_seconds: talk,
              ...this._timingFields(attempt),
            },
            dialQueueStatus: "FAILED",
            leadStatus: "READY",
          };
        }
        // Atendeu e desligou → tentativa concluída. talk_seconds calculado pelo tracker.
        return {
          attempt: {
            status: "FINISHED",
            ended_at: toDate(attempt.hangup_at),
            queue_joined_at: toDate(attempt.queue_joined_at),
            talk_seconds: attempt.talk_time_sec || 0,
            ...this._timingFields(attempt), // ring/total/queue_wait/bridged/hangup_cause
          },
          dialQueueStatus: "COMPLETED",
          // Fila/Automático: lead segue p/ tabulação (null). URA (broadcast, sem agente):
          // contato concluído → lead COMPLETED (não disca de novo).
          leadStatus: attempt.kind === "URA" ? "COMPLETED" : null,
        };
      // Atenção à nomenclatura: o Asterisk manda dialstatus SEM underscore (NOANSWER, CANCEL),
      // mas o schema do attempt usa NO_ANSWER/CANCELED. Normalizamos aqui.
      case "NOANSWER":
      case "NO_ANSWER":
      case "BUSY":
      case "CONGESTION":
      case "CANCEL":
      case "CANCELED":
      case "FAILED": {
        // Não atendeu → tentativa falhou; libera o lead para próxima tentativa/telefone.
        const statusMap = { NOANSWER: "NO_ANSWER", CANCEL: "CANCELED" };
        return {
          attempt: {
            status: statusMap[s] || s,
            ended_at: toDate(attempt.hangup_at) || new Date(),
            // só inclui se carimbado (ex.: AGENT_NO_ANSWER no Automático) — NO_ANSWER do número fica sem reason
            ...(attempt.failure_reason ? { failure_reason: attempt.failure_reason } : {}),
            ...this._timingFields(attempt), // total_seconds + hangup_cause (sem answer: sem ring/queue_wait)
          },
          dialQueueStatus: "FAILED",
          leadStatus: "READY",
        };
      }
      case "ABANDONED":
        // Cliente ATENDEU, entrou na fila e DESISTIU antes de um agente atender (KPI de qualidade).
        // Distinto de CANCELED (desistiu antes da fila) e NO_ANSWER (não atendeu o telefone).
        // failure_reason guarda a fila p/ relatório de taxa de abandono.
        // queue_wait_seconds aqui = TEMPO DE ABANDONO (quanto esperou na fila antes de desistir).
        return {
          attempt: {
            status: "ABANDONED",
            ended_at: toDate(attempt.hangup_at) || new Date(),
            queue_joined_at: toDate(attempt.queue_joined_at),
            failure_reason: attempt.abandonedInQueue ? `ABANDONED_IN_QUEUE:${attempt.abandonedInQueue}` : "ABANDONED_IN_QUEUE",
            ...this._timingFields(attempt), // queue_wait_seconds = tempo de abandono; total_seconds; hangup_cause
          },
          dialQueueStatus: "FAILED",
          leadStatus: "READY",
        };
      default:
        return null;
    }
  }

  /**
   * Aplica um evento AMI (vindo do Stream Redis) ao attempt correspondente.
   * Eventos com linkedid desconhecido são IGNORADOS — não são nossos.
   */
  handleAmiEvent(event) {
    const linkedid = event.linkedid || event.destlinkedid;
    if (!linkedid) return;

    const attemptId = this.byLinkedId.get(linkedid);
    if (!attemptId) return; // chamada de terceiros — ignora

    const attempt = this.attempts.get(attemptId);
    if (!attempt) return;

    switch (event.event) {
      case "QueueCallerJoin":
        if (attempt.kind === "URA") {
          this.log.warn(`[tracker] ${attempt.attemptId} URA transferida p/ fila (QueueCallerJoin) — fluxo não suportado neste design; ignorando`);
          break;
        }
        // O caller (número que discamos) ENTROU na fila. Marca isso para distinguir, no
        // hangup, "abandonou na fila" (entrou e desistiu) de "cancelou" (caiu antes da fila).
        // Campos reais observados: { event, channel: Local/<num>@EZSOFT-..., queue: '100', linkedid }
        attempt.enteredQueue = true;
        attempt.queueName = event.queue || attempt.queueName || null;
        // queue_joined_at: marco para medir tempo na fila (→ atendimento ou → abandono).
        // Só registra o PRIMEIRO Join (a chamada pode passar por mais de uma fila).
        if (!attempt.queue_joined_at) attempt.queue_joined_at = Date.now();
        this.log.debug(`[tracker] ${attempt.attemptId} entrou na fila ${attempt.queueName}`);
        break;

      case "QueueCallerAbandon":
        // O caller DESISTIU na fila antes de um agente atender → ABANDONO (KPI de qualidade).
        // O Asterisk só emite este evento nesse caso específico (≠ QueueCallerLeave, que também
        // ocorre quando um agente atende). Marca o estado; o Hangup subsequente fecha.
        if (!attempt.answered_at && attempt.state !== "ABANDONED") {
          attempt.state = "ABANDONED";
          attempt.abandoned_at = Date.now(); // fim da espera na fila → tempo de abandono
          attempt.abandonedInQueue = event.queue || attempt.queueName || null;
          this.log.info(`[tracker] ${attempt.attemptId} ABANDONOU na fila ${attempt.abandonedInQueue}`);
          this._persistTransition(attempt);
        }
        break;

      case "Newchannel":
        // Confirma o linkedid (se mudar, ressincroniza o índice e persiste no banco)
        if (event.linkedid && event.linkedid !== attempt.linkedid) {
          this.byLinkedId.delete(attempt.linkedid);
          attempt.linkedid = event.linkedid;
          this.byLinkedId.set(attempt.linkedid, attemptId);
          this._persistAsteriskIds(attempt);
        }
        break;

      case "Newstate":
        // URA não tem perna de agente → o canal RAIZ ir a "Up" É o atendimento.
        // Para fila/Automático o "Up" do raiz NÃO é atendimento (quem atende é o agente
        // via AgentConnect/BridgeEnter) — por isso o guard por kind === "URA".
        if (attempt.kind === "URA" && !attempt.answered_at) {
          const stateDesc = event.channelstatedesc || event.ChannelStateDesc;
          const isUp = stateDesc === "Up" || String(event.channelstate || event.ChannelState) === "6";
          const isRoot = !event.uniqueid || !event.linkedid || event.uniqueid === event.linkedid;
          if (isUp && isRoot) {
            attempt.answered_at = Date.now();
            attempt.state = "ANSWERED";
            this.log.debug(`[tracker] ${attempt.attemptId} URA ANSWERED (Newstate Up)`);
            this._persistTransition(attempt);
          }
        }
        break;

      case "DialBegin":
        // Iniciou Dial. Em FILA (Preditivo, directExtension=false) o destchannel é o ramal de DESTINO
        // (o agente) → extrai. Em callExtension (AUTOMÁTICO, directExtension=true) o agente é a ORIGEM e o
        // destchannel é o TRONCO (SIP/TARIFADOR) discando o lead → NÃO extrair (o agentExtension já veio
        // conhecido do register). Guard por directExtension (a flag da topologia), não pela presença do
        // agentExtension — mais preciso e cobre o caso de agentExtension vazio.
        if (event.destchannel && !attempt.directExtension) {
          const m = event.destchannel.match(/\/([0-9A-Za-z_-]+?)(?:-|@|$)/);
          if (m) attempt.agentExtension = m[1];
        }
        if (attempt.state === "ORIGINATED" || attempt.state === "REGISTERED") {
          attempt.ringing_at = Date.now(); // marco p/ ring_seconds (tocou até atender)
          attempt.state = "RINGING";
          this._persistTransition(attempt);
        }
        // Etapa 1 — notificação de toque. Automático: ramal-alvo direto (directExtension).
        // Preditivo: SÓ o Dial da FILA p/ o membro (destchannel @from-queue) — o Dial p/ o
        // tronco (SIP/TARIFADOR) é ignorado para não notificar "TARIFADOR". NÃO persiste nada.
        {
          let ringExt = null;
          if (attempt.directExtension) {
            ringExt = attempt.agentExtension || null;
          } else if (event.destchannel && /@from-queue/i.test(event.destchannel)) {
            ringExt = attempt.agentExtension || null;
          }
          if (ringExt) this._emitRinging(attempt, ringExt);
        }
        break;

      case "BridgeEnter":
        // Em FILA o BridgeEnter pode ser o holding bridge (MOH) ANTES do agente — lá o ANSWERED
        // real vem do AgentConnect. Só tratamos BridgeEnter como atendimento em discagem direta ao
        // ramal (Automático/callExtension), onde o bridge agente↔lead É o atendimento.
        if (!attempt.directExtension) break;
        /* falls through — discagem direta: BridgeEnter == atendimento */
      case "AgentConnect":
        if (attempt.kind === "URA") {
          // URA roteada p/ fila e um agente atendeu. answered_at já veio do Newstate=Up (cliente);
          // aqui tratamos o ATENDIMENTO DO AGENTE com o mesmo fluxo do preditivo (card→modal + trava).
          this._handleUraAgentConnect(attempt);
          break;
        }
        if (!attempt.answered_at) {
          attempt.answered_at = Date.now();
          attempt.state = "ANSWERED";
          if (attempt.agentExtension) {
            this.activeAgents.set(attempt.agentExtension, attempt.attemptId);
          }
          this.log.debug(`[tracker] ${attempt.attemptId} ANSWERED agent=${attempt.agentExtension}`);
          this._persistTransition(attempt);
          // Card de toque: ao atender, cancela os ramais perdedores (todos menos o atendente).
          // O card do atendente NÃO é cancelado — vira a modal via phase=answered no front.
          this._resolveRingingOnTransition(attempt);
          // Sinaliza o atendimento → DialerService trava o agente (AMI) + publica dialer-call (Redis).
          // Só dispara se há dbAttemptId (chamada real persistida; em DRY_RUN não trava).
          if (this.onAnswered && attempt.dbAttemptId) {
            Promise.resolve(
              this.onAnswered({
                attemptId: attempt.dbAttemptId,
                leadId: attempt.leadId,
                campaignId: attempt.campaignId,
                agentExtension: attempt.agentExtension,
                number: attempt.number,
                linkedid: attempt.linkedid,
              })
            ).catch((err) => this.log.warn(`[tracker] onAnswered hook falhou (attempt db#${attempt.dbAttemptId}): ${err.message}`));
          }
        }
        break;

      case "DialEnd":
        if (event.dialstatus && event.dialstatus !== "ANSWER" && attempt.state !== "ANSWERED") {
          // Resultado não atendido (BUSY, NOANSWER, CONGESTION, CANCEL)
          attempt.state = String(event.dialstatus).toUpperCase();
          this._persistTransition(attempt);
        }
        break;

      case "Hangup":
        // Só consideramos hangup do CANAL RAIZ (uniqueid === linkedid).
        // Outros Hangups (canais intermediários) não fecham a tentativa.
        if (event.uniqueid && event.linkedid && event.uniqueid === event.linkedid) {
          if (!attempt.hangup_at) {
            attempt.hangup_at = Date.now();
            // hangup_cause: o Asterisk manda em event.cause (numérico) e/ou cause-txt.
            attempt.hangupCause = event.cause != null ? String(event.cause) : (event["cause-txt"] || null);
            if (attempt.answered_at) {
              attempt.talk_time_sec = Math.round((attempt.hangup_at - attempt.answered_at) / 1000);
              attempt.state = "HUNG_UP";
              this.log.info(`[tracker] ${attempt.attemptId} HUNG_UP talk=${attempt.talk_time_sec}s agent=${attempt.agentExtension}`);
              // Persiste FINISHED + fila COMPLETED (atendeu e desligou).
              this._persistTransition(attempt);
              // Sinaliza fim de chamada ANSWERED → DialerService inicia o wrap-up cooldown
              // do ramal (piso de indisponibilidade ao dialer). Só ANSWERED chega aqui.
              if (this.onCallEnded && attempt.agentExtension) {
                Promise.resolve(this.onCallEnded({ extension: attempt.agentExtension, campaignId: attempt.campaignId }))
                  .catch((err) => this.log.warn(`[tracker] onCallEnded hook falhou: ${err.message}`));
              }
            } else {
              // Hangup antes de atendimento — fechado direto sem WRAP_UP.
              // Prioridade do motivo final:
              //   - já marcado ABANDONED (QueueCallerAbandon chegou antes) → preserva
              //   - entrou na fila e não foi atendido → ABANDONED (cobre corrida: Hangup antes do Abandon)
              //   - estava tocando (RINGING) sem fila → NO_ANSWER
              //   - senão → mantém o estado atual (BUSY/CANCEL/...) ou FAILED
              if (attempt.state !== "ABANDONED") {
                if (attempt.enteredQueue) {
                  attempt.state = "ABANDONED";
                  attempt.abandonedInQueue = attempt.queueName || null;
                } else if (attempt.state === "RINGING") {
                  attempt.state = "NO_ANSWER";
                } else if (attempt.kind === "URA" && (attempt.state === "ORIGINATED" || attempt.state === "REGISTERED")) {
                  // URA não passa por RINGING (DialBegin sem linkedid neste Asterisk) — sem Up,
                  // o desligamento é "não atendeu". Sem isso ficaria em ORIGINATED (sem case no
                  // _stateToPatch) e a lead travaria "discando" para sempre.
                  attempt.state = "NO_ANSWER";
                } else {
                  attempt.state = attempt.state || "FAILED";
                }
              }
              this._persistTransition(attempt);
              // Card de toque: canal RAIZ desligou sem atendimento — fecha cards de todos os ramais
              // que tocaram. Deve rodar ANTES de _close (que muta state→CLOSED, quebrando o check de
              // RING_TERMINAL_STATES). Toque intermediário (DialEnd do membro) NÃO passa aqui.
              this._resolveRingingOnTransition(attempt);
              // URA não tem perna de agente → não há WRAP_UP/CLOSED; o estado terminal
              // (NO_ANSWER/BUSY/...) é o desfecho final e é purgado por idade
              // (PURGEABLE_TERMINAL_STATES), igual ao HUNG_UP atendido de URA. Para
              // fila/Automático mantemos o _close → CLOSED de sempre.
              if (attempt.kind !== "URA") {
                this._close(attempt, "hangup-without-answer");
              }
            }
          }
        }
        break;
    }
  }

  /**
   * Sinal vindo do AgentStateService: agente entrou em PAUSA.
   * Se ele tinha uma chamada nossa em HUNG_UP, vira WRAP_UP.
   */
  notifyAgentPaused(extension) {
    const attemptId = this.activeAgents.get(extension);
    if (!attemptId) return;
    const attempt = this.attempts.get(attemptId);
    if (!attempt || attempt.state !== "HUNG_UP") return;

    attempt.wrap_up_started_at = Date.now();
    attempt.state = "WRAP_UP";
    this.log.debug(`[tracker] ${attempt.attemptId} WRAP_UP agent=${extension}`);
  }

  /**
   * Sinal vindo do AgentStateService: agente saiu de pausa.
   * Se ele estava em WRAP_UP de uma chamada nossa, fecha o attempt.
   */
  notifyAgentUnpaused(extension) {
    const attemptId = this.activeAgents.get(extension);
    if (!attemptId) return;
    const attempt = this.attempts.get(attemptId);
    if (!attempt) return;
    if (attempt.state === "WRAP_UP") {
      attempt.wrap_up_ended_at = Date.now();
      attempt.wrap_up_sec = Math.round((attempt.wrap_up_ended_at - attempt.wrap_up_started_at) / 1000);
      this.log.info(`[tracker] ${attempt.attemptId} CLOSED talk=${attempt.talk_time_sec}s wrap=${attempt.wrap_up_sec}s agent=${extension}`);
      this._close(attempt, "wrap-up-finished");
    }
  }

  /**
   * Quantas tentativas da campanha estão EM CURSO (tocando/falando).
   * Usado pelo pacing da URA (cap de chamadas simultâneas = max_parallel_calls).
   *
   * "Ativa" = estado EM VOO (ORIGINATED/REGISTERED/RINGING/ANSWERED) — NÃO basta
   * `!= CLOSED`: chamadas terminadas (HUNG_UP/NO_ANSWER/BUSY/ABANDONED/WRAP_UP/...) já
   * acabaram e não devem ocupar slot. Crucial para a URA: uma chamada atendida vai
   * ANSWERED→HUNG_UP e, sem agente, nunca chega a CLOSED nem é purgada — se contássemos
   * `!= CLOSED`, o cap de simultâneas travaria para sempre. Contar só os EM VOO é robusto
   * independente de a URA fechar no tracker.
   */
  countActive(campaignId) {
    let n = 0;
    for (const a of this.attempts.values()) {
      if (a.campaignId === campaignId && IN_FLIGHT_STATES.has(a.state)) n++;
    }
    return n;
  }

  /**
   * Retorna snapshot raso dos attempts ativos (agregado, para debug/log).
   */
  snapshot() {
    const byState = {};
    for (const a of this.attempts.values()) {
      byState[a.state] = (byState[a.state] || 0) + 1;
    }
    return { total: this.attempts.size, byState };
  }

  /**
   * Snapshot DETALHADO para o monitor: separa attempts em "ativos" e "recém-fechados".
   * - active: tudo que NÃO está em CLOSED
   * - recentClosed: attempts CLOSED, ordenados por closed_at DESC, limitados a `closedLimit`
   */
  detailedSnapshot({ closedLimit = 10 } = {}) {
    const active = [];
    const closed = [];
    const now = Date.now();

    for (const a of this.attempts.values()) {
      const base = {
        attemptId: a.attemptId,
        campaignId: a.campaignId,
        leadId: a.leadId,
        // phoneId: usado pelo onAttemptFailed (Etapa 6.5) p/ promover o próximo phone.
        // Exposto no snapshot para que o monitor mostre QUAL phone do lead está sendo discado.
        phoneId: a.phoneId,
        number: a.number,
        linkedid: a.linkedid,
        agent: a.agentExtension,
        state: a.state,
        talkSec: a.talk_time_sec,
        wrapSec: a.wrap_up_sec,
        // "idade": tempo desde Originate (em segundos)
        ageSec: Math.round((now - a.originated_at) / 1000),
      };
      if (a.state === "CLOSED") {
        closed.push({ ...base, closedAt: a.closed_at || null });
      } else {
        active.push(base);
      }
    }

    // Ativos: ordenados por originated_at DESC (mais recente primeiro)
    active.sort((a, b) => b.ageSec - a.ageSec); // age maior = mais antigo → não, queremos recentes primeiro
    active.reverse();

    // CLOSED: ordenados por closed_at DESC, cortados em closedLimit
    closed.sort((a, b) => (b.closedAt || 0) - (a.closedAt || 0));
    const recentClosed = closed.slice(0, closedLimit);

    return { active, recentClosed };
  }

  // ─── internos ───

  _close(attempt, reason) {
    attempt.state = "CLOSED";
    attempt.closed_at = Date.now();
    attempt.closeReason = reason;
    if (attempt.agentExtension) this.activeAgents.delete(attempt.agentExtension);
    // Continua no Map por `retentionMs` para inspeção; cleanup remove depois.
  }

  _cleanup() {
    const cutoff = Date.now() - this.retentionMs;
    let removed = 0;
    for (const [id, attempt] of this.attempts.entries()) {
      // Só purga estados TERMINAIS (settled). EM_VOO (ORIGINATED/RINGING/ANSWERED) e WRAP_UP
      // nunca são removidos por idade — uma chamada/ tabulação em andamento pode passar do retention.
      if (!PURGEABLE_TERMINAL_STATES.has(attempt.state)) continue;
      // Âncora de "quando terminou": preserva o timing antigo p/ CLOSED (closed_at) e cobre os
      // terminados-sem-fechar via hangup_at/abandoned_at. Fallback originated_at p/ não vazar nunca.
      const endedAt =
        attempt.closed_at || attempt.hangup_at || attempt.abandoned_at || attempt.originated_at || 0;
      if (endedAt < cutoff) {
        this.attempts.delete(id);
        this.byActionId.delete(attempt.actionId);
        if (attempt.linkedid) this.byLinkedId.delete(attempt.linkedid);
        removed++;
      }
    }
    if (removed > 0) this.log.debug(`[tracker] cleanup: ${removed} attempt(s) purgado(s) (restam ${this.attempts.size})`);
  }
}

module.exports = CallTracker;
