/**
 * Escuta o canal Pub/Sub `ezcall:call:completed` (publicado pelo ami-events
 * quando detecta fim de chamada — Hangup canal raiz ou QueueCallerAbandon).
 *
 * Estágio 1: apenas loga. Sem decisão.
 *
 * Estágio 2+: aqui o dialer vai reagir:
 *   - Ramal X (que era o destino da chamada terminada) → marcar como livre
 *   - Atualizar tabela `dialer_attempts` se essa chamada foi originada por ele
 *   - Talvez disparar próxima discagem dessa campanha
 */
class CompletedListener {
  constructor({ redis, channel, log }) {
    this.redis = redis;
    this.channel = channel;
    this.log = log;
  }

  async start() {
    await this.redis.subscribe(this.channel, (raw) => this._handleMessage(raw));
    this.log.info(`CompletedListener inscrito em ${this.channel}`);
  }

  _handleMessage(raw) {
    let payload = null;
    try {
      payload = JSON.parse(raw);
    } catch (err) {
      this.log.warn("CompletedListener payload inválido:", { raw, error: err.message });
      return;
    }

    this.log.info("[call:completed]", {
      linkedid: payload.linkedid,
      uniqueid: payload.uniqueid,
      event: payload.event,
      channel: payload.channel,
      reason: payload.reason,
      detected_at: payload.detected_at,
    });
  }
}

module.exports = CompletedListener;
