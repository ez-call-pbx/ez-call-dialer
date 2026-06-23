const { test } = require("node:test");
const assert = require("node:assert/strict");
const CallTracker = require("../src/state/CallTracker");

function makeTracker(uraMinAnswerSec = 2) {
  const calls = { stateChange: [], attemptFailed: [] };
  const log = { info() {}, debug() {}, error() {}, warn() {} };
  const t = new CallTracker({
    log,
    retentionMs: 1000,
    uraMinAnswerSec,
    onStateChange: (p) => calls.stateChange.push(p),
    onAttemptFailed: (p) => calls.attemptFailed.push(p),
  });
  return { t, calls };
}

function wireLinkedId(t, attemptId, linkedid) {
  const attempt = t.attempts.get(attemptId);
  attempt.linkedid = linkedid;
  t.byLinkedId.set(linkedid, attemptId);
  return attempt;
}

// Atende (Newstate=Up) e desliga logo → talk≈0s < 2s, sem agente → answer falso.
test("URA answer falso (talk<limiar, sem agente) → NO_ANSWER/FALSE_ANSWER/READY", () => {
  const { t, calls } = makeTracker(2);
  const id = t.register({ actionId: "f1", campaignId: 9, leadId: 50, number: "349", phoneId: 1, attemptId: 57, dialQueueId: 53, kind: "URA" });
  wireLinkedId(t, id, "Lf1");

  t.handleAmiEvent({ event: "Newstate", linkedid: "Lf1", uniqueid: "Lf1", channelstatedesc: "Up" });
  t.handleAmiEvent({ event: "Hangup", linkedid: "Lf1", uniqueid: "Lf1", cause: 16 });

  const last = calls.stateChange.at(-1);
  assert.equal(last.attempt.status, "NO_ANSWER");
  assert.equal(last.attempt.failure_reason, "FALSE_ANSWER");
  assert.equal(last.attempt.answered_at, null, "answered_at limpo (não foi contato real)");
  assert.equal(last.dialQueueStatus, "FAILED");
  assert.equal(last.leadStatus, "READY");
  assert.equal(calls.attemptFailed.length, 1, "dispara onAttemptFailed (retry)");
});

// Atendimento real (talk>=limiar) → comportamento atual intacto.
test("URA atendimento real (talk>=limiar) → FINISHED/COMPLETED inalterado", () => {
  const { t, calls } = makeTracker(2);
  const id = t.register({ actionId: "f2", campaignId: 9, leadId: 50, number: "349", phoneId: 1, attemptId: 57, dialQueueId: 53, kind: "URA" });
  const attempt = wireLinkedId(t, id, "Lf2");

  t.handleAmiEvent({ event: "Newstate", linkedid: "Lf2", uniqueid: "Lf2", channelstatedesc: "Up" });
  attempt.answered_at = Date.now() - 3000; // força talk≈3s
  t.handleAmiEvent({ event: "Hangup", linkedid: "Lf2", uniqueid: "Lf2", cause: 16 });

  const last = calls.stateChange.at(-1);
  assert.equal(last.attempt.status, "FINISHED");
  assert.equal(last.dialQueueStatus, "COMPLETED");
  assert.equal(last.leadStatus, "COMPLETED");
});

// Agente atendeu na URA→fila → NÃO reclassifica mesmo com talk curto.
test("URA com agente (_uraAgentAnswered) + talk<limiar → não reclassifica", () => {
  const { t, calls } = makeTracker(2);
  const id = t.register({ actionId: "f3", campaignId: 9, leadId: 50, number: "349", phoneId: 1, attemptId: 57, dialQueueId: 53, kind: "URA" });
  const attempt = wireLinkedId(t, id, "Lf3");

  t.handleAmiEvent({ event: "Newstate", linkedid: "Lf3", uniqueid: "Lf3", channelstatedesc: "Up" });
  attempt._uraAgentAnswered = true;
  t.handleAmiEvent({ event: "Hangup", linkedid: "Lf3", uniqueid: "Lf3", cause: 16 });

  assert.equal(calls.stateChange.at(-1).attempt.status, "FINISHED");
});

// Limiar 0 desliga a regra.
test("URA limiar 0 → regra desligada (FINISHED mesmo com talk curto)", () => {
  const { t, calls } = makeTracker(0);
  const id = t.register({ actionId: "f4", campaignId: 9, leadId: 50, number: "349", phoneId: 1, attemptId: 57, dialQueueId: 53, kind: "URA" });
  wireLinkedId(t, id, "Lf4");

  t.handleAmiEvent({ event: "Newstate", linkedid: "Lf4", uniqueid: "Lf4", channelstatedesc: "Up" });
  t.handleAmiEvent({ event: "Hangup", linkedid: "Lf4", uniqueid: "Lf4", cause: 16 });

  assert.equal(calls.stateChange.at(-1).attempt.status, "FINISHED");
});

// Não-URA com atendimento curto → intacto (a guarda só age em kind==="URA").
test("não-URA com talk curto → FINISHED (guarda não dispara)", () => {
  const { t, calls } = makeTracker(2);
  const id = t.register({ actionId: "f5", campaignId: 7, leadId: 1, number: "349", phoneId: 1, attemptId: 80, dialQueueId: 70 }); // sem kind
  const attempt = wireLinkedId(t, id, "Lf5");
  attempt.answered_at = Date.now(); // simula atendimento (BridgeEnter/AgentConnect)

  t.handleAmiEvent({ event: "Hangup", linkedid: "Lf5", uniqueid: "Lf5", cause: 16 });

  assert.equal(calls.stateChange.at(-1).attempt.status, "FINISHED");
});
