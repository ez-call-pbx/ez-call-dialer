const { test } = require("node:test");
const assert = require("node:assert/strict");
const CallOriginatorService = require("../src/services/CallOriginatorService");

function makeService() {
  const calls = [];
  const amiClient = {
    newActionId: () => "dialer-ura-gen",
    originate: (params) => { calls.push(params); return Promise.resolve({ response: "Success", actionid: params.actionid, uniqueid: "1.1", reason: "4" }); },
  };
  const svc = new CallOriginatorService({ amiClient, defaultTimeoutMs: 35000, log: { info() {}, warn() {} } });
  return { svc, calls };
}

test("callIvr usa actionId pré-gerado quando fornecido", async () => {
  const { svc, calls } = makeService();
  const res = await svc.callIvr({ number: "34999", ivrContext: "ivr-1", actionId: "dialer-PRE" });
  assert.equal(calls[0].actionid, "dialer-PRE");
  assert.equal(res.actionId, "dialer-PRE");
});

test("callIvr gera actionId quando NÃO fornecido (comportamento atual)", async () => {
  const { svc, calls } = makeService();
  const res = await svc.callIvr({ number: "34999" });
  assert.equal(calls[0].actionid, "dialer-ura-gen");
  assert.equal(res.actionId, "dialer-ura-gen");
});
