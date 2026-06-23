// test/QueueRosterService.routable.test.js
const { test } = require("node:test");
const assert = require("node:assert");
const QueueRosterService = require("../src/services/QueueRosterService");

const noopLog = { info() {}, warn() {}, debug() {}, error() {} };

function svc() {
  return new QueueRosterService({ queueService: {}, queues: [], calibrationMs: 0, log: noopLog });
}

// membros como o QueueService entrega: location p/ extrair ramal + status:number + paused:boolean
function member(ext, status, paused) {
  return { location: `Local/${ext}@from-queue`, status, paused, queue: "100" };
}

test("updateFromSnapshot: getExtensions devolve TODOS os ramais (back-compat, inclui pausados)", () => {
  const s = svc();
  s.updateFromSnapshot({ queueName: "100", members: [member("6666", 1, true), member("6667", 1, false)] });
  const exts = s.getExtensions("100");
  assert.ok(exts instanceof Set);
  assert.deepStrictEqual([...exts].sort(), ["6666", "6667"]);
});

test("getRoutableExtensions: só status===1 && !paused", () => {
  const s = svc();
  s.updateFromSnapshot({
    queueName: "100",
    members: [
      member("6666", 1, true),   // pausado → fora
      member("6667", 1, false),  // NotInUse + não-pausado → entra
      member("6668", 2, false),  // InUse (status 2) → fora
      member("6669", 5, false),  // Unavailable → fora
    ],
  });
  const routable = s.getRoutableExtensions("100");
  assert.ok(routable instanceof Set);
  assert.deepStrictEqual([...routable], ["6667"]);
});

test("getRoutableExtensions: fila desconhecida → Set vazio", () => {
  const s = svc();
  assert.deepStrictEqual([...s.getRoutableExtensions("999")], []);
});

test("updateFromSnapshot: re-snapshot atualiza o estado (despausou → vira roteável)", () => {
  const s = svc();
  s.updateFromSnapshot({ queueName: "100", members: [member("6666", 1, true)] });
  assert.deepStrictEqual([...s.getRoutableExtensions("100")], []);
  s.updateFromSnapshot({ queueName: "100", members: [member("6666", 1, false)] });
  assert.deepStrictEqual([...s.getRoutableExtensions("100")], ["6666"]);
});
