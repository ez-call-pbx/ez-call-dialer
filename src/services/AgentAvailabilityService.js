/**
 * AgentAvailabilityService
 *
 * Decide "quantos agentes estão prontos para receber uma nova chamada AGORA"
 * em uma fila específica.
 *
 * Estratégia (em ordem de preferência):
 *
 *   1. **Stream-based** (preferido): cruza `QueueRosterService.getExtensions(queue)` com
 *      `AgentStateService.countAvailable(extensions)`. Estado vem de eventos AMI + pub/sub
 *      `agent-event` — reatividade na ordem de ms.
 *
 *   2. **Snapshot-based** (fallback): usa `snapshot.counts.availableMembers` direto do
 *      QueueStatus quando o roster ainda não conhece essa fila. Acontece nos primeiros
 *      segundos após o start, antes da calibração inicial do QueueRosterService.
 *
 * O método retorna também uma string `reasoning` que explica QUAL caminho foi usado,
 * para facilitar diagnóstico nos logs do tick.
 *
 * Evoluções futuras (interface já preparada):
 *   - excluir agentes com `dnd` (não há sinal hoje)
 *   - wrap-up extra além da pausa (se decidirmos somar tempo de tabulação além da pausa)
 *   - filtro por skill/proficiência
 */
class AgentAvailabilityService {
  constructor({ agentStateService = null, queueRosterService = null, log }) {
    this.agentStateService = agentStateService;
    this.queueRosterService = queueRosterService;
    this.log = log;
  }

  /**
   * @param {object} queueSnapshot - retorno de QueueService.getSnapshot()
   * @param {number} [wrapupMs=0] - janela de wrap-up cooldown em ms (0 = desligado). Ramais
   *   IDLE mas ainda dentro dessa janela NÃO contam como disponíveis.
   * @returns {{ available: number, reasoning: string, source: "stream"|"snapshot" }}
   */
  computeAvailable(queueSnapshot, wrapupMs = 0) {
    const { counts, queueName } = queueSnapshot;

    // Tentativa 1: usar o roster + estado em memória (preferido)
    if (this.agentStateService && this.queueRosterService && this.agentStateService.isReady) {
      const extensions = this.queueRosterService.getExtensions(queueName);
      if (extensions.size > 0) {
        // Conta só quem a FILA rotearia (status===1 && !paused) — interseção com os 4 portões em memória.
        // Membro pausado na fila (ou !NotInUse) é excluído ANTES dos portões, evitando over-dial.
        const exts = [...this.queueRosterService.getRoutableExtensions(queueName)];
        const available = this.agentStateService.countAvailable(exts, wrapupMs);
        const queueExcluded = extensions.size - exts.length;

        // Para o log: estado de cada ramal roteável (útil em poucos ramais).
        let detail = "";
        if (exts.length <= 8) {
          const states = exts.map((e) => `${e}=${this.agentStateService.getState(e)}`);
          detail = ` [${states.join(", ")}]`;
        }
        // Quantos ramais roteáveis estão em wrap-up (IDLE mas em cooldown) — diagnóstico.
        let wrapInfo = "";
        if (wrapupMs > 0) {
          const inWrap = exts.filter((e) => this.agentStateService.isInWrapup(e, wrapupMs)).length;
          wrapInfo = ` wrapup=${inWrap}`;
        }
        const reasoning =
          `queue=${queueName} roster=${extensions.size} routable=${exts.length} ` +
          `(queue-excl=${queueExcluded}: paused/!NotInUse) state-based → available=${available}${wrapInfo}${detail}`;
        this.log.debug(`[AgentAvailability] ${reasoning}`);
        return { available, reasoning, source: "stream" };
      }
    }

    // Tentativa 2: fallback no snapshot do QueueStatus
    const available = counts.availableMembers;
    const reasoning =
      `queue=${queueName} logged=${counts.loggedMembers} ` +
      `paused=${counts.pausedMembers} busy=${counts.busyMembers} ` +
      `→ available=${available} (snapshot fallback)`;
    this.log.debug(`[AgentAvailability] ${reasoning}`);
    return { available, reasoning, source: "snapshot" };
  }
}

module.exports = AgentAvailabilityService;
