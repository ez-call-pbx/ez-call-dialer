const test = require("node:test");
const assert = require("node:assert");
const SettingsRepository = require("../src/repositories/SettingsRepository");

const silentLog = { debug() {}, info() {}, warn() {}, error() {} };

// getDialerConfig lê via raw query cross-schema (sequelize.query), não pelo model — o
// settings vive no schema core (ezcall), não no schema do discador. Mock reflete isso.
function repoWith(rows) {
  return new SettingsRepository({
    models: { Setting: { sequelize: { query: async () => rows } } },
    log: silentLog,
  });
}

test("getDialerConfig mapeia rows e converte content vazio em null", async () => {
  const cfg = await repoWith([
    { name: "trunk_prefix", content: "55360120" },
    { name: "did", content: "  " },
  ]).getDialerConfig();
  assert.strictEqual(cfg.trunkPrefix, "55360120");
  assert.strictEqual(cfg.did, null);
});

test("getDialerConfig retorna defaults quando não há linhas", async () => {
  const cfg = await repoWith([]).getDialerConfig();
  assert.deepStrictEqual(cfg, { trunkPrefix: null, did: null, uraMinAnswerSec: 2, extensionContext: "EZSOFT" });
});

test("getDialerConfig lê extensionContext de pbx/extension_context", async () => {
  const cfg = await repoWith([{ name: "extension_context", content: "AGENTES-OUT" }]).getDialerConfig();
  assert.strictEqual(cfg.extensionContext, "AGENTES-OUT");
});

test("getDialerConfig extensionContext default EZSOFT quando vazio", async () => {
  const cfg = await repoWith([{ name: "extension_context", content: "  " }]).getDialerConfig();
  assert.strictEqual(cfg.extensionContext, "EZSOFT");
});

test("getDialerConfig parseia ura_min_answer_seconds", async () => {
  const cfg = await repoWith([
    { name: "trunk_prefix", content: "0" },
    { name: "ura_min_answer_seconds", content: "3" },
  ]).getDialerConfig();
  assert.strictEqual(cfg.uraMinAnswerSec, 3);
  assert.strictEqual(cfg.trunkPrefix, "0");
});

test("getDialerConfig default 2 quando ura_min_answer_seconds ausente", async () => {
  const cfg = await repoWith([{ name: "trunk_prefix", content: "0" }]).getDialerConfig();
  assert.strictEqual(cfg.uraMinAnswerSec, 2);
});

test("getDialerConfig default 2 quando ura_min_answer_seconds inválido/negativo", async () => {
  assert.strictEqual((await repoWith([{ name: "ura_min_answer_seconds", content: "abc" }]).getDialerConfig()).uraMinAnswerSec, 2);
  assert.strictEqual((await repoWith([{ name: "ura_min_answer_seconds", content: "-5" }]).getDialerConfig()).uraMinAnswerSec, 2);
});

test("getDialerConfig aceita 0 (desliga a regra)", async () => {
  const cfg = await repoWith([{ name: "ura_min_answer_seconds", content: "0" }]).getDialerConfig();
  assert.strictEqual(cfg.uraMinAnswerSec, 0);
});
