const { test } = require("node:test");
const assert = require("node:assert/strict");
const CallTracker = require("../src/state/CallTracker");

const NOOP_LOG = { info() {}, warn() {}, debug() {}, error() {} };

// Wires onRinging/onRingCancelled into arrays + a no-op onStateChange (needed so
// _persistTransition runs the ring-resolution on ANSWERED/terminal transitions).
function makeTracker() {
  const rings = [];
  const cancels = [];
  const t = new CallTracker({
    log: NOOP_LOG,
    retentionMs: 1000,
    onStateChange: () => {},
    onRinging: (info) => rings.push(info),
    onRingCancelled: (info) => cancels.push(info),
  });
  return { t, rings, cancels };
}

function wireLinkedId(t, attemptId, linkedid) {
  const attempt = t.attempts.get(attemptId);
  attempt.linkedid = linkedid;
  t.byLinkedId.set(linkedid, attemptId);
  return attempt;
}

test("Automático: DialBegin emite onRinging com o ramal conhecido (directExtension)", () => {
  const { t, rings } = makeTracker();
  const id = t.register({
    actionId: "e1", campaignId: 6, leadId: 2, number: "34991922846",
    attemptId: 555, agentExtension: "6666", directExtension: true,
  });
  wireLinkedId(t, id, "L-ext");
  t.handleAmiEvent({ event: "DialBegin", linkedid: "L-ext", destchannel: "SIP/TARIFADOR/5536012034991922846" });
  assert.equal(rings.length, 1);
  assert.equal(rings[0].agentExtension, "6666");
  assert.equal(rings[0].attemptId, 555);
});

test("Preditivo: DialBegin da FILA p/ o membro (@from-queue) emite onRinging", () => {
  const { t, rings } = makeTracker();
  const id = t.register({ actionId: "q1", campaignId: 7, leadId: 1, number: "34988", attemptId: 777 });
  wireLinkedId(t, id, "L-q");
  t.handleAmiEvent({ event: "DialBegin", linkedid: "L-q", destchannel: "Local/6666@from-queue-0001" });
  assert.equal(rings.length, 1);
  assert.equal(rings[0].agentExtension, "6666");
});

test("Preditivo: DialBegin p/ o TRONCO (SIP/TARIFADOR) NÃO emite onRinging", () => {
  const { t, rings } = makeTracker();
  const id = t.register({ actionId: "q2", campaignId: 7, leadId: 1, number: "34988", attemptId: 778 });
  wireLinkedId(t, id, "L-q2");
  t.handleAmiEvent({ event: "DialBegin", linkedid: "L-q2", destchannel: "SIP/TARIFADOR/5536012034988" });
  assert.equal(rings.length, 0);
});

test("onRinging é idempotente por ramal (DialBegin repetido do mesmo membro não duplica)", () => {
  const { t, rings } = makeTracker();
  const id = t.register({ actionId: "q3", campaignId: 7, leadId: 1, number: "34988", attemptId: 779 });
  wireLinkedId(t, id, "L-q3");
  t.handleAmiEvent({ event: "DialBegin", linkedid: "L-q3", destchannel: "Local/6666@from-queue-0001" });
  t.handleAmiEvent({ event: "DialBegin", linkedid: "L-q3", destchannel: "Local/6666@from-queue-0001" });
  assert.equal(rings.length, 1);
});

test("DRY_RUN (sem dbAttemptId) NÃO emite onRinging", () => {
  const { t, rings } = makeTracker();
  const id = t.register({ actionId: "q4", campaignId: 7, leadId: 1, number: "34988" });
  wireLinkedId(t, id, "L-q4");
  t.handleAmiEvent({ event: "DialBegin", linkedid: "L-q4", destchannel: "Local/6666@from-queue-0001" });
  assert.equal(rings.length, 0);
});

test("ANSWERED cancela quem tocou e NÃO é o atendente (agentExtension)", () => {
  const { t, rings, cancels } = makeTracker();
  const id = t.register({ actionId: "q5", campaignId: 7, leadId: 1, number: "34988", attemptId: 901 });
  wireLinkedId(t, id, "L5");
  t.handleAmiEvent({ event: "DialBegin", linkedid: "L5", destchannel: "Local/6666@from-queue-0001" });
  t.handleAmiEvent({ event: "DialBegin", linkedid: "L5", destchannel: "Local/7777@from-queue-0001" });
  assert.equal(rings.length, 2);
  // o último DialBegin (7777) define attempt.agentExtension = "7777" (atendente) → 6666 vira perdedor
  t.handleAmiEvent({ event: "AgentConnect", linkedid: "L5", channel: "SIP/7777-0001" });
  assert.equal(cancels.length, 1);
  assert.equal(cancels[0].extension, "6666");
  assert.equal(cancels[0].attemptId, 901);
});

test("Terminal sem atender (Hangup) cancela TODOS os ramais que tocaram", () => {
  const { t, cancels } = makeTracker();
  const id = t.register({ actionId: "q6", campaignId: 7, leadId: 1, number: "34988", attemptId: 902 });
  wireLinkedId(t, id, "L6");
  t.handleAmiEvent({ event: "DialBegin", linkedid: "L6", destchannel: "Local/6666@from-queue-0001" });
  t.handleAmiEvent({ event: "DialBegin", linkedid: "L6", destchannel: "Local/7777@from-queue-0001" });
  t.handleAmiEvent({ event: "Hangup", linkedid: "L6", uniqueid: "L6", cause: "16" });
  const exts = cancels.map((c) => c.extension).sort();
  assert.deepEqual(exts, ["6666", "7777"]);
});

test("Cancelamento é idempotente (não dispara 2x p/ o mesmo ramal)", () => {
  const { t, cancels } = makeTracker();
  const id = t.register({ actionId: "q7", campaignId: 7, leadId: 1, number: "34988", attemptId: 903 });
  wireLinkedId(t, id, "L7");
  t.handleAmiEvent({ event: "DialBegin", linkedid: "L7", destchannel: "Local/6666@from-queue-0001" });
  t.handleAmiEvent({ event: "QueueCallerAbandon", linkedid: "L7", queue: "100" });
  t.handleAmiEvent({ event: "Hangup", linkedid: "L7", uniqueid: "L7", cause: "16" });
  assert.equal(cancels.filter((c) => c.extension === "6666").length, 1);
});

test("Transição terminal sem ramais que tocaram é no-op (não dispara cancel nem erro)", () => {
  const { t, cancels } = makeTracker();
  const id = t.register({ actionId: "q8", campaignId: 7, leadId: 1, number: "34988", attemptId: 904 });
  wireLinkedId(t, id, "L8");
  // nunca houve DialBegin de membro → _ringEmitted vazio; Hangup terminal não deve cancelar nem quebrar
  t.handleAmiEvent({ event: "Hangup", linkedid: "L8", uniqueid: "L8", cause: "16" });
  assert.equal(cancels.length, 0);
});

test("DialEnd intermediário (NOANSWER) NÃO cancela — card fica fixo até atender/encerrar", () => {
  const { t, cancels } = makeTracker();
  const id = t.register({ actionId: "q9", campaignId: 7, leadId: 1, number: "34988", attemptId: 905 });
  wireLinkedId(t, id, "L9");
  t.handleAmiEvent({ event: "DialBegin", linkedid: "L9", destchannel: "Local/6666@from-queue-0001" });
  // membro não atendeu a tempo → DialEnd NOANSWER do leg do membro. Card NÃO deve cancelar
  // (a chamada continua viva e pode tocar de novo).
  t.handleAmiEvent({ event: "DialEnd", linkedid: "L9", dialstatus: "NOANSWER" });
  assert.equal(cancels.length, 0);
  // só quando o canal RAIZ desliga sem atender é que cancela.
  t.handleAmiEvent({ event: "Hangup", linkedid: "L9", uniqueid: "L9", cause: "16" });
  assert.equal(cancels.length, 1);
  assert.equal(cancels[0].extension, "6666");
});
