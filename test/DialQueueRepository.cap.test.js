const { test } = require("node:test");
const assert = require("node:assert/strict");
const { Op } = require("sequelize");
const DialQueueRepository = require("../src/repositories/DialQueueRepository");

// Fake model com spy em update; fake sequelize com literal.
function makeRepo() {
  const calls = [];
  const DialQueue = {
    update(values, opts) {
      calls.push({ values, where: opts.where });
      // 1º update (FAILED) "afeta" 1; 2º (PENDING) "afeta" 2.
      return Promise.resolve([calls.length === 1 ? 1 : 2]);
    },
  };
  const sequelize = { literal: (s) => ({ __literal: s }) };
  const repo = new DialQueueRepository({
    sequelize,
    models: { CampaignDialQueue: DialQueue },
    log: { info() {}, warn() {}, debug() {}, error() {} },
  });
  return { repo, calls };
}

test("cap: esgotados (attempts>=max) viram FAILED ANTES dos demais virarem PENDING", async () => {
  const { repo, calls } = makeRepo();
  const total = await repo.recoverExpiredReservations(9);

  assert.equal(calls.length, 2, "dois UPDATEs (FAILED depois PENDING)");
  assert.equal(calls[0].values.status, "FAILED");
  // O filtro do cap é um literal sob a chave Symbol Op.and (invisível a JSON.stringify);
  // lê-se a estrutura real para confirmar o predicado attempts_count >= max_attempts.
  const capLiterals = (calls[0].where[Op.and] || []).map((l) => l.__literal);
  assert.ok(
    capLiterals.includes("attempts_count >= max_attempts"),
    "1º UPDATE filtra attempts_count >= max_attempts",
  );
  assert.equal(calls[1].values.status, "PENDING");
  // ambos limpam os campos de reserva
  assert.equal(calls[0].values.reserved_by, null);
  assert.equal(calls[1].values.reservation_expires_at, null);
  assert.equal(total, 3, "retorna soma (1 FAILED + 2 PENDING)");
});
