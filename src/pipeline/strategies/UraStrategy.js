/**
 * UraStrategy — discagem para URA/IVR (sem agente obrigatório), cap por simultâneas.
 *
 * Reusa a fila de LEADS (04b/05/06/08) e troca disponibilidade (ura/availability:
 * pacing por max_parallel − ativas + gate opcional) e originate (ura/originate: callIvr).
 * Mesmo contrato de `campaign` das outras strategies.
 */
const uraAvailability = require("../steps/ura/availability");
const refillDialQueue = require("../steps/04b-refill-dial-queue");
const pickNumbers = require("../steps/05-pick-numbers");
const markAsDialing = require("../steps/06-mark-as-dialing");
const uraOriginate = require("../steps/ura/originate");
const trackPending = require("../steps/08-track-pending");

const DEFAULT_STEPS = [
  uraAvailability,
  refillDialQueue,
  pickNumbers,
  markAsDialing,
  uraOriginate,
  trackPending,
];

class UraStrategy {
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

module.exports = UraStrategy;
