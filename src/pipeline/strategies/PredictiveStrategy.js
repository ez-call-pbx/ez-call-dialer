/**
 * PredictiveStrategy — discagem para FILA (comportamento original do pipeline).
 *
 * Encapsula a sequência de steps por-campanha (02→08) que antes vivia inline no
 * DialerPipeline. NÃO muda o comportamento: roda exatamente os mesmos steps, na
 * mesma ordem, comunicando-se via o objeto `campaign` (snapshot/availability/
 * pacing/numbers/originateResults/refill) e `tick`.
 *
 * `steps` é injetável só para teste; por padrão usa os 8 steps reais.
 */
const fetchQueueState = require("../steps/02-fetch-queue-state");
const calcAvailability = require("../steps/03-calc-availability");
const calcToDial = require("../steps/04-calc-to-dial");
const refillDialQueue = require("../steps/04b-refill-dial-queue");
const pickNumbers = require("../steps/05-pick-numbers");
const markAsDialing = require("../steps/06-mark-as-dialing");
const originate = require("../steps/07-originate");
const trackPending = require("../steps/08-track-pending");

const DEFAULT_STEPS = [
  fetchQueueState,
  calcAvailability,
  calcToDial,
  refillDialQueue,
  pickNumbers,
  markAsDialing,
  originate,
  trackPending,
];

class PredictiveStrategy {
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

module.exports = PredictiveStrategy;
