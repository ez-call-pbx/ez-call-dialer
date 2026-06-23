const { test } = require("node:test");
const assert = require("node:assert/strict");
const LeadStatusReconciler = require("../src/services/LeadStatusReconciler");

test("reconcileAll: itera as campanhas com presos e acumula contadores", async () => {
  const sequelize = {
    query: async (sql) => (/SELECT\s+DISTINCT/i.test(sql) ? [{ campaignId: 9 }, { campaignId: 12 }] : []),
  };
  const r = new LeadStatusReconciler({ sequelize, log: { warn() {}, info() {}, debug() {} }, graceMs: 120000 });

  // Stub do reconcile por-campanha (já testado isoladamente) p/ focar no loop/acúmulo.
  const calls = [];
  r.reconcile = async (cid) => {
    calls.push(cid);
    return cid === 9
      ? { reconciled: 2, byStatus: { READY: 2 } }
      : { reconciled: 1, byStatus: { INVALID: 1 } };
  };

  const res = await r.reconcileAll();
  assert.deepEqual(calls, [9, 12]);
  assert.equal(res.reconciled, 3);
  assert.equal(res.campaigns, 2);
  assert.deepEqual(res.byStatus, { READY: 2, INVALID: 1 });
});

test("reconcileAll: sem campanhas com presos → no-op", async () => {
  const sequelize = { query: async () => [] };
  const r = new LeadStatusReconciler({ sequelize, log: { warn() {}, info() {}, debug() {} }, graceMs: 120000 });
  const res = await r.reconcileAll();
  assert.deepEqual(res, { reconciled: 0, byStatus: {}, campaigns: 0 });
});

test("Gap B: reconcileAll escopa SÓ DIALING (não varre leads IN_ATTENDANCE)", async () => {
  let distinctSql = null;
  const sequelize = {
    query: async (sql) => {
      if (/SELECT\s+DISTINCT/i.test(sql)) distinctSql = sql;
      return [];
    },
  };
  const r = new LeadStatusReconciler({ sequelize, log: { warn() {}, info() {}, debug() {} }, graceMs: 120000 });
  await r.reconcileAll();

  assert.ok(/status = 'DIALING'/.test(distinctSql), "DISTINCT deve escopar status = 'DIALING'");
  assert.ok(!/IN_ATTENDANCE/.test(distinctSql), "DISTINCT NÃO pode mencionar IN_ATTENDANCE");
});
