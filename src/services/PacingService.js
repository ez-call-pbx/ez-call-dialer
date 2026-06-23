/**
 * PacingService
 *
 * Coração matemático do discador. Função PURA (sem efeitos, sem dependências de I/O):
 * dado o estado da fila + pendentes + agressividade da campanha, devolve quantas
 * chamadas devemos disparar AGORA.
 *
 * Fórmula MVP (power dialer com agressividade configurável):
 *
 *     effectiveLoad = waiting + pendingDials
 *     deficit       = available - effectiveLoad
 *     toDial        = max(0, ceil(deficit * aggressiveness))
 *
 * Significado de cada termo:
 *   - `available`     : agentes prontos pra receber chamada (status 1 + paused false)
 *   - `waiting`       : chamadas já na fila aguardando atendimento (QueueEntry)
 *   - `pendingDials`  : chamadas que ESTE serviço originou mas ainda não viu chegar na fila
 *                       (PendingDialsTracker; expira após pendingTtlMs)
 *   - `aggressiveness`: 1.0 = power dialer (1:1). >1.0 = preditivo (assume agentes vão liberar).
 *
 * Por que `deficit = available - effectiveLoad`:
 *   Se temos 5 agentes livres E 2 já esperando na fila E 1 que já mandamos discar mas
 *   não atendeu ainda → na PRÁTICA só restam (5 - 3) = 2 "slots" para preencher.
 *   Disparar 5 chamadas aqui produziria fila com 3 clientes abandonados ou esperando muito.
 *
 * Quando virar preditivo de verdade:
 *   - usar TMA e expected_ringtime para inflar/deflar agressividade dinamicamente
 *   - acrescentar `predictedAbandonRate` como teto (não passar de X% abandono)
 *   - usar Erlang-C / contagem histórica
 * Hoje deixamos isso para depois — a interface da função fica preparada.
 */
class PacingService {
  constructor({ log }) {
    this.log = log;
  }

  /**
   * @param {object} input
   * @param {number} input.available
   * @param {number} input.waiting
   * @param {number} input.pendingDials
   * @param {number} input.aggressiveness
   * @param {number} [input.averageTalkTime] - segundos (passado mas ainda não usado no MVP)
   * @returns {{ toDial: number, effectiveLoad: number, deficit: number, formula: string }}
   */
  compute({ available, waiting, pendingDials, aggressiveness, averageTalkTime = null }) {
    const effectiveLoad = waiting + pendingDials;
    const deficit = available - effectiveLoad;
    const toDial = Math.max(0, Math.ceil(deficit * aggressiveness));

    // Fórmula textual para os logs (facilita ler o cálculo no tick).
    const formula =
      `available=${available} - effectiveLoad=(waiting=${waiting} + pending=${pendingDials})=${effectiveLoad} ` +
      `→ deficit=${deficit} × aggressiveness=${aggressiveness} → toDial=${toDial}` +
      (averageTalkTime !== null ? ` [TMA=${averageTalkTime}s, não usado no MVP]` : "");

    this.log.debug(`[Pacing] ${formula}`);
    return { toDial, effectiveLoad, deficit, formula };
  }
}

module.exports = PacingService;
