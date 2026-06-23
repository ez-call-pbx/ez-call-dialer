const { test } = require("node:test");
const assert = require("node:assert/strict");
const CallOriginatorService = require("../src/services/CallOriginatorService");

function makeService(originateImpl) {
  const calls = [];
  const amiClient = {
    newActionId: () => "dialer-ext-1",
    originate: (params, timeoutMs) => {
      calls.push({ params, timeoutMs });
      if (originateImpl) return originateImpl(params);
      return Promise.resolve({ response: "Success", actionid: params.actionid, uniqueid: "1.1", reason: "4" });
    },
  };
  const svc = new CallOriginatorService({ amiClient, defaultTimeoutMs: 35000, log: { info() {}, warn() {} } });
  return { svc, calls };
}

test("callExtension usa actionId pré-gerado e o envia no Originate", async () => {
  const { svc, calls } = makeService();
  const res = await svc.callExtension({ extension: "200", number: "555", context: "from-internal", actionId: "dialer-X" });
  assert.equal(calls[0].params.actionid, "dialer-X");
  assert.equal(calls[0].params.channel, "SIP/200");
  assert.equal(calls[0].params.exten, "555");
  assert.equal(res.actionId, "dialer-X");
});

test("callExtension fireAndForget retorna Pending sem aguardar", async () => {
  const { svc, calls } = makeService(() => new Promise(() => {}));
  const res = await svc.callExtension({ extension: "200", number: "555", context: "from-internal", fireAndForget: true });
  assert.deepEqual(res, { actionId: "dialer-ext-1", response: "Pending", reason: null, uniqueid: null });
  assert.equal(calls.length, 1);
});

test("callExtension sem actionId/fireAndForget (rota HTTP) aguarda e devolve summarize", async () => {
  const { svc } = makeService();
  const res = await svc.callExtension({ extension: "200", number: "555", context: "from-internal", callerName: "Carlos" });
  assert.equal(res.response, "Success");
  assert.equal(res.actionId, "dialer-ext-1");
});
