const { test } = require("node:test");
const assert = require("node:assert/strict");
const { Op } = require("sequelize");
const DialQueueRepository = require("../src/repositories/DialQueueRepository");

function makeRepo() {
  const modelUpdates = [];
  const rawQueries = [];
  const DialQueue = {
    update(values, opts) {
      modelUpdates.push({ values, where: opts.where });
      // 1ª chamada (ANSWERED→COMPLETED) afeta 3; 2ª (DIALING→FAILED) afeta 2.
      return Promise.resolve([modelUpdates.length === 1 ? 3 : 2]);
    },
  };
  const sequelize = {
    literal: (s) => ({ __literal: s }),
    query(sql) { rawQueries.push(sql); return Promise.resolve([{}]); },
  };
  const repo = new DialQueueRepository({
    sequelize,
    models: { CampaignDialQueue: DialQueue },
    log: { info() {}, warn() {}, debug() {}, error() {} },
  });
  return { repo, modelUpdates, rawQueries };
}

test("reapStaleInFlight: ANSWERED velho → COMPLETED; DIALING velho → FAILED; conta os dois", async () => {
  const { repo, modelUpdates, rawQueries } = makeRepo();
  const res = await repo.reapStaleInFlight(3600000); // 1h

  // 2 updates de model (dial_queue): ANSWERED→COMPLETED depois DIALING→FAILED
  assert.equal(modelUpdates.length, 2);
  assert.equal(modelUpdates[0].values.status, "COMPLETED");
  assert.equal(modelUpdates[0].where.status, "ANSWERED");
  assert.ok(modelUpdates[0].where.updated_at[Op.lt], "filtra por updated_at < cutoff (não toca chamada viva)");
  assert.equal(modelUpdates[1].values.status, "FAILED");
  assert.equal(modelUpdates[1].where.status, "DIALING");
  assert.equal(modelUpdates[1].values.reserved_by, null); // limpa reserva

  // 2 raw queries fecham o attempt vinculado com o marcador
  assert.ok(rawQueries.some((q) => /REAPED_STUCK_ANSWERED/.test(q)), "marca attempt ANSWERED reaped");
  assert.ok(rawQueries.some((q) => /REAPED_STUCK_DIALING/.test(q)), "marca attempt DIALING reaped");

  assert.deepEqual(res, { reapedAnswered: 3, reapedDialing: 2 });
});
