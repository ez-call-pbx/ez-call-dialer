// test/AgentStateService.dnd.test.js
const { test } = require("node:test");
const assert = require("node:assert");
const AgentStateService = require("../src/services/AgentStateService");

const noopLog = { info() {}, warn() {}, debug() {}, error() {} };
const fakeRedis = { async scanKeys() { return []; }, async mget() { return []; } };

function loggedIdle(svc, ext) {
  svc.isReady = true;
  svc.handleAgentEvent("agent-login", { extension: ext });
}

test("sem dndStateService → comportamento atual (back-compat)", () => {
  const svc = new AgentStateService({ redis: fakeRedis, log: noopLog });
  loggedIdle(svc, "6666");
  assert.strictEqual(svc.isAvailable("6666"), true);
});

test("IDLE + device livre + DND (isBlocking=true) → NÃO disponível", () => {
  const device = { isFree: () => true };
  const dnd = { isBlocking: (e) => e === "6666" };
  const svc = new AgentStateService({ redis: fakeRedis, log: noopLog, deviceStateService: device, dndStateService: dnd });
  loggedIdle(svc, "6666");
  assert.strictEqual(svc.isAvailable("6666"), false);
});

test("IDLE + device livre + sem DND (isBlocking=false) → disponível", () => {
  const device = { isFree: () => true };
  const dnd = { isBlocking: () => false };
  const svc = new AgentStateService({ redis: fakeRedis, log: noopLog, deviceStateService: device, dndStateService: dnd });
  loggedIdle(svc, "6666");
  assert.strictEqual(svc.isAvailable("6666"), true);
});
