// test/agentStateService.deviceState.test.js
const { test } = require("node:test");
const assert = require("node:assert");
const AgentStateService = require("../src/services/AgentStateService");

const noopLog = { info() {}, warn() {}, debug() {}, error() {} };
const fakeRedis = { async scanKeys() { return []; }, async mget() { return []; } };

function loggedIdle(svc, ext) {
  // força IDLE sem depender de hidratação
  svc.isReady = true;
  svc.handleAgentEvent("agent-login", { extension: ext });
}

test("sem deviceStateService injetado → comportamento atual (back-compat)", () => {
  const svc = new AgentStateService({ redis: fakeRedis, log: noopLog });
  loggedIdle(svc, "1001");
  assert.strictEqual(svc.isAvailable("1001"), true);
});

test("IDLE + device NOT_INUSE → disponível", () => {
  const device = { isFree: (e) => e === "1001" };
  const svc = new AgentStateService({ redis: fakeRedis, log: noopLog, deviceStateService: device });
  loggedIdle(svc, "1001");
  assert.strictEqual(svc.isAvailable("1001"), true);
});

test("IDLE mas device ocupado (isFree=false) → NÃO disponível", () => {
  const device = { isFree: () => false };
  const svc = new AgentStateService({ redis: fakeRedis, log: noopLog, deviceStateService: device });
  loggedIdle(svc, "1001");
  assert.strictEqual(svc.isAvailable("1001"), false);
});

test("device livre mas PAUSED → NÃO disponível (presença ainda manda)", () => {
  const device = { isFree: () => true };
  const svc = new AgentStateService({ redis: fakeRedis, log: noopLog, deviceStateService: device });
  svc.isReady = true;
  svc.handleAgentEvent("agent-login", { extension: "1001" });
  svc.handleAgentEvent("agent-pause", { extension: "1001" });
  assert.strictEqual(svc.isAvailable("1001"), false);
});

test("countAvailable respeita o device-state", () => {
  const device = { isFree: (e) => e !== "2002" }; // 2002 ocupado
  const svc = new AgentStateService({ redis: fakeRedis, log: noopLog, deviceStateService: device });
  loggedIdle(svc, "1001");
  loggedIdle(svc, "2002");
  assert.strictEqual(svc.countAvailable(["1001", "2002"]), 1);
});
