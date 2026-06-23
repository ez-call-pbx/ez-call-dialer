const { test } = require("node:test");
const assert = require("node:assert/strict");
const LeadStatusReconciler = require("../src/services/LeadStatusReconciler");

function makeReconciler(stuckRows) {
  const updates = [];
  const captured = { selectSql: null, updateSql: null };
  const sequelize = {
    query(sql, opts) {
      if (/^\s*SELECT/i.test(sql)) {
        captured.selectSql = sql;
        return Promise.resolve(stuckRows);
      }
      captured.updateSql = sql; // UPDATE
      updates.push(opts.replacements);
      return Promise.resolve([]);
    },
  };
  const r = new LeadStatusReconciler({ sequelize, log: { warn() {}, info() {}, debug() {} }, graceMs: 120000 });
  return { r, updates, captured };
}

test("_derive: precedência PENDING > COMPLETED > FAILED(INVALID) > sem item", () => {
  const { r } = makeReconciler([]);
  assert.equal(r._derive({ pend: 2, comp: 1, total: 3 }), "READY");      // tem PENDING
  assert.equal(r._derive({ pend: 0, comp: 1, total: 2 }), "COMPLETED");  // contato feito vence
  assert.equal(r._derive({ pend: 0, comp: 0, total: 2 }), "INVALID");    // tem item, todos FAILED
  assert.equal(r._derive({ pend: 0, comp: 0, total: 0 }), "READY");      // sem item de fila
});

test("reconcile: aplica o status derivado por lead e conta por status", async () => {
  const { r, updates } = makeReconciler([
    { id: 10, pend: 1, comp: 0, total: 1 }, // → READY
    { id: 11, pend: 0, comp: 1, total: 2 }, // → COMPLETED
    { id: 12, pend: 0, comp: 0, total: 3 }, // → INVALID
  ]);
  const res = await r.reconcile(9);

  assert.equal(res.reconciled, 3);
  assert.deepEqual(res.byStatus, { READY: 1, COMPLETED: 1, INVALID: 1 });
  assert.deepEqual(updates.map((u) => [u.id, u.next]), [[10, "READY"], [11, "COMPLETED"], [12, "INVALID"]]);
});

test("reconcile: sem presos → no-op", async () => {
  const { r, updates } = makeReconciler([]);
  const res = await r.reconcile(9);
  assert.equal(res.reconciled, 0);
  assert.equal(updates.length, 0);
});

test("reconcile: exclui ANSWERED do em-voo (não reconcilia chamada atendida em curso)", async () => {
  // Guarda do bug crítico: um lead IN_ATTENDANCE com item ANSWERED (chamada viva > grace) NÃO
  // pode ser visto como preso. A exclusão de "em-voo" precisa incluir ANSWERED além de
  // RESERVED/DIALING — senão o reconciliador remapearia o lead p/ INVALID e mataria a chamada.
  const { r, captured } = makeReconciler([]);
  await r.reconcile(9);
  assert.ok(
    /status IN \('RESERVED', 'DIALING', 'ANSWERED'\)/.test(captured.selectSql),
    "a subconsulta de em-voo deve excluir leads com item ANSWERED (além de RESERVED/DIALING)",
  );
});

test("Gap B: reconcile escopa SÓ DIALING — não toca leads IN_ATTENDANCE (a tabulação é dona do lead atendido)", async () => {
  const { r, captured } = makeReconciler([{ id: 10, pend: 1, comp: 0, total: 1 }]);
  await r.reconcile(9);

  // O SELECT de "presos" não pode mais alcançar leads IN_ATTENDANCE (fase de tabulação).
  assert.ok(/l\.status = 'DIALING'/.test(captured.selectSql), "stuck SELECT deve escopar l.status = 'DIALING'");
  assert.ok(!/IN_ATTENDANCE/.test(captured.selectSql), "stuck SELECT NÃO pode mencionar IN_ATTENDANCE");

  // O UPDATE só altera leads ainda em DIALING (guarda contra corrida; nunca rebaixa um IN_ATTENDANCE).
  assert.ok(/status = 'DIALING'/.test(captured.updateSql), "UPDATE deve guardar status = 'DIALING'");
  assert.ok(!/IN_ATTENDANCE/.test(captured.updateSql), "UPDATE NÃO pode mencionar IN_ATTENDANCE");
});
