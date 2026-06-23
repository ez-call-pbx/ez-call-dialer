// test/deviceStateService.test.js
const { test } = require("node:test");
const assert = require("node:assert");
const DeviceStateService = require("../src/services/DeviceStateService");

const noopLog = { info() {}, warn() {}, debug() {}, error() {}, child() { return noopLog; } };

function makeRedis(keysValues = {}) {
  return {
    async scanKeys(pattern) {
      // pattern: "app:Device:State:*"
      return Object.keys(keysValues);
    },
    async mget(keys) {
      return keys.map((k) => keysValues[k]);
    },
  };
}

test("hydrate popula o map fazendo JSON.parse do valor JSON-encodado", async () => {
  const redis = makeRedis({
    "app:Device:State:1001": '"NOT_INUSE"',
    "app:Device:State:8888": '"UNAVAILABLE"',
  });
  const svc = new DeviceStateService({ redis, log: noopLog });
  await svc.hydrate();
  assert.strictEqual(svc.getDeviceState("1001"), "NOT_INUSE");
  assert.strictEqual(svc.getDeviceState("8888"), "UNAVAILABLE");
});

test("isFree: NOT_INUSE → true; INUSE/BUSY/RINGING/UNAVAILABLE → false", async () => {
  const svc = new DeviceStateService({ redis: makeRedis(), log: noopLog });
  svc.handleDeviceStateChange({ extension: "1", state: "NOT_INUSE" });
  svc.handleDeviceStateChange({ extension: "2", state: "INUSE" });
  svc.handleDeviceStateChange({ extension: "3", state: "BUSY" });
  svc.handleDeviceStateChange({ extension: "4", state: "RINGING" });
  svc.handleDeviceStateChange({ extension: "5", state: "UNAVAILABLE" });
  assert.strictEqual(svc.isFree("1"), true);
  assert.strictEqual(svc.isFree("2"), false);
  assert.strictEqual(svc.isFree("3"), false);
  assert.strictEqual(svc.isFree("4"), false);
  assert.strictEqual(svc.isFree("5"), false);
});

test("isFree: chave ausente → fail-open (true)", async () => {
  const svc = new DeviceStateService({ redis: makeRedis(), log: noopLog });
  assert.strictEqual(svc.isFree("9999"), true);
});

test("handleDeviceStateChange ignora payload sem extension", async () => {
  const svc = new DeviceStateService({ redis: makeRedis(), log: noopLog });
  svc.handleDeviceStateChange({ state: "INUSE" });
  assert.deepStrictEqual(svc.snapshot(), { total: 0, byState: {} });
});

test("extractExt do nome da chave (app:Device:State:1001 → 1001)", async () => {
  const redis = makeRedis({ "app:Device:State:1001": '"INUSE"' });
  const svc = new DeviceStateService({ redis, log: noopLog });
  await svc.hydrate();
  assert.strictEqual(svc.getDeviceState("1001"), "INUSE");
});
