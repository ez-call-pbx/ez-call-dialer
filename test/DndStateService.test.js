// test/DndStateService.test.js
const { test } = require("node:test");
const assert = require("node:assert");
const DndStateService = require("../src/services/DndStateService");

const noopLog = { info() {}, warn() {}, debug() {}, error() {} };

// relógio controlável
function clock(start = 1000) {
  const c = { t: start };
  c.now = () => c.t;
  return c;
}

test("isBlocking: sem leitura → bloqueia (fail-closed)", () => {
  const svc = new DndStateService({ amiClient: {}, log: noopLog, now: () => 1000 });
  assert.strictEqual(svc.isBlocking("6666"), true);
});

test("getDndState (observabilidade): true em DND, false sem DND, null sem leitura/velha", async () => {
  const c = clock();
  const svc = new DndStateService({ amiClient: { getDnd: async () => "MANUAL" }, log: noopLog, freshTtlMs: 10000, now: c.now });
  assert.strictEqual(svc.getDndState("6666"), null); // sem leitura → desconhecido
  await svc.refresh(["6666"]);
  assert.strictEqual(svc.getDndState("6666"), true); // fresca, em DND
  svc.amiClient.getDnd = async () => null;            // sem DND
  await svc.refresh(["6666"]);
  assert.strictEqual(svc.getDndState("6666"), false); // fresca, sem DND
  c.t += 10001;                                       // envelhece além do TTL
  assert.strictEqual(svc.getDndState("6666"), null);  // velha → desconhecido (≠ isBlocking, que bloquearia)
});

test("refresh + isBlocking: leitura fresca sem DND → libera", async () => {
  const c = clock();
  const ami = { getDnd: async () => null }; // sem DND
  const svc = new DndStateService({ amiClient: ami, log: noopLog, freshTtlMs: 15000, now: c.now });
  await svc.refresh(["6666"]);
  assert.strictEqual(svc.isBlocking("6666"), false);
});

test("refresh + isBlocking: leitura fresca COM DND → bloqueia", async () => {
  const c = clock();
  const ami = { getDnd: async () => "MANUAL" }; // em DND
  const svc = new DndStateService({ amiClient: ami, log: noopLog, freshTtlMs: 15000, now: c.now });
  await svc.refresh(["6666"]);
  assert.strictEqual(svc.isBlocking("6666"), true);
});

test("isBlocking: leitura sem-DND VELHA (> freshTtl) → bloqueia (fail-closed)", async () => {
  const c = clock();
  const ami = { getDnd: async () => null };
  const svc = new DndStateService({ amiClient: ami, log: noopLog, freshTtlMs: 10000, now: c.now });
  await svc.refresh(["6666"]);
  assert.strictEqual(svc.isBlocking("6666"), false); // fresca
  c.t += 10001; // envelhece além do TTL
  assert.strictEqual(svc.isBlocking("6666"), true);
});

test("refresh: falha do getDnd mantém last-known (não rebaixa ramal livre)", async () => {
  const c = clock();
  let mode = "ok";
  const ami = { getDnd: async () => { if (mode === "fail") throw new Error("AMI down"); return null; } };
  const svc = new DndStateService({ amiClient: ami, log: noopLog, freshTtlMs: 15000, now: c.now });
  await svc.refresh(["6666"]);          // grava {dnd:false, readAt:1000}
  assert.strictEqual(svc.isBlocking("6666"), false);
  mode = "fail";
  c.t += 1000;                          // ainda dentro do TTL
  await svc.refresh(["6666"]);          // falha → mantém last-known (readAt continua 1000)
  assert.strictEqual(svc.isBlocking("6666"), false); // last-known fresco ainda libera
  // prova que readAt NÃO foi atualizado na falha: ao passar do TTL relativo ao readAt ORIGINAL (1000), bloqueia.
  c.t = 1000 + 15001;
  assert.strictEqual(svc.isBlocking("6666"), true);
});
