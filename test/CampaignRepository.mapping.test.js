const { test } = require("node:test");
const assert = require("node:assert/strict");
const CampaignRepository = require("../src/repositories/CampaignRepository");

// Model falso: findAll devolve 1 campanha com settings, no shape do Sequelize.
function makeRepo(settingsOverrides = {}) {
  const fakeCampaign = {
    id: 7,
    name: "Camp X",
    queue_name: "100",
    settings: {
      aggressiveness_level: "1.50",
      max_attempts_per_phone: 3,
      call_timeout_seconds: 30,
      min_available_agents: 1,
      max_parallel_calls: null,
      pause_all_queues: 1,
      dialer_type: "PREDICTIVE",
      type_config: null,
      ...settingsOverrides,
    },
  };
  const models = {
    Campaign: { findAll: async () => [fakeCampaign] },
    CampaignSettings: {},
  };
  const log = { debug() {}, info() {}, warn() {} };
  return new CampaignRepository({ models, log });
}

test("findActive expõe dialerType e typeConfig no objeto mapeado", async () => {
  const repo = makeRepo();
  const [c] = await repo.findActive();
  assert.equal(c.dialerType, "PREDICTIVE");
  assert.equal(c.typeConfig, null);
});

test("typeConfig vem parseado quando presente; dialerType reflete o tipo", async () => {
  const repo = makeRepo({
    dialer_type: "URA",
    type_config: { ivr_id: 1, trunk_prefix: "55360120" },
  });
  const [c] = await repo.findActive();
  assert.equal(c.dialerType, "URA");
  assert.deepEqual(c.typeConfig, { ivr_id: 1, trunk_prefix: "55360120" });
});
