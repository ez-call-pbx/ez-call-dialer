/**
 * Registry de estratégias de discagem por `dialer_type`. 3 tipos: PREDICTIVE | AUTOMATIC | URA.
 */
const PredictiveStrategy = require("./PredictiveStrategy");
const AutomaticStrategy = require("./AutomaticStrategy");
const UraStrategy = require("./UraStrategy");

const predictive = new PredictiveStrategy();
const automatic = new AutomaticStrategy();
const ura = new UraStrategy();

function pickStrategy(dialerType, log) {
  switch (dialerType) {
    case "PREDICTIVE":
      return predictive;
    case "AUTOMATIC":
      return automatic;
    case "URA":
      return ura;
    default:
      if (dialerType && !["PREDICTIVE", "AUTOMATIC", "URA"].includes(dialerType)) {
        log?.warn?.(
          `[strategy] dialer_type '${dialerType}' não reconhecido — usando PredictiveStrategy (fallback)`
        );
      }
      return predictive;
  }
}

module.exports = { pickStrategy, PredictiveStrategy, AutomaticStrategy, UraStrategy };
