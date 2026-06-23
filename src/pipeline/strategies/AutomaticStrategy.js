/**
 * AutomaticStrategy — discagem direta para RAMAL (sem fila), 1:1 por agente livre.
 *
 * Reusa os steps da fila de LEADS (04b refill, 05 claim, 06 mark, 08 track-pending) e
 * troca os steps de FILA do Asterisk (02/03/04 → agent-availability) e o originate
 * (07 callQueue → originate-extension/callExtension). Mesmo contrato de `campaign`
 * que a PredictiveStrategy, então a coleta de resultados do DialerPipeline funciona igual.
 */
const agentAvailability = require("../steps/automatic/agent-availability");
const refillDialQueue = require("../steps/04b-refill-dial-queue");
const pickNumbers = require("../steps/05-pick-numbers");
const markAsDialing = require("../steps/06-mark-as-dialing");
const originateExtension = require("../steps/automatic/originate-extension");
const trackPending = require("../steps/08-track-pending");

const DEFAULT_STEPS = [
  agentAvailability,
  refillDialQueue,
  pickNumbers,
  markAsDialing,
  originateExtension,
  trackPending,
];

class AutomaticStrategy {
  constructor({ steps = DEFAULT_STEPS } = {}) {
    this.steps = steps;
  }

  async run(tick, campaign) {
    for (const step of this.steps) {
      await step(tick, campaign);
    }
    return campaign;
  }
}

module.exports = AutomaticStrategy;
