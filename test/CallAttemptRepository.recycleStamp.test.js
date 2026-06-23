const { test } = require("node:test");
const assert = require("node:assert/strict");
const CallAttemptRepository = require("../src/repositories/CallAttemptRepository");

function makeRepo(currentRecycleId) {
  let created = null;
  const noop = { update: async () => [1] };
  const sequelize = {
    transaction: async (cb) => cb({}),               // executa o callback com uma "tx" fake
    query: async () => [{ current_recycle_id: currentRecycleId }], // SELECT do lead
    literal: (s) => ({ __literal: s }),
  };
  const repo = new CallAttemptRepository({
    sequelize,
    models: {
      CampaignCallAttempt: { create: async (vals) => { created = vals; return { id: 999 }; } },
      CampaignDialQueue: noop, CampaignLead: noop, CampaignLeadPhone: noop,
    },
    log: { info() {}, warn() {}, debug() {}, error() {} },
  });
  return { repo, getCreated: () => created };
}

test("createAttempt carimba recycle_id a partir do current_recycle_id do lead", async () => {
  const { repo, getCreated } = makeRepo(7);
  await repo.createAttempt({ campaignId: 9, leadId: 50, phoneId: 68, dialQueueId: 53, number: "34999", actionId: "a1" });
  assert.equal(getCreated().recycle_id, 7);
});

test("createAttempt grava recycle_id NULL quando o lead não está reciclado", async () => {
  const { repo, getCreated } = makeRepo(null);
  await repo.createAttempt({ campaignId: 9, leadId: 51, phoneId: 69, dialQueueId: 54, number: "34988", actionId: "a2" });
  assert.equal(getCreated().recycle_id, null);
});
