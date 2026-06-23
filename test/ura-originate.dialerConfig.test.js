const test = require("node:test");
const assert = require("node:assert");
const uraOriginate = require("../src/pipeline/steps/ura/originate");

const silentLog = { debug() {}, info() {}, warn() {}, error() {} };

test("uraOriginate lê trunkPrefix/did de tick.deps.dialerConfig (não do type_config)", async () => {
  let captured = null;
  const tick = {
    deps: {
      log: silentLog,
      amiClient: { newActionId: () => "act-1" },
      dryRun: false,
      callTracker: null,
      callAttemptRepository: null,
      callOriginator: { callIvr: (args) => { captured = args; } },
      dialerConfig: { trunkPrefix: "PFX99", did: "DID77" },
    },
  };
  const campaign = {
    config: { id: 7, typeConfig: { ivr_id: 1 } }, // SEM trunk_prefix/did no type_config
    numbers: [{ leadId: 10, number: "34999990000", phoneId: 20, dialQueueId: 30 }],
  };

  await uraOriginate(tick, campaign);

  assert.ok(captured, "callIvr deve ser chamado");
  assert.strictEqual(captured.trunkPrefix, "PFX99");
  assert.strictEqual(captured.did, "DID77");
  assert.strictEqual(captured.ivrContext, "ivr-1");
});
