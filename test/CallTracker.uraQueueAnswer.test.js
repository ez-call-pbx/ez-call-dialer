const { test } = require("node:test");
const assert = require("node:assert/strict");
const CallTracker = require("../src/state/CallTracker");

// Tracker com spies dos hooks de notificação (ring/answer/cancel) + warns.
function makeTracker() {
  const calls = { answered: [], ringing: [], ringCancelled: [], warns: [] };
  const log = {
    info() {}, debug() {}, error() {},
    warn(msg) { calls.warns.push(msg); },
  };
  const t = new CallTracker({
    log,
    retentionMs: 1000,
    onStateChange: () => {},
    onRinging: (p) => calls.ringing.push(p),
    onAnswered: (p) => calls.answered.push(p),
    onRingCancelled: (p) => calls.ringCancelled.push(p),
  });
  return { t, calls };
}

function wireLinkedId(t, attemptId, linkedid) {
  const attempt = t.attempts.get(attemptId);
  attempt.linkedid = linkedid;
  t.byLinkedId.set(linkedid, attemptId);
  return attempt;
}

test("URA→fila→agente: Up(cliente) + DialBegin@from-queue(toque) + AgentConnect(agente) → onRinging e onAnswered", () => {
  const { t, calls } = makeTracker();
  const id = t.register({ actionId: "uq1", campaignId: 9, leadId: 50, number: "34991922846", phoneId: 68, attemptId: 57, dialQueueId: 53, kind: "URA" });
  const attempt = wireLinkedId(t, id, "L-uq");

  // 1) cliente atende o tronco → URA ANSWERED (answered_at do cliente)
  t.handleAmiEvent({ event: "Newstate", linkedid: "L-uq", uniqueid: "L-uq", channelstatedesc: "Up" });
  assert.ok(attempt.answered_at, "answered_at do cliente setado");

  // 2) fila toca o ramal do agente → onRinging (card)
  t.handleAmiEvent({ event: "DialBegin", linkedid: "L-uq", destchannel: "Local/1001@from-queue-0001;1" });
  assert.equal(calls.ringing.length, 1, "onRinging disparou (card)");
  assert.equal(calls.ringing[0].agentExtension, "1001");

  // 3) agente atende → onAnswered (card→modal + trava p/ tabulação)
  t.handleAmiEvent({ event: "AgentConnect", linkedid: "L-uq" });
  assert.equal(calls.answered.length, 1, "onAnswered disparou 1×");
  assert.equal(calls.answered[0].agentExtension, "1001");
  assert.equal(calls.answered[0].attemptId, 57, "attemptId = dbAttemptId");
  assert.equal(t.activeAgents.get("1001"), attempt.attemptId, "agente mapeado em activeAgents");

  // idempotência: 2º AgentConnect não redispara
  t.handleAmiEvent({ event: "AgentConnect", linkedid: "L-uq" });
  assert.equal(calls.answered.length, 1, "onAnswered não redispara (idempotente)");
});

test("URA→fila: AgentConnect sem ramal tocado (sem DialBegin) → warn, sem onAnswered", () => {
  const { t, calls } = makeTracker();
  const id = t.register({ actionId: "uq2", campaignId: 9, leadId: 51, number: "349", phoneId: 70, attemptId: 58, dialQueueId: 54, kind: "URA" });
  wireLinkedId(t, id, "L-uq2");

  t.handleAmiEvent({ event: "Newstate", linkedid: "L-uq2", uniqueid: "L-uq2", channelstatedesc: "Up" });
  t.handleAmiEvent({ event: "AgentConnect", linkedid: "L-uq2" });

  assert.equal(calls.answered.length, 0, "sem agentExtension → não dispara onAnswered");
  assert.ok(calls.warns.some((w) => /sem agentExtension/i.test(w)), "logou warn de sem agentExtension");
});
