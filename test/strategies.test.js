const { test } = require("node:test");
const assert = require("node:assert/strict");
const PredictiveStrategy = require("../src/pipeline/strategies/PredictiveStrategy");
const AutomaticStrategy = require("../src/pipeline/strategies/AutomaticStrategy");
const UraStrategy = require("../src/pipeline/strategies/UraStrategy");
const { pickStrategy } = require("../src/pipeline/strategies");

test("PredictiveStrategy.run executa os steps injetados na ordem, com (tick, campaign)", async () => {
  const calls = [];
  const steps = [
    async (t, c) => { calls.push(["a", t, c]); },
    async (t, c) => { calls.push(["b", t, c]); },
  ];
  const strat = new PredictiveStrategy({ steps });
  const tick = { number: 1 };
  const campaign = { config: { id: 9 } };
  await strat.run(tick, campaign);

  assert.deepEqual(calls.map((x) => x[0]), ["a", "b"]); // ordem preservada
  assert.equal(calls[0][1], tick);     // recebe o tick
  assert.equal(calls[0][2], campaign); // recebe o campaign
});

test("pickStrategy('PREDICTIVE') devolve uma PredictiveStrategy", () => {
  const s = pickStrategy("PREDICTIVE");
  assert.ok(s instanceof PredictiveStrategy);
});

test("pickStrategy faz fallback p/ PredictiveStrategy em tipo não implementado (com warn)", () => {
  let warned = null;
  const log = { warn: (m) => { warned = m; } };
  const s = pickStrategy("FOO", log);
  assert.ok(s instanceof PredictiveStrategy);
  assert.match(warned, /FOO/);
});

test("AutomaticStrategy.run executa os steps injetados na ordem, com (tick, campaign)", async () => {
  const calls = [];
  const steps = [async (t, c) => calls.push("a"), async (t, c) => calls.push("b")];
  await new AutomaticStrategy({ steps }).run({ number: 1 }, { config: { id: 9 } });
  assert.deepEqual(calls, ["a", "b"]);
});

test("pickStrategy('AUTOMATIC') devolve uma AutomaticStrategy", () => {
  const s = pickStrategy("AUTOMATIC");
  assert.ok(s instanceof AutomaticStrategy);
});

test("UraStrategy.run executa os steps injetados na ordem", async () => {
  const calls = [];
  await new UraStrategy({ steps: [async () => calls.push("a"), async () => calls.push("b")] }).run({}, { config: { id: 1 } });
  assert.deepEqual(calls, ["a", "b"]);
});

test("pickStrategy('URA') devolve uma UraStrategy (e não mais fallback)", () => {
  const s = pickStrategy("URA");
  assert.ok(s instanceof UraStrategy);
});

test("pickStrategy de tipo desconhecido ainda faz fallback p/ PredictiveStrategy (com warn)", () => {
  let warned = null;
  const s = pickStrategy("FOO", { warn: (m) => (warned = m) });
  assert.ok(s instanceof PredictiveStrategy);
  assert.match(warned, /FOO/);
});
