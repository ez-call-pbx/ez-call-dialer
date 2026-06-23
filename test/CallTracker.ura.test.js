const { test } = require("node:test");
const assert = require("node:assert/strict");
const CallTracker = require("../src/state/CallTracker");

// Tracker com spies opcionais de persistência. Registramos com attemptId (db) para
// que _persistTransition dispare (ele é no-op sem dbAttemptId).
function makeTracker() {
  const calls = { stateChange: [], attemptFailed: [], warns: [] };
  const log = {
    info() {}, debug() {}, error() {},
    warn(msg) { calls.warns.push(msg); },
  };
  const t = new CallTracker({
    log,
    retentionMs: 1000,
    onStateChange: (p) => { calls.stateChange.push(p); },
    onAttemptFailed: (p) => { calls.attemptFailed.push(p); },
  });
  return { t, calls };
}

function wireLinkedId(t, attemptId, linkedid) {
  const attempt = t.attempts.get(attemptId);
  attempt.linkedid = linkedid;
  t.byLinkedId.set(linkedid, attemptId);
  return attempt;
}

test("URA: Newstate Up no canal raiz marca ANSWERED (sem hook de agente)", () => {
  const { t } = makeTracker();
  const id = t.register({ actionId: "u1", campaignId: 9, leadId: 50, number: "34991922846", phoneId: 68, attemptId: 57, dialQueueId: 53, kind: "URA" });
  const attempt = wireLinkedId(t, id, "L-ura");

  t.handleAmiEvent({ event: "Newstate", linkedid: "L-ura", uniqueid: "L-ura", channelstatedesc: "Up" });

  assert.equal(attempt.state, "ANSWERED");
  assert.ok(attempt.answered_at, "answered_at preenchido");
  assert.equal(t.activeAgents.size, 0, "URA não mapeia agente");
});

test("URA: Hangup após Up → FINISHED/COMPLETED/lead COMPLETED", () => {
  const { t, calls } = makeTracker();
  const id = t.register({ actionId: "u2", campaignId: 9, leadId: 50, number: "349", phoneId: 68, attemptId: 57, dialQueueId: 53, kind: "URA" });
  const attempt = wireLinkedId(t, id, "L2");

  t.handleAmiEvent({ event: "Newstate", linkedid: "L2", uniqueid: "L2", channelstatedesc: "Up" });
  // Atendimento REAL: duração acima do limiar de answer-mínimo (senão a guarda de answer falso
  // da URA reclassificaria Up→Hangup instantâneo como NO_ANSWER). Ver CallTracker._isUraFalseAnswer.
  attempt.answered_at = Date.now() - 3000;
  t.handleAmiEvent({ event: "Hangup", linkedid: "L2", uniqueid: "L2", cause: 16 });

  assert.equal(attempt.state, "HUNG_UP");
  const last = calls.stateChange.at(-1);
  assert.equal(last.attempt.status, "FINISHED");
  assert.equal(last.dialQueueStatus, "COMPLETED");
  assert.equal(last.leadStatus, "COMPLETED");
});

test("URA: Hangup SEM Up → NO_ANSWER/FAILED → onAttemptFailed (retry)", () => {
  const { t, calls } = makeTracker();
  const id = t.register({ actionId: "u3", campaignId: 9, leadId: 51, number: "349", phoneId: 70, attemptId: 58, dialQueueId: 54, kind: "URA" });
  const attempt = wireLinkedId(t, id, "L3");

  t.handleAmiEvent({ event: "Hangup", linkedid: "L3", uniqueid: "L3", cause: 19 });

  assert.equal(attempt.state, "NO_ANSWER");
  const last = calls.stateChange.at(-1);
  assert.equal(last.dialQueueStatus, "FAILED");
  assert.equal(last.leadStatus, "READY");
  assert.equal(calls.attemptFailed.length, 1, "onAttemptFailed chamado (PhonePromotion)");
});

test("URA: DialEnd BUSY sem Up → BUSY/FAILED", () => {
  const { t, calls } = makeTracker();
  const id = t.register({ actionId: "u4", campaignId: 9, leadId: 52, number: "349", phoneId: 71, attemptId: 59, dialQueueId: 55, kind: "URA" });
  const attempt = wireLinkedId(t, id, "L4");

  t.handleAmiEvent({ event: "DialEnd", linkedid: "L4", uniqueid: "L4", dialstatus: "BUSY" });
  t.handleAmiEvent({ event: "Hangup", linkedid: "L4", uniqueid: "L4", cause: 17 });

  assert.equal(attempt.state, "BUSY");
  assert.equal(calls.stateChange.at(-1).dialQueueStatus, "FAILED");
});

test("URA: AgentConnect sem ramal tocado antes (sem DialBegin) → warn, não promove a atendido", () => {
  // O cenário "URA→fila→agente" agora É suportado (ver CallTracker.uraQueueAnswer.test.js):
  // quando há um ramal tocado (DialBegin @from-queue) o AgentConnect dispara onAnswered.
  // Aqui o AgentConnect chega SEM DialBegin prévio → sem agentExtension → guarda + warn.
  const { t, calls } = makeTracker();
  const id = t.register({ actionId: "u5", campaignId: 9, leadId: 53, number: "349", phoneId: 72, attemptId: 60, dialQueueId: 56, kind: "URA" });
  const attempt = wireLinkedId(t, id, "L5");

  t.handleAmiEvent({ event: "AgentConnect", linkedid: "L5", channel: "SIP/6666-0001" });

  assert.notEqual(attempt.state, "ANSWERED");
  assert.ok(calls.warns.some((w) => /sem agentExtension/i.test(w)), "logou warn de AgentConnect sem agentExtension");
});

test("REGRESSÃO: Newstate Up NÃO atende em chamada não-URA (fila/Automático)", () => {
  const { t } = makeTracker();
  const id = t.register({ actionId: "q1", campaignId: 7, leadId: 1, number: "349" }); // sem kind
  const attempt = wireLinkedId(t, id, "Lq");

  t.handleAmiEvent({ event: "Newstate", linkedid: "Lq", uniqueid: "Lq", channelstatedesc: "Up" });

  assert.notEqual(attempt.state, "ANSWERED");
});
