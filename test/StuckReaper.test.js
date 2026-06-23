const { test } = require("node:test");
const assert = require("node:assert/strict");
const StuckReaper = require("../src/services/StuckReaper");

const nolog = { info() {}, warn() {}, debug() {}, error() {} };

test("runOnce: chama os 3 passos na ordem (reclaim → backstop → reconcile)", async () => {
  const order = [];
  const reaper = new StuckReaper({
    dialQueueRepository: {
      recoverExpiredReservations: async (id) => { order.push(`reclaim:${id}`); },
      reapStaleInFlight: async (ms) => { order.push(`backstop:${ms}`); },
    },
    leadStatusReconciler: { reconcileAll: async () => { order.push("reconcile"); } },
    log: nolog,
    intervalMs: 300000,
    maxCallAgeMs: 3600000,
  });
  await reaper.runOnce();
  assert.deepEqual(order, ["reclaim:null", "backstop:3600000", "reconcile"]);
});

test("runOnce: um passo que lança NÃO impede os demais", async () => {
  const order = [];
  const reaper = new StuckReaper({
    dialQueueRepository: {
      recoverExpiredReservations: async () => { throw new Error("boom"); },
      reapStaleInFlight: async () => { order.push("backstop"); },
    },
    leadStatusReconciler: { reconcileAll: async () => { order.push("reconcile"); } },
    log: nolog,
  });
  await reaper.runOnce(); // não rejeita
  assert.deepEqual(order, ["backstop", "reconcile"]);
});

test("start: intervalMs=0 → não agenda timer", () => {
  const reaper = new StuckReaper({ dialQueueRepository: {}, leadStatusReconciler: {}, log: nolog, intervalMs: 0 });
  reaper.start();
  assert.equal(reaper._timer, null);
  reaper.stop(); // idempotente
});

test("start agenda timer e stop limpa (intervalMs > 0)", () => {
  const reaper = new StuckReaper({ dialQueueRepository: {}, leadStatusReconciler: {}, log: nolog, intervalMs: 300000 });
  reaper.start();
  assert.notEqual(reaper._timer, null, "start cria o timer");
  reaper.stop();
  assert.equal(reaper._timer, null, "stop limpa o timer");
});
