const { test } = require("node:test");
const assert = require("node:assert/strict");
const CallTracker = require("../src/state/CallTracker");

function makeTracker() {
  return new CallTracker({ log: { info() {}, warn() {}, debug() {}, error() {} }, retentionMs: 1000 });
}

// Liga o attempt ao índice byLinkedId (handleAmiEvent ignora linkedid desconhecido).
function wireLinkedId(t, attemptId, linkedid) {
  const attempt = t.attempts.get(attemptId);
  attempt.linkedid = linkedid;
  t.byLinkedId.set(linkedid, attemptId);
  return attempt;
}

test("DialBegin (topologia de FILA): agente é o DESTINO → extrai extension do destchannel", () => {
  const t = makeTracker();
  // Preditivo: register NÃO conhece o agente (a fila escolhe) → agentExtension nasce null.
  const attemptId = t.register({ actionId: "q1", campaignId: 7, leadId: 1, number: "34988" });
  const attempt = wireLinkedId(t, attemptId, "L-queue");

  t.handleAmiEvent({ event: "DialBegin", linkedid: "L-queue", destchannel: "Local/6666@from-queue-00000abc" });

  assert.equal(attempt.agentExtension, "6666"); // preenchido do destchannel (comportamento de fila preservado)
});

test("DialBegin (topologia de callExtension/AUTOMÁTICO): agente é a ORIGEM → NÃO sobrescrever o conhecido", () => {
  const t = makeTracker();
  // Automático: register JÁ conhece o agente (originamos SIP/6666) e marca directExtension; o destchannel
  // do DialBegin é o TRONCO (SIP/TARIFADOR) discando o lead — não pode virar o "agente".
  const attemptId = t.register({ actionId: "e1", campaignId: 6, leadId: 2, number: "34991922846", agentExtension: "6666", directExtension: true });
  const attempt = wireLinkedId(t, attemptId, "L-ext");

  t.handleAmiEvent({ event: "DialBegin", linkedid: "L-ext", destchannel: "SIP/TARIFADOR-00000abc" });

  assert.equal(attempt.agentExtension, "6666"); // preserva o conhecido — NÃO vira "TARIFADOR"
});

// Persistência do `extension` na coluna do attempt: no Preditivo a fila toca VÁRIOS ramais em
// sequência, então gravar o "membro que tocou" no RINGING relaciona um agente a uma chamada que
// pode acabar abandonada (ninguém atendeu) — engana a auditoria. Regra: no Preditivo o `extension`
// só é gravado quando um agente CONECTA (AgentConnect→ANSWERED). No Automático (ramal-alvo direto)
// continua gravando no RINGING (vale mesmo sem atender — AGENT_NO_ANSWER).
function makeCapturingTracker() {
  const transitions = [];
  const t = new CallTracker({
    log: { info() {}, warn() {}, debug() {}, error() {} },
    retentionMs: 1000,
    onStateChange: (p) => transitions.push(p),
  });
  return { t, transitions };
}

test("Preditivo: RINGING NÃO persiste extension (fila toca vários; só vale quem ATENDE)", () => {
  const { t, transitions } = makeCapturingTracker();
  const attemptId = t.register({ actionId: "q2", campaignId: 7, leadId: 1, number: "34988", attemptId: 500, dialQueueId: 600 });
  wireLinkedId(t, attemptId, "L-q2");

  t.handleAmiEvent({ event: "DialBegin", linkedid: "L-q2", destchannel: "Local/8888@from-queue-00000abc" });

  const ringing = transitions.find((p) => p.attempt?.status === "RINGING");
  assert.ok(ringing, "deve persistir a transição RINGING");
  assert.equal(t.attempts.get(attemptId).agentExtension, "8888"); // in-memory ainda sabe quem tocou (snapshot/wrap-up)
  assert.equal(
    ringing.attempt.extension ?? null,
    null,
    "no Preditivo o extension NÃO pode ser gravado no RINGING (membro que tocou ≠ quem atendeu)"
  );
});

test("Preditivo: ANSWERED persiste extension = agente que CONECTOU (AgentConnect)", () => {
  const { t, transitions } = makeCapturingTracker();
  const attemptId = t.register({ actionId: "q3", campaignId: 7, leadId: 1, number: "34988", attemptId: 502, dialQueueId: 602 });
  wireLinkedId(t, attemptId, "L-q3");

  t.handleAmiEvent({ event: "DialBegin", linkedid: "L-q3", destchannel: "Local/6666@from-queue-00000abc" });
  t.handleAmiEvent({ event: "AgentConnect", linkedid: "L-q3" });

  const answered = transitions.find((p) => p.attempt?.status === "ANSWERED");
  assert.ok(answered, "deve persistir ANSWERED");
  assert.equal(answered.attempt.extension, "6666", "no atendimento, extension = agente que conectou");
});

test("Automático: RINGING persiste extension (ramal-alvo direto; vale mesmo sem atender)", () => {
  const { t, transitions } = makeCapturingTracker();
  const attemptId = t.register({ actionId: "e2", campaignId: 6, leadId: 2, number: "349", agentExtension: "6666", directExtension: true, attemptId: 501, dialQueueId: 601 });
  wireLinkedId(t, attemptId, "L-e2");

  t.handleAmiEvent({ event: "DialBegin", linkedid: "L-e2", destchannel: "SIP/TARIFADOR-00000abc" });

  const ringing = transitions.find((p) => p.attempt?.status === "RINGING");
  assert.ok(ringing, "deve persistir a transição RINGING");
  assert.equal(ringing.attempt.extension, "6666", "Automático: extension = ramal-alvo, persiste no RINGING");
});
