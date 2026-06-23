const { test } = require("node:test");
const assert = require("node:assert/strict");
const StreamListener = require("../src/listeners/StreamListener");

function makeListener() {
  const received = [];
  const sl = new StreamListener({
    redis: null, // _handleMessage não usa redis
    log: { info() {}, warn() {}, debug() {}, error() {} },
    callTracker: { handleAmiEvent(e) { received.push(e); } },
  });
  return { sl, received };
}

function msg(event) {
  return { id: "1-0", message: { linkedid: event.linkedid, payload: JSON.stringify(event), ts: "t" } };
}

test("BridgeEnter é encaminhado ao callTracker (necessário p/ ANSWERED do callExtension)", async () => {
  const { sl, received } = makeListener();
  await sl._handleMessage(msg({ event: "BridgeEnter", linkedid: "L1", channel: "SIP/6666-00000d62" }));
  assert.equal(received.length, 1);
  assert.equal(received[0].event, "BridgeEnter");
});

test("AgentConnect (fila) continua encaminhado", async () => {
  const { sl, received } = makeListener();
  await sl._handleMessage(msg({ event: "AgentConnect", linkedid: "L2", channel: "SIP/6666-0001" }));
  assert.equal(received.length, 1);
  assert.equal(received[0].event, "AgentConnect");
});
