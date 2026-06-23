/**
 * QueueService
 *
 * Encapsula a leitura de estado de uma fila do Asterisk via AMI.
 *
 * Responsabilidades:
 *   - chamar `AmiClient.queueStatus(queueName)`
 *   - normalizar a resposta crua do AMI em um snapshot estruturado fácil de consumir
 *   - expor o cálculo de TMA (Tempo Médio de Atendimento) — MOCK no MVP, real depois
 *
 * IMPORTANTE: este serviço é STATELESS. Não mantém cache, não muta nada externo.
 * Cada chamada vai ao AMI e devolve um snapshot fresco. Quando o volume de chamadas
 * justificar, dá pra colocar cache (curto, ex.: 500ms) sem mudar a interface.
 *
 * Glossário de campos do `QueueMember.status` (Asterisk):
 *   0 = Unknown          (não foi possível determinar — ramal pode estar offline)
 *   1 = Not in use       (livre, pronto para receber chamada da fila)
 *   2 = In use           (em chamada — atendendo um cliente)
 *   3 = Busy             (sinalizando ocupado)
 *   4 = Invalid          (configuração inválida)
 *   5 = Unavailable      (peer offline / sem registro)
 *   6 = Ringing          (tocando — recebeu Dial mas ainda não atendeu)
 *   7 = Ring + In use    (em chamada com outra ligação tocando)
 *   8 = On hold          (em chamada, mas em hold)
 *
 * Para "está atendendo de fato": status ∈ {2, 7}.
 * Para "disponível para receber": status === 1 E paused === 0.
 */
class QueueService {
  constructor({ ami, log, queueStatusTimeoutMs }) {
    this.ami = ami;
    this.log = log;
    this.queueStatusTimeoutMs = queueStatusTimeoutMs;
  }

  /**
   * Retorna um snapshot estruturado da fila.
   *
   * @param {string} queueName
   * @returns {Promise<{
   *   queueName: string,
   *   params: object|null,         // QueueParams cru (Calls, Holdtime, Completed, Abandoned, Max, ServiceLevel)
   *   members: Array<object>,      // QueueMember normalizados (status numérico + paused boolean)
   *   entries: Array<object>,      // QueueEntry crus (callers aguardando, com position e wait)
   *   counts: {                    // contadores derivados, prontos para uso pela pipeline
   *     totalMembers: number,
   *     loggedMembers: number,     // não unavailable nem invalid
   *     pausedMembers: number,
   *     busyMembers: number,       // status ∈ {2,7} — efetivamente em chamada
   *     availableMembers: number,  // status === 1 E paused === 0
   *     waiting: number,           // chamadas aguardando atendimento (= entries.length)
   *   },
   *   takenAt: string,             // ISO timestamp do momento da leitura
   * }>}
   */
  async getSnapshot(queueName) {
    const startedAt = Date.now();
    const raw = await this.ami.queueStatus(queueName, this.queueStatusTimeoutMs);

    // O QueueStatus pode devolver várias filas se não filtrar. Garantimos que pegamos só a alvo.
    const params = (raw.params || []).find((p) => p.queue === queueName) || null;
    const members = (raw.members || [])
      .filter((m) => m.queue === queueName)
      .map((m) => this._normalizeMember(m));
    const entries = (raw.entries || []).filter((e) => e.queue === queueName);

    const counts = this._computeCounts(members, entries);

    const snapshot = {
      queueName,
      params,
      members,
      entries,
      counts,
      takenAt: new Date().toISOString(),
    };

    this.log.debug(`[QueueService] snapshot ${queueName} em ${Date.now() - startedAt}ms`, counts);
    return snapshot;
  }

  /**
   * Normaliza um `QueueMember` cru do AMI:
   *  - `paused` vira boolean
   *  - `status` vira number
   *  - mantém os outros campos crus para inspeção futura
   */
  _normalizeMember(m) {
    return {
      ...m,
      status: parseInt(m.status, 10),
      paused: String(m.paused) === "1",
    };
  }

  /**
   * Aplica as regras de negócio para derivar contadores a partir dos arrays normalizados.
   * Centralizar aqui evita espalhar mágica de `status === 1 && paused === false` por toda a pipeline.
   */
  _computeCounts(members, entries) {
    let logged = 0;
    let paused = 0;
    let busy = 0;
    let available = 0;

    for (const m of members) {
      // Unavailable(5) e Invalid(4) NÃO contam como logados (ramal não reachable)
      if (m.status === 5 || m.status === 4) continue;
      logged++;

      if (m.paused) {
        paused++;
        continue;
      }
      // Status efetivos de "em chamada" — ver glossário no topo do arquivo
      if (m.status === 2 || m.status === 7) {
        busy++;
        continue;
      }
      if (m.status === 1) {
        available++;
      }
    }

    return {
      totalMembers: members.length,
      loggedMembers: logged,
      pausedMembers: paused,
      busyMembers: busy,
      availableMembers: available,
      waiting: entries.length,
    };
  }

  /**
   * Tempo Médio de Atendimento da fila, em segundos.
   *
   * MVP: retorna 30s fixo. A interface fica pronta para que o PacingService consuma
   * sem mudar quando virar real (estágio futuro alimentará via eventos AgentComplete,
   * tabela dialer_attempts, ou QueueParams.TalkTime/Calls).
   */
  // eslint-disable-next-line no-unused-vars
  async getAverageTalkTime(queueName) {
    return 30;
  }
}

module.exports = QueueService;
