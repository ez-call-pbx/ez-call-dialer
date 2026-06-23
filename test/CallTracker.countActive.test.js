const { test } = require("node:test");
const assert = require("node:assert/strict");
const CallTracker = require("../src/state/CallTracker");

function makeTracker() {
  return new CallTracker({ log: { info() {}, warn() {}, debug() {}, error() {} }, retentionMs: 1000 });
}

test("countActive conta só tentativas EM VOO (ORIGINATED/RINGING/ANSWERED) da campanha", () => {
  const t = makeTracker();
  t.attempts.set("a1", { attemptId: "a1", campaignId: 7, state: "ORIGINATED" });
  t.attempts.set("a2", { attemptId: "a2", campaignId: 7, state: "ANSWERED" });
  t.attempts.set("a3", { attemptId: "a3", campaignId: 7, state: "CLOSED" });
  // HUNG_UP = chamada JÁ terminada (cliente desligou). Sem agente nunca vira CLOSED;
  // NÃO pode contar como "ativa" senão o cap da URA travaria pra sempre.
  t.attempts.set("a5", { attemptId: "a5", campaignId: 7, state: "HUNG_UP" });
  t.attempts.set("a6", { attemptId: "a6", campaignId: 7, state: "RINGING" });
  t.attempts.set("a4", { attemptId: "a4", campaignId: 9, state: "ORIGINATED" });
  assert.equal(t.countActive(7), 3); // a1 (ORIGINATED) + a2 (ANSWERED) + a6 (RINGING); a3/a5 não contam
  assert.equal(t.countActive(9), 1);
  assert.equal(t.countActive(123), 0);
});

test("_cleanup purga terminais ANTIGOS (CLOSED e HUNG_UP) mas preserva em-voo e recentes", () => {
  const t = makeTracker(); // retentionMs: 1000
  const old = Date.now() - 5000; // bem antes do cutoff (now - 1000)
  const now = Date.now();
  t.attempts.set("c-old", { attemptId: "c-old", actionId: "ac1", state: "CLOSED", closed_at: old });
  // o LEAK: URA atendida vira HUNG_UP e (sem agente) nunca chega a CLOSED → tem que purgar por idade
  t.attempts.set("h-old", { attemptId: "h-old", actionId: "ah1", state: "HUNG_UP", hangup_at: old });
  t.attempts.set("h-new", { attemptId: "h-new", actionId: "ah2", state: "HUNG_UP", hangup_at: now });
  // EM-VOO nunca purga por idade (uma chamada longa pode passar do retention)
  t.attempts.set("ans", { attemptId: "ans", actionId: "aa1", state: "ANSWERED", answered_at: old, originated_at: old });

  t._cleanup();

  assert.equal(t.attempts.has("c-old"), false); // CLOSED antigo: purga (comportamento atual preservado)
  assert.equal(t.attempts.has("h-old"), false); // HUNG_UP antigo: AGORA purga (leak fechado)
  assert.equal(t.attempts.has("h-new"), true);  // HUNG_UP recente: mantém
  assert.equal(t.attempts.has("ans"), true);    // ANSWERED (em-voo): mantém mesmo antigo
});
