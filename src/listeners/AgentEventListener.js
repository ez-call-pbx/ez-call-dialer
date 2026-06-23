/**
 * AgentEventListener
 *
 * Subscreve o canal Redis Pub/Sub `agent-event` (publicado pelo `ez-call-api` toda vez
 * que um operador faz login/logout/pause/unpause via painel) e delega ao AgentStateService.
 *
 * IMPORTANTE: este listener começa a receber mensagens IMEDIATAMENTE ao chamar `start()`,
 * mas o AgentStateService pode ainda estar hidratando do Redis. O próprio AgentStateService
 * faz o buffer das mensagens recebidas antes de `isReady === true` (vide `handleAgentEvent`).
 *
 * Formato do payload em `agent-event` (visto na investigação):
 *   {
 *     "subject": "agent-login" | "agent-logout" | "agent-pause" | "agent-unpause" | ...,
 *     "content": { extension, agent_id, project_id, pause_id, ... }
 *   }
 *
 * Alguns subjects (raros) podem trazer `content` como string (só a extension) — o
 * AgentStateService trata os dois formatos.
 */
class AgentEventListener {
  constructor({ redis, agentStateService, channel, log }) {
    this.redis = redis;
    this.agentStateService = agentStateService;
    this.channel = channel || "agent-event";
    this.log = log;
  }

  async start() {
    await this.redis.subscribe(this.channel, (raw) => this._handleMessage(raw));
    this.log.info(`AgentEventListener inscrito em ${this.channel}`);
  }

  _handleMessage(raw) {
    let payload;
    try {
      payload = JSON.parse(raw);
    } catch (err) {
      this.log.warn(`payload inválido em ${this.channel}:`, err.message);
      return;
    }

    const { subject, content } = payload || {};
    if (!subject) {
      this.log.debug("agent-event sem subject, ignorado");
      return;
    }

    this.log.debug(`[agent-event] ${subject}`, {
      ext: typeof content === "string" ? content : content?.extension,
      pauseId: typeof content === "object" ? content?.pause_id : undefined,
    });

    this.agentStateService.handleAgentEvent(subject, content);
  }
}

module.exports = AgentEventListener;
