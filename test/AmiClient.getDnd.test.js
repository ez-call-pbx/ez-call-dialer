// test/AmiClient.getDnd.test.js
const { test } = require("node:test");
const assert = require("node:assert");
const { EventEmitter } = require("node:events");
const AmiClient = require("../src/clients/AmiClient");

const noopLog = { info() {}, warn() {}, debug() {}, error() {} };

// Fake do manager asterisk-manager: EventEmitter + action(). Simula o Asterisk
// emitindo dbgetresponse correlacionado pelo actionid (chave existe) ou erro (não existe).
function makeClient(behavior) {
  const client = new AmiClient({ actionIdPrefix: "dialer-test-" }, noopLog);
  const ami = new EventEmitter();
  ami.action = (action, cb) => behavior(action, cb, ami);
  client.ami = ami;
  return client;
}

test("getDnd: chave existe → resolve o valor (via evento dbgetresponse)", async () => {
  const client = makeClient((action, cb, ami) => {
    cb(null); // Response: Success
    ami.emit("dbgetresponse", { actionid: action.actionid, val: "DEVICE" });
  });
  const val = await client.getDnd("6666");
  assert.strictEqual(val, "DEVICE");
});

test("getDnd: chave não existe → resolve null (erro 'not found' não é falha)", async () => {
  const client = makeClient((action, cb) => {
    cb(new Error("Database entry not found"));
  });
  const val = await client.getDnd("6666");
  assert.strictEqual(val, null);
});

test("getDnd: erro real de AMI → reject", async () => {
  const client = makeClient((action, cb) => {
    cb(new Error("Connection reset by peer"));
  });
  await assert.rejects(() => client.getDnd("6666"), /Connection reset/);
});

test("getDnd: sem dbgetresponse → reject por timeout", async () => {
  const client = makeClient((action, cb) => {
    cb(null); // Response: Success, mas NUNCA emite dbgetresponse
  });
  // O timer de timeout do getDnd é unref()'d, então segura-se o event loop com um
  // timer ref'd durante a espera, senão o processo "resolve" antes do timeout disparar.
  const keepAlive = setTimeout(() => {}, 200);
  try {
    await assert.rejects(() => client.getDnd("6666", 50), /timeout/i);
  } finally {
    clearTimeout(keepAlive);
  }
});
