/**
 * Lê eventos AMI publicados pelo ez-call-ami-events no stream `stream:call:events`
 * usando consumer group (XREADGROUP). Cada mensagem deve ser ACKed após processar.
 *
 * Estágio 1: apenas loga eventos relevantes. Sem decisões.
 *
 * Estágio 2+: aqui é onde o dialer vai observar estado:
 *   - "ramal X ficou OUT_OF_SERVICE / NOT_INUSE" → reavaliar elegibilidade pra próxima discagem
 *   - "QueueCallerJoin em fila Y" → atualizar contador de chamadas aguardando
 *   - etc.
 */
class StreamListener {
  constructor({ redis, log, callTracker = null }) {
    this.redis = redis;
    this.log = log;
    // CallTracker é OPCIONAL: o serviço já existia antes do tracker e segue funcionando sem.
    // Quando presente, recebe os eventos AMI parseados via handleAmiEvent() para correlação.
    this.callTracker = callTracker;
    this.running = false;
    this._loopPromise = null;
  }

  async start() {
    await this.redis.ensureConsumerGroup();
    this.running = true;
    this._loopPromise = this._loop();
    this.log.info("StreamListener iniciado");
  }

  async _loop() {
    while (this.running) {
      try {
        const messages = await this.redis.readStreamGroup();
        for (const msg of messages) {
          await this._handleMessage(msg);
          await this.redis.ackStream(msg.id);
        }
      } catch (err) {
        // Erro de leitura: pequena pausa antes de tentar de novo (evita busy-loop em queda de Redis)
        this.log.warn("StreamListener erro ao ler:", err.message);
        await new Promise((r) => setTimeout(r, 1000));
      }
    }
    this.log.info("StreamListener encerrado");
  }

  async _handleMessage({ id, message }) {
    // Formato do payload publicado pelo ami-events:
    //   message = { linkedid, payload: JSON.stringify(event), ts }
    const linkedid = message.linkedid;
    const ts = message.ts;
    let event = null;
    try {
      event = message.payload ? JSON.parse(message.payload) : null;
    } catch (err) {
      this.log.warn("StreamListener payload inválido:", { id, error: err.message });
      return;
    }

    // Loga só eventos potencialmente úteis para o dialer (reduz ruído)
    // Estágio 1: apenas observa. Lista pode ser ampliada/restringida na evolução.
    const eventName = event?.event;
    const isInteresting =
      eventName === "Newchannel" ||
      eventName === "DialBegin" ||
      eventName === "DialEnd" ||
      eventName === "DialState" ||
      // Newstate: na URA (canal direto no tronco, sem perna de agente) o canal raiz ir a "Up"
      // é o ÚNICO sinal de atendimento. DialBegin/DialEnd neste Asterisk saem sem linkedid
      // (descartados em handleAmiEvent); Newchannel/Newstate/Hangup trazem linkedid.
      eventName === "Newstate" ||
      eventName === "Hangup" ||
      // BridgeEnter é o ÚNICO sinal de atendimento em chamada de discagem direta ao ramal
      // (callExtension/Automático): sem fila, não há AgentConnect → o ANSWERED depende dele.
      // O CallTracker ignora BridgeEnter em chamada de fila (lá quem atende é o AgentConnect).
      eventName === "BridgeEnter" ||
      eventName === "QueueCallerJoin" ||
      eventName === "QueueCallerLeave" ||
      eventName === "QueueCallerAbandon" ||
      eventName === "AgentConnect" ||
      eventName === "AgentComplete";

    if (!isInteresting) {
      this.log.debug("[stream skip]", { id, linkedid, event: eventName });
      return;
    }

    this.log.debug("[stream evt]", {
      id,
      ts,
      linkedid,
      event: eventName,
      channel: event.channel || null,
      destchannel: event.destchannel || null,
      queue: event.queue || null,
      sequence: event.sequence,
    });

    // Delega ao CallTracker — só vai reagir se o linkedid for de uma chamada do dialer.
    if (this.callTracker) {
      this.callTracker.handleAmiEvent(event);
    }
  }

  async stop() {
    this.running = false;
    if (this._loopPromise) {
      // Espera o loop sair naturalmente (BLOCK do XREADGROUP no Redis pode demorar até blockMs)
      await Promise.race([
        this._loopPromise,
        new Promise((r) => setTimeout(r, 6000)),
      ]);
    }
  }
}

module.exports = StreamListener;
