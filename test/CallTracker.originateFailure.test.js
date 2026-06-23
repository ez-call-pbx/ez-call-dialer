const { test } = require("node:test");
const assert = require("node:assert/strict");
const CallTracker = require("../src/state/CallTracker");

// Gap A: quando o originate FALHA sem uniqueid correlacionável (Asterisk devolve <unknown>
// quando o canal não atendeu), o Stream NUNCA terminaliza o attempt → ele fica preso em
// ORIGINATED e a fila só se cura pelo TTL de reserva (~2min). O CallTracker deve fechar a
// tentativa como NO_ANSWER ao receber a OriginateResponse de falha, liberando a fila na hora.

function makeTracker(hooks = {}) {
  return new CallTracker({
    log: { info() {}, warn() {}, debug() {}, error() {} },
    retentionMs: 1000,
    ...hooks,
  });
}

test("originate FALHA sem uniqueid (<unknown>) → NO_ANSWER + dial_queue FAILED + onAttemptFailed", () => {
  const transitions = [];
  const failed = [];
  const t = makeTracker({
    onStateChange: (patch) => transitions.push(patch),
    onAttemptFailed: (info) => failed.push(info),
  });
  // attempt REAL (dbAttemptId setado via `attemptId` → hooks de persistência disparam); Automático.
  const id = t.register({
    actionId: "of1", campaignId: 1, leadId: 7, number: "34991922846",
    phoneId: 70, attemptId: 99, dialQueueId: 88, agentExtension: "6666", directExtension: true,
  });
  const attempt = t.attempts.get(id);
  assert.equal(attempt.state, "ORIGINATED"); // pré-condição

  // Asterisk: originate falhou (agente não atendeu) → Failure com uniqueid <unknown>.
  t.attachOriginateResponse("of1", { response: "Failure", reason: "1", uniqueid: "<unknown>" });

  // transicionou para terminal NO_ANSWER
  assert.equal(attempt.state, "NO_ANSWER");

  // persistiu: attempt NO_ANSWER + dial_queue FAILED + lead READY
  const last = transitions.at(-1);
  assert.ok(last, "onStateChange deve ter sido chamado");
  assert.equal(last.dialQueueStatus, "FAILED");
  assert.equal(last.leadStatus, "READY");
  assert.equal(last.attempt.status, "NO_ANSWER");
  assert.equal(last.attemptId, 99);
  assert.equal(last.dialQueueId, 88);
  assert.equal(last.leadId, 7);

  // disparou a promoção do próximo telefone do lead
  assert.equal(failed.length, 1, "onAttemptFailed deve disparar 1x");
  assert.equal(failed[0].leadId, 7);
  assert.equal(failed[0].phoneId, 70);
  assert.equal(failed[0].finalState, "NO_ANSWER");
});

test("originate SUCESSO (uniqueid real) NÃO transiciona p/ terminal — caminho normal segue", () => {
  const transitions = [];
  const t = makeTracker({ onStateChange: (patch) => transitions.push(patch) });
  const id = t.register({
    actionId: "of2", campaignId: 1, leadId: 7, number: "349",
    phoneId: 70, attemptId: 100, dialQueueId: 89, agentExtension: "6666", directExtension: true,
  });
  const attempt = t.attempts.get(id);

  t.attachOriginateResponse("of2", { response: "Success", uniqueid: "1780.42" });

  assert.equal(attempt.state, "ORIGINATED"); // segue aguardando os eventos do Stream
  assert.equal(attempt.uniqueid, "1780.42");
  assert.equal(transitions.length, 0, "não deve persistir transição terminal no sucesso");
});

// Carimbo de auditoria (zero mudança de comportamento): no Automático (directExtension) o ramal
// do AGENTE é a origem do Originate e o número do lead NUNCA chega a ser discado quando o originate
// falha → registramos failure_reason=AGENT_NO_ANSWER p/ distinguir, na auditoria do lead, "o agente
// não atendeu" de "o número não atendeu". URA/Preditivo discam o número → NO_ANSWER genérico (sem carimbo).
test("Automático (directExtension): originate falha → carimba failure_reason=AGENT_NO_ANSWER", () => {
  const transitions = [];
  const t = makeTracker({ onStateChange: (patch) => transitions.push(patch) });
  t.register({
    actionId: "afa1", campaignId: 1, leadId: 7, number: "34991922846",
    phoneId: 70, attemptId: 200, dialQueueId: 91, agentExtension: "6666", directExtension: true,
  });

  t.attachOriginateResponse("afa1", { response: "Failure", reason: "1", uniqueid: "<unknown>" });

  const last = transitions.at(-1);
  assert.equal(last.attempt.status, "NO_ANSWER");
  assert.equal(
    last.attempt.failure_reason,
    "AGENT_NO_ANSWER",
    "Automático: tocou o ramal do agente, o número nunca foi discado → AGENT_NO_ANSWER"
  );
});

test("NÃO-Automático (directExtension=false): originate falha → NO_ANSWER genérico, SEM AGENT_NO_ANSWER", () => {
  const transitions = [];
  const t = makeTracker({ onStateChange: (patch) => transitions.push(patch) });
  t.register({
    actionId: "afa2", campaignId: 1, leadId: 7, number: "34991922846",
    phoneId: 70, attemptId: 201, dialQueueId: 92, directExtension: false,
  });

  t.attachOriginateResponse("afa2", { response: "Failure", reason: "1", uniqueid: "<unknown>" });

  const last = transitions.at(-1);
  assert.equal(last.attempt.status, "NO_ANSWER");
  assert.equal(
    last.attempt.failure_reason,
    undefined,
    "URA/Preditivo discam o número → o NO_ANSWER é do número, sem carimbo de agente"
  );
});

test("originate FALHA tardia em attempt já ANSWERED NÃO rebaixa a chamada", () => {
  const transitions = [];
  const t = makeTracker({ onStateChange: (patch) => transitions.push(patch) });
  const id = t.register({
    actionId: "of3", campaignId: 1, leadId: 7, number: "349",
    phoneId: 70, attemptId: 101, dialQueueId: 90, agentExtension: "6666", directExtension: true,
  });
  const attempt = t.attempts.get(id);
  attempt.state = "ANSWERED";
  attempt.answered_at = Date.now();

  t.attachOriginateResponse("of3", { response: "Failure", reason: "1", uniqueid: "<unknown>" });

  assert.equal(attempt.state, "ANSWERED", "não deve rebaixar uma chamada atendida");
});
