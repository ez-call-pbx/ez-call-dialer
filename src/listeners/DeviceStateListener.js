/**
 * DeviceStateListener
 *
 * Subscreve o canal Redis Pub/Sub `device-state-change` (publicado pelo ez-call-api
 * a cada DeviceStateChange do AMI, para agente logado) e delega ao DeviceStateService.
 *
 * Payload (cru, sem wrapper subject/content): {"extension":"1001","state":"INUSE"}
 *
 * Espelha o AgentEventListener.
 */
class DeviceStateListener {
  constructor({ redis, deviceStateService, channel, log }) {
    this.redis = redis;
    this.deviceStateService = deviceStateService;
    this.channel = channel || "device-state-change";
    this.log = log;
  }

  async start() {
    await this.redis.subscribe(this.channel, (raw) => this._handleMessage(raw));
    this.log.info(`DeviceStateListener inscrito em ${this.channel}`);
  }

  _handleMessage(raw) {
    let payload;
    try {
      payload = JSON.parse(raw);
    } catch (err) {
      this.log.warn(`payload inválido em ${this.channel}: ${err.message}`);
      return;
    }
    if (!payload || !payload.extension) {
      this.log.debug("device-state-change sem extension, ignorado");
      return;
    }
    this.deviceStateService.handleDeviceStateChange(payload);
  }
}

module.exports = DeviceStateListener;
