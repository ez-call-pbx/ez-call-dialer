const { test } = require("node:test");
const assert = require("node:assert/strict");
const CampaignRepository = require("../src/repositories/CampaignRepository");

function makeRepo(rows) {
  const captured = {};
  const models = {
    Campaign: {},
    CampaignSettings: {},
    CampaignAgent: {
      findAll: async (q) => { captured.query = q; return rows; },
    },
  };
  const repo = new CampaignRepository({ models, log: { debug() {}, info() {}, warn() {} } });
  return { repo, captured };
}

test("getActiveAgentExtensions devolve extensions e filtra vazios; filtra status ACTIVE no where", async () => {
  const { repo, captured } = makeRepo([
    { extension: "200" }, { extension: "201" }, { extension: null }, { extension: "" },
  ]);
  const exts = await repo.getActiveAgentExtensions(7);
  assert.deepEqual(exts, ["200", "201"]);
  assert.equal(captured.query.where.campaign_id, 7);
  assert.equal(captured.query.where.status, "ACTIVE");
});
