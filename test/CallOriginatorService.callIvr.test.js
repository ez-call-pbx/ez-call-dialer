const { test } = require("node:test");
const assert = require("node:assert/strict");
const CallOriginatorService = require("../src/services/CallOriginatorService");

// Cria o service com um amiClient falso que apenas registra o que foi enviado.
// `extra` é mesclado no construtor (ex.: { defaultDid: "32187099" }).
function makeService(originateImpl, extra = {}) {
  const calls = [];
  const amiClient = {
    newActionId: () => "dialer-test-1",
    originate: (params, timeoutMs) => {
      calls.push({ params, timeoutMs });
      if (originateImpl) return originateImpl(params);
      return Promise.resolve({
        response: "Success",
        actionid: params.actionid,
        uniqueid: "1.1",
        reason: "4",
      });
    },
  };
  const log = { info() {}, warn() {} };
  const svc = new CallOriginatorService({ amiClient, defaultTimeoutMs: 35000, log, ...extra });
  return { svc, calls };
}

test("callIvr monta Originate com canal direto no tronco (1 CDR) e callerid '<number> <number>'", async () => {
  const { svc, calls } = makeService();
  const res = await svc.callIvr({ number: "34991922846" });

  assert.equal(calls.length, 1);
  const { params, timeoutMs } = calls[0];
  assert.equal(params.channel, "SIP/TARIFADOR/34991922846"); // canal único → 1 CDR (não Local de 2 pernas)
  assert.equal(params.context, "ivr-1");
  assert.equal(params.exten, "s");
  assert.equal(params.priority, 1);
  assert.equal(params.callerid, "34991922846 <34991922846>");
  assert.equal(params.timeout, 30000);
  assert.equal(params.actionid, "dialer-test-1");
  assert.equal(timeoutMs, 35000); // AMI promise timeout (defaultTimeoutMs) >= timeout do Originate

  assert.deepEqual(res, {
    actionId: "dialer-test-1",
    response: "Success",
    reason: "4",
    uniqueid: "1.1",
  });
});

test("callIvr respeita overrides (ivrContext/ivrExten/trunk/callerId/timeoutMs)", async () => {
  const { svc, calls } = makeService();
  await svc.callIvr({
    number: "555",
    ivrContext: "ivr-9",
    ivrExten: "start",
    trunk: "PJSIP/MEUTRONCO",
    callerId: "Campanha <URA_9>",
    timeoutMs: 0,
  });

  const { params } = calls[0];
  assert.equal(params.channel, "PJSIP/MEUTRONCO/555");
  assert.equal(params.context, "ivr-9");
  assert.equal(params.exten, "start");
  assert.equal(params.callerid, "Campanha <URA_9>");
  assert.equal(params.timeout, 0); // nullish: 0 explícito é preservado (ilimitado)
});

test("callIvr aplica trunkPrefix no canal mas mantém o número real no CallerID/src", async () => {
  const { svc, calls } = makeService();
  // prefixo que o dialplan (encaminhamento-local _349XXXXXXXX) põe antes do número
  await svc.callIvr({ number: "34991922846", trunkPrefix: "55360120" });

  const { params } = calls[0];
  assert.equal(params.channel, "SIP/TARIFADOR/5536012034991922846"); // tronco/<prefixo><número> → operadora completa a ligada
  assert.equal(params.callerid, "34991922846 <34991922846>");        // CallerID = número REAL → cdr.src = número real
});

test("callIvr exige number", async () => {
  const { svc } = makeService();
  await assert.rejects(() => svc.callIvr({}), /number é obrigatório/);
});

test("callIvr fireAndForget retorna Pending sem aguardar", async () => {
  const { svc, calls } = makeService(() => new Promise(() => {})); // nunca resolve
  const res = await svc.callIvr({ number: "777", fireAndForget: true });
  assert.deepEqual(res, {
    actionId: "dialer-test-1",
    response: "Pending",
    reason: null,
    uniqueid: null,
  });
  assert.equal(calls.length, 1); // disparou mesmo sem aguardar
});

test("callIvr sem did NÃO adiciona variable (comportamento atual preservado)", async () => {
  const { svc, calls } = makeService();
  await svc.callIvr({ number: "34991922846" });
  assert.equal(calls[0].params.variable, undefined);
});

test("callIvr com did carimba Variable CDR(did) e NÃO altera o callerid/src", async () => {
  const { svc, calls } = makeService();
  await svc.callIvr({ number: "34991922846", did: "32187099" });
  const { params } = calls[0];
  assert.deepEqual(params.variable, { "CDR(did)": "32187099" }); // serializa p/ "Variable: CDR(did)=32187099"
  assert.equal(params.callerid, "34991922846 <34991922846>");    // did NÃO entra no CallerID → src segue real
});

test("callIvr usa defaultDid do service quando did não é passado", async () => {
  const { svc, calls } = makeService(null, { defaultDid: "32187099" });
  await svc.callIvr({ number: "34991922846" });
  assert.deepEqual(calls[0].params.variable, { "CDR(did)": "32187099" });
});

test("did por chamada sobrescreve o defaultDid do service", async () => {
  const { svc, calls } = makeService(null, { defaultDid: "32187099" });
  await svc.callIvr({ number: "34991922846", did: "999" });
  assert.deepEqual(calls[0].params.variable, { "CDR(did)": "999" });
});
