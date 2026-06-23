const { test } = require("node:test");
const assert = require("node:assert/strict");
const AgentStateService = require("../src/services/AgentStateService");

function makeService() {
  // redis: null — os métodos sob teste (markDialerCallEnded/isInWrapup/isAvailable/countAvailable)
  // não tocam o Redis; só o Map em memória + Date.now().
  return new AgentStateService({ redis: null, log: { info() {}, warn() {}, debug() {}, error() {} } });
}

test("isInWrapup: ramal recém call-ended está em wrap-up; expirado não", () => {
  const t = makeService();

  t.markDialerCallEnded("6666");
  assert.equal(t.isInWrapup("6666", 5000), true);

  // Simula timestamp no passado (10s atrás): wrap-up de 5s já expirou → false.
  t._callEndedAt.set("6666", Date.now() - 10000);
  assert.equal(t.isInWrapup("6666", 5000), false);
});

test("isInWrapup: wrapupMs=0 nunca conta como wrap-up, mesmo recém call-ended", () => {
  const t = makeService();
  t.markDialerCallEnded("6666");
  assert.equal(t.isInWrapup("6666", 0), false);
  assert.equal(t.isInWrapup("6666"), false); // default 0
});

test("countAvailable: IDLE sem wrap-up conta; mesmo ramal recém call-ended não conta", () => {
  const t = makeService();
  // Coloca o ramal como IDLE diretamente no Map de estados.
  t.states.set("6666", { state: "IDLE", since: new Date().toISOString(), raw: null });

  // Sem wrap-up: conta.
  assert.equal(t.countAvailable(["6666"], 5000), 1);

  // Recém call-ended: dentro da janela de wrap-up → não conta.
  t.markDialerCallEnded("6666");
  assert.equal(t.countAvailable(["6666"], 5000), 0);

  // Sem wrapupMs (default 0): wrap-up não se aplica → volta a contar.
  assert.equal(t.countAvailable(["6666"]), 1);
});
