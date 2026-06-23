// test/deviceStateListener.test.js
const { test } = require("node:test");
const assert = require("node:assert");
const DeviceStateListener = require("../src/listeners/DeviceStateListener");

const noopLog = { info() {}, warn() {}, debug() {}, error() {} };

test("subscribe no canal e delega payload {extension,state} ao service", async () => {
  let subscribedChannel = null;
  let cb = null;
  const redis = {
    async subscribe(channel, handler) { subscribedChannel = channel; cb = handler; },
  };
  const received = [];
  const service = { handleDeviceStateChange: (c) => received.push(c) };
  const listener = new DeviceStateListener({
    redis, deviceStateService: service, channel: "device-state-change", log: noopLog,
  });
  await listener.start();
  assert.strictEqual(subscribedChannel, "device-state-change");

  cb('{"extension":"1001","state":"INUSE"}');
  assert.deepStrictEqual(received, [{ extension: "1001", state: "INUSE" }]);
});

test("payload inválido (JSON quebrado) não derruba o listener", async () => {
  let cb = null;
  const redis = { async subscribe(_c, handler) { cb = handler; } };
  const received = [];
  const listener = new DeviceStateListener({
    redis, deviceStateService: { handleDeviceStateChange: (c) => received.push(c) },
    channel: "device-state-change", log: noopLog,
  });
  await listener.start();
  cb("nao-e-json");
  assert.deepStrictEqual(received, []);
});
