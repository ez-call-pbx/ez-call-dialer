// test/AgentAvailabilityService.routable.test.js
const { test } = require("node:test");
const assert = require("node:assert");
const AgentAvailabilityService = require("../src/services/AgentAvailabilityService");

const noopLog = { info() {}, warn() {}, debug() {}, error() {} };

// agentStateService fake: todos os ramais informados são "disponíveis" nos 4 portões,
// exceto os listados em `blocked` (simula DND/pausa de presença/device).
function fakeAgentState(blocked = []) {
  const block = new Set(blocked);
  return {
    isReady: true,
    getState: (e) => (block.has(e) ? "PAUSED" : "IDLE"),
    isInWrapup: () => false,
    countAvailable(exts) {
      return exts.reduce((acc, e) => (block.has(e) ? acc : acc + 1), 0);
    },
  };
}

// roster fake: getExtensions = todos; getRoutableExtensions = só os roteáveis informados.
function fakeRoster(all, routable) {
  return {
    getExtensions: () => new Set(all),
    getRoutableExtensions: () => new Set(routable),
  };
}

const snap = (queueName) => ({ queueName, counts: { availableMembers: 0, loggedMembers: 0, pausedMembers: 0, busyMembers: 0 } });

test("stream: conta só os roteáveis (membro pausado na fila NÃO entra)", () => {
  // roster tem 6666 (pausado na fila → fora dos roteáveis) e 6667 (roteável). Ambos IDLE em memória.
  const svc = new AgentAvailabilityService({
    agentStateService: fakeAgentState([]),
    queueRosterService: fakeRoster(["6666", "6667"], ["6667"]),
    log: noopLog,
  });
  const r = svc.computeAvailable(snap("100"), 0);
  assert.strictEqual(r.source, "stream");
  assert.strictEqual(r.available, 1);              // só 6667
  assert.match(r.reasoning, /routable=1/);
});

test("stream: roteável mas reprovado num portão em memória (DND) → não conta", () => {
  const svc = new AgentAvailabilityService({
    agentStateService: fakeAgentState(["6667"]),   // 6667 bloqueado (ex.: DND)
    queueRosterService: fakeRoster(["6666", "6667"], ["6667"]),
    log: noopLog,
  });
  const r = svc.computeAvailable(snap("100"), 0);
  assert.strictEqual(r.available, 0);              // roteável pela fila, mas bloqueado em memória
});

test("fallback snapshot inalterado quando roster vazio", () => {
  const svc = new AgentAvailabilityService({
    agentStateService: fakeAgentState([]),
    queueRosterService: fakeRoster([], []),         // roster vazio → cai no fallback
    log: noopLog,
  });
  const s = snap("100"); s.counts.availableMembers = 3;
  const r = svc.computeAvailable(s, 0);
  assert.strictEqual(r.source, "snapshot");
  assert.strictEqual(r.available, 3);
});
