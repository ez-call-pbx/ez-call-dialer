const { test } = require("node:test");
const assert = require("node:assert/strict");
const CallTracker = require("../src/state/CallTracker");

function makeTracker() {
  return new CallTracker({ log: { info() {}, warn() {}, debug() {}, error() {} }, retentionMs: 1000 });
}

function wireLinkedId(t, attemptId, linkedid) {
  const attempt = t.attempts.get(attemptId);
  attempt.linkedid = linkedid;
  t.byLinkedId.set(linkedid, attemptId);
  return attempt;
}

test("BridgeEnter ATENDE em discagem direta ao ramal (callExtension/Automático)", () => {
  const t = makeTracker();
  // Automático: register conhece o agente e marca directExtension (não há fila → bridge = atendimento).
  const id = t.register({ actionId: "e1", campaignId: 6, leadId: 2, number: "34991922846", agentExtension: "6666", directExtension: true });
  const attempt = wireLinkedId(t, id, "L-ext");

  t.handleAmiEvent({ event: "BridgeEnter", linkedid: "L-ext", channel: "SIP/6666-00000d62" });

  assert.equal(attempt.state, "ANSWERED");
  assert.ok(attempt.answered_at, "answered_at deve ser preenchido");
  assert.equal(t.activeAgents.get("6666"), id); // agente 6666 mapeado p/ tabulação (WRAP_UP/CLOSED)
});

test("BridgeEnter NÃO atende em chamada de FILA; quem atende é o AgentConnect (Preditivo)", () => {
  const t = makeTracker();
  // Preditivo: register NÃO marca directExtension (agente vem da fila via AgentConnect).
  const id = t.register({ actionId: "q1", campaignId: 7, leadId: 1, number: "34988" });
  const attempt = wireLinkedId(t, id, "L-queue");
  // descobre o agente pelo DialBegin (topologia de fila: agente = destino)
  t.handleAmiEvent({ event: "DialBegin", linkedid: "L-queue", destchannel: "Local/6666@from-queue-0001" });

  // BridgeEnter (ex.: holding bridge / MOH) NÃO pode marcar ANSWERED em fila
  t.handleAmiEvent({ event: "BridgeEnter", linkedid: "L-queue", channel: "SIP/6666-0001" });
  assert.notEqual(attempt.state, "ANSWERED");

  // AgentConnect (agente realmente atendeu) → ANSWERED
  t.handleAmiEvent({ event: "AgentConnect", linkedid: "L-queue", channel: "SIP/6666-0001" });
  assert.equal(attempt.state, "ANSWERED");
});
