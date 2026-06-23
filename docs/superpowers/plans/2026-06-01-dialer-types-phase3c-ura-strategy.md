# Fase 3c — UraStrategy (chamada para URA, máx. simultâneas + gate) — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: superpowers:subagent-driven-development (ou executing-plans). Steps em checkbox `- [ ]`.

**Goal:** Ligar o tipo **URA**: discar leads para uma URA via `callIvr`, limitando por `max_parallel_calls` (chamadas simultâneas) e com gate opcional por agentes disponíveis. Fecha o dialer nos 3 tipos.

**Architecture:** `UraStrategy` (mesma forma das outras). Reusa os steps de fila de leads (`04b`/`05`/`06`/`08`) e adiciona 2 steps próprios: `ura/availability` (pacing = `max_parallel − chamadas ativas`; gate opcional) e `ura/originate` (`callIvr` por lead, params vindos do `type_config`). `callIvr` ganha `actionId` pré-gerado (já tem `fireAndForget`). `CallTracker` ganha `countActive(campaignId)`. Registra `URA` no `pickStrategy`.

**Tech Stack:** Node 18, `node --test`. **Depende de:** 3a (strategies, repo expõe `dialerType`/`typeConfig`), 3b (callExtension actionId — mesmo padrão), Fase 1 (`type_config`), feature callIvr (homologada).

**Decisão de pacing (v1):** `toDial = max(0, max_parallel_calls − CallTracker.countActive(campaignId))`. **Item de validação no plano de testes:** confirmar que chamadas de URA chegam a `CLOSED` no tracker (não ficam presas em `HUNG_UP`); se ficarem, follow-up = regra URA `HUNG_UP→CLOSED` sem wrap-up.

> **Sem git** — "commit" vira **checkpoint**. Não rode `git`.

---

## File Structure

| Arquivo | Responsabilidade | Ação |
|---|---|---|
| `src/services/CallOriginatorService.js` | `callIvr` aceita `actionId` pré-gerado (mirror callExtension/callQueue) | Modify |
| `src/state/CallTracker.js` | `countActive(campaignId)` (tentativas não-CLOSED da campanha) | Modify |
| `src/pipeline/steps/ura/availability.js` | pacing `max_parallel − active` + gate opcional por agentes | Create |
| `src/pipeline/steps/ura/originate.js` | `callIvr` por lead (params do type_config) | Create |
| `src/pipeline/strategies/UraStrategy.js` | Compõe [ura-avail, 04b, 05, 06, ura-originate, 08] | Create |
| `src/pipeline/strategies/index.js` | Registrar `URA` → UraStrategy | Modify |
| `test/CallOriginatorService.callIvr-actionId.test.js` | Unit: callIvr actionId | Create |
| `test/CallTracker.countActive.test.js` | Unit: countActive | Create |
| `test/ura-steps.test.js` | Unit: ura availability + originate | Create |
| `test/strategies.test.js` | + casos URA | Modify |

---

## Task 1: `callIvr` aceita `actionId` pré-gerado (TDD)

**Files:** Modify `src/services/CallOriginatorService.js`; Create `test/CallOriginatorService.callIvr-actionId.test.js`.

- [ ] **Step 1: Teste que falha:**

```js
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
```

- [ ] **Step 2:** `npm test` → FAIL (callIvr ignora `actionId`).

- [ ] **Step 3:** em `src/services/CallOriginatorService.js`, no método `callIvr`:
  - na desestruturação dos params, trocar `..., timeoutMs, fireAndForget }` por `..., timeoutMs, actionId: providedActionId, fireAndForget }`;
  - trocar a linha `const actionId = this.amiClient.newActionId();` por:
```js
    const actionId = providedActionId || this.amiClient.newActionId();
```
  (Idêntico ao que `callExtension`/`callQueue` já fazem. Nada mais muda — `fireAndForget` e o resto seguem iguais.)

- [ ] **Step 4:** `npm test` → PASS (2 novos + todos anteriores).

- [ ] **Step 5: Checkpoint.**

---

## Task 2: `CallTracker.countActive(campaignId)` (TDD)

**Files:** Modify `src/state/CallTracker.js`; Create `test/CallTracker.countActive.test.js`.

- [ ] **Step 1: Teste que falha:**

```js
const { test } = require("node:test");
const assert = require("node:assert/strict");
const CallTracker = require("../src/state/CallTracker");

function makeTracker() {
  // CallTracker precisa de deps mínimas; log no-op. Sem start() (não precisa de timer p/ este teste).
  return new CallTracker({ log: { info() {}, warn() {}, debug() {}, error() {} }, retentionMs: 1000 });
}

test("countActive conta tentativas não-CLOSED da campanha", () => {
  const t = makeTracker();
  // injeta estados direto no Map interno (unit, sem AMI)
  t.attempts.set("a1", { attemptId: "a1", campaignId: 7, state: "ORIGINATED" });
  t.attempts.set("a2", { attemptId: "a2", campaignId: 7, state: "ANSWERED" });
  t.attempts.set("a3", { attemptId: "a3", campaignId: 7, state: "CLOSED" });
  t.attempts.set("a4", { attemptId: "a4", campaignId: 9, state: "ORIGINATED" });
  assert.equal(t.countActive(7), 2); // a1, a2 (a3 CLOSED não conta; a4 é outra campanha)
  assert.equal(t.countActive(9), 1);
  assert.equal(t.countActive(123), 0);
});
```

> Se o construtor do `CallTracker` exigir outras deps/forma diferente, ajuste o `makeTracker` (leia o constructor) — o foco do teste é só `countActive` + o Map `this.attempts`.

- [ ] **Step 2:** `npm test` → FAIL (`t.countActive is not a function`).

- [ ] **Step 3:** em `src/state/CallTracker.js`, adicionar o método logo ANTES de `snapshot()`:
```js
  /**
   * Quantas tentativas da campanha estão ATIVAS (estado != CLOSED).
   * Usado pelo pacing da URA (cap de chamadas simultâneas = max_parallel_calls).
   */
  countActive(campaignId) {
    let n = 0;
    for (const a of this.attempts.values()) {
      if (a.campaignId === campaignId && a.state !== "CLOSED") n++;
    }
    return n;
  }
```

- [ ] **Step 4:** `npm test` → PASS.

- [ ] **Step 5: Checkpoint.**

---

## Task 3: Steps da URA (TDD)

**Files:** Create `src/pipeline/steps/ura/availability.js`, `src/pipeline/steps/ura/originate.js`; Create `test/ura-steps.test.js`.

- [ ] **Step 1: Testes que falham:**

```js
const { test } = require("node:test");
const assert = require("node:assert/strict");
const uraAvailability = require("../src/pipeline/steps/ura/availability");
const uraOriginate = require("../src/pipeline/steps/ura/originate");
const noopLog = { info() {}, warn() {}, error() {} };

test("ura-availability: toDial = maxParallel - ativas (sem gate)", async () => {
  const tick = { deps: { log: noopLog, callTracker: { countActive: () => 3 } } };
  const campaign = { config: { id: 7, settings: { maxParallelCalls: 10 }, typeConfig: {} } };
  await uraAvailability(tick, campaign);
  assert.equal(campaign.pacing.toDial, 7); // 10 - 3
  assert.equal(campaign.availability.active, 3);
  assert.equal(campaign.availability.source, "ura");
});

test("ura-availability: gate ON fecha quando livres < min", async () => {
  const tick = { deps: { log: noopLog, callTracker: { countActive: () => 0 },
    campaignRepository: { getActiveAgentExtensions: async () => ["200", "201"] },
    agentStateService: { isAvailable: () => false } } }; // 0 livres
  const campaign = { config: { id: 7, settings: { maxParallelCalls: 10, minAvailableAgents: 1 }, typeConfig: { require_agents: true } } };
  await uraAvailability(tick, campaign);
  assert.equal(campaign.pacing.toDial, 0);
  assert.equal(campaign.availability.gateClosed, true);
});

test("ura-availability: sem maxParallel → toDial 0", async () => {
  const tick = { deps: { log: noopLog, callTracker: { countActive: () => 0 } } };
  const campaign = { config: { id: 7, settings: {}, typeConfig: {} } };
  await uraAvailability(tick, campaign);
  assert.equal(campaign.pacing.toDial, 0);
});

test("ura-originate: callIvr por lead com params do type_config + write-ahead", async () => {
  const ivrCalls = [], attempts = [];
  const tick = { deps: { log: noopLog, dryRun: false, amiClient: { newActionId: () => "dialer-u" },
    callAttemptRepository: { createAttempt: async (a) => { attempts.push(a); return { id: 9 }; } },
    callTracker: { register() {} }, callOriginator: { callIvr: (p) => ivrCalls.push(p) } } };
  const campaign = {
    config: { id: 7, typeConfig: { ivr_id: 1, trunk_prefix: "55360120", did: "32187099" } },
    numbers: [{ leadId: 1, number: "34999", phoneId: 5, dialQueueId: 2 }],
  };
  await uraOriginate(tick, campaign);
  assert.equal(ivrCalls[0].number, "34999");
  assert.equal(ivrCalls[0].ivrContext, "ivr-1");
  assert.equal(ivrCalls[0].trunkPrefix, "55360120");
  assert.equal(ivrCalls[0].did, "32187099");
  assert.equal(ivrCalls[0].fireAndForget, true);
  assert.equal(ivrCalls[0].actionId, "dialer-u");
  assert.equal(campaign.originateResults[0].status, "ORIGINATED");
});
```

- [ ] **Step 2:** `npm test` → FAIL (módulos não existem).

- [ ] **Step 3: Criar `src/pipeline/steps/ura/availability.js`:**

```js
/**
 * Step (URA) — pacing por chamadas SIMULTÂNEAS + gate opcional por agentes.
 *
 * toDial = max(0, max_parallel_calls − chamadas ativas da campanha) [CallTracker.countActive].
 * Gate (type_config.require_agents): se ligado, só disca quando houver ≥ min_available_agents
 * agentes IDLE (reusa o roster de dialer_campaign_agents). Sem max_parallel_calls → não disca.
 * Não há "fila do Asterisk" nem snapshot — escreve campaign.availability/pacing direto.
 */
async function uraAvailability(tick, campaign) {
  const { log, campaignRepository, agentStateService, callTracker } = tick.deps;
  const cfg = campaign.config;
  const tc = cfg.typeConfig || {};
  const maxParallel =
    cfg.settings && cfg.settings.maxParallelCalls != null ? cfg.settings.maxParallelCalls : null;

  let gateClosed = false;
  let availableAgents = null;
  if (tc.require_agents) {
    const exts = await campaignRepository.getActiveAgentExtensions(cfg.id);
    availableAgents = exts.filter((e) => agentStateService.isAvailable(e)).length;
    const minAgents = (cfg.settings && cfg.settings.minAvailableAgents) || 1;
    gateClosed = availableAgents < minAgents;
  }

  const active = callTracker ? callTracker.countActive(cfg.id) : 0;

  let toDial = 0;
  if (maxParallel == null) {
    log.warn(`[ura:avail] campanha=${cfg.id} sem max_parallel_calls — toDial=0 (configure o limite de simultâneas)`);
  } else if (gateClosed) {
    log.info(`[ura:avail] campanha=${cfg.id} gate FECHADO (livres=${availableAgents}<min) — toDial=0`);
  } else {
    toDial = Math.max(0, maxParallel - active);
  }

  campaign.availability = {
    available: maxParallel || 0,
    active,
    gateClosed,
    availableAgents,
    source: tc.require_agents ? "ura-gated" : "ura",
  };
  campaign.pacing = {
    toDial,
    formula: `ura: maxParallel=${maxParallel} - active=${active}${gateClosed ? " [gate CLOSED]" : ""} → toDial=${toDial}`,
  };

  log.info(`[ura:avail] campanha=${cfg.id} → ${campaign.pacing.formula}`);
  return campaign;
}

module.exports = uraAvailability;
```

- [ ] **Step 4: Criar `src/pipeline/steps/ura/originate.js`:**

```js
/**
 * Step (URA) — origina 1 callIvr por lead claimado (disca o externo → cai na URA).
 *
 * Params vêm do type_config: ivr_id → ivrContext "ivr-<id>" (callIvr default ivr-1/s),
 * trunk_prefix e did. Sem agente/marcador — write-ahead do attempt (sem extension) +
 * CallTracker + fireAndForget. Mesmo shape de originateResults dos outros steps de originate.
 */
async function uraOriginate(tick, campaign) {
  const { log, amiClient, dryRun, callTracker, callAttemptRepository, callOriginator } = tick.deps;
  campaign.originateResults = [];

  const numbers = campaign.numbers || [];
  if (numbers.length === 0) return campaign;

  const cfg = campaign.config;
  const tc = cfg.typeConfig || {};
  const ivrContext = tc.ivr_id != null ? `ivr-${tc.ivr_id}` : undefined; // undefined → callIvr usa "ivr-1"
  const trunkPrefix = tc.trunk_prefix || undefined;
  const did = tc.did || undefined;
  const campaignId = cfg.id;

  for (const item of numbers) {
    const { leadId, number, phoneId, dialQueueId } = item;
    const actionId = amiClient.newActionId();

    if (dryRun) {
      if (callTracker) callTracker.register({ actionId, campaignId, leadId, number, phoneId });
      log.info(`[ura:originate] [DRY-RUN] ivr=${ivrContext || "ivr-1"} number=${number} actionId=${actionId}`);
      campaign.originateResults.push({ leadId, number, phoneId, dialQueueId, actionId, status: "DRY_RUN" });
      continue;
    }

    try {
      let attemptId = null;
      if (callAttemptRepository) {
        const attempt = await callAttemptRepository.createAttempt({
          campaignId, leadId, phoneId, dialQueueId, number, actionId,
        });
        attemptId = Number(attempt.id);
      }
      if (callTracker) {
        callTracker.register({ actionId, campaignId, leadId, number, phoneId, attemptId, dialQueueId });
      }
      callOriginator.callIvr({ number, ivrContext, trunkPrefix, did, actionId, fireAndForget: true });

      log.info(`[ura:originate] ivr=${ivrContext || "ivr-1"} number=${number} actionId=${actionId} attempt=${attemptId}`);
      campaign.originateResults.push({ leadId, number, phoneId, dialQueueId, actionId, attemptId, status: "ORIGINATED" });
    } catch (err) {
      log.error(`[ura:originate] ERRO number=${number}: ${err.message}`);
      campaign.originateResults.push({ leadId, number, phoneId, dialQueueId, actionId, status: "ERROR", error: err.message });
    }
  }

  return campaign;
}

module.exports = uraOriginate;
```

- [ ] **Step 5:** `npm test` → PASS (4 novos + anteriores).

- [ ] **Step 6: Checkpoint.**

---

## Task 4: `UraStrategy` + registrar URA (TDD)

**Files:** Create `src/pipeline/strategies/UraStrategy.js`; Modify `src/pipeline/strategies/index.js`; Modify `test/strategies.test.js`.

- [ ] **Step 1:** adicionar ao FIM de `test/strategies.test.js` (e `const UraStrategy = require("../src/pipeline/strategies/UraStrategy");` perto do topo, junto aos outros requires de strategy):

```js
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
```
(A `strategies.test.js` já importa `PredictiveStrategy`, `AutomaticStrategy` e `{ pickStrategy }` — reutilize; o caso antigo "pickStrategy('URA') → fallback" deve ser REMOVIDO/atualizado, pois agora URA tem strategy.)

- [ ] **Step 2:** `npm test` → FAIL (UraStrategy não existe / `pickStrategy('URA')` devolve predictive).

- [ ] **Step 3: Criar `src/pipeline/strategies/UraStrategy.js`:**

```js
/**
 * UraStrategy — discagem para URA/IVR (sem agente obrigatório), cap por simultâneas.
 *
 * Reusa a fila de LEADS (04b/05/06/08) e troca disponibilidade (ura/availability:
 * pacing por max_parallel − ativas + gate opcional) e originate (ura/originate: callIvr).
 * Mesmo contrato de `campaign` das outras strategies.
 */
const uraAvailability = require("../steps/ura/availability");
const refillDialQueue = require("../steps/04b-refill-dial-queue");
const pickNumbers = require("../steps/05-pick-numbers");
const markAsDialing = require("../steps/06-mark-as-dialing");
const uraOriginate = require("../steps/ura/originate");
const trackPending = require("../steps/08-track-pending");

const DEFAULT_STEPS = [
  uraAvailability,
  refillDialQueue,
  pickNumbers,
  markAsDialing,
  uraOriginate,
  trackPending,
];

class UraStrategy {
  constructor({ steps = DEFAULT_STEPS } = {}) {
    this.steps = steps;
  }

  async run(tick, campaign) {
    for (const step of this.steps) {
      await step(tick, campaign);
    }
    return campaign;
  }
}

module.exports = UraStrategy;
```

- [ ] **Step 4: Substituir `src/pipeline/strategies/index.js` por:**

```js
/**
 * Registry de estratégias de discagem por `dialer_type`. 3 tipos: PREDICTIVE | AUTOMATIC | URA.
 */
const PredictiveStrategy = require("./PredictiveStrategy");
const AutomaticStrategy = require("./AutomaticStrategy");
const UraStrategy = require("./UraStrategy");

const predictive = new PredictiveStrategy();
const automatic = new AutomaticStrategy();
const ura = new UraStrategy();

function pickStrategy(dialerType, log) {
  switch (dialerType) {
    case "PREDICTIVE":
      return predictive;
    case "AUTOMATIC":
      return automatic;
    case "URA":
      return ura;
    default:
      if (dialerType && !["PREDICTIVE", "AUTOMATIC", "URA"].includes(dialerType)) {
        log?.warn?.(
          `[strategy] dialer_type '${dialerType}' não reconhecido — usando PredictiveStrategy (fallback)`
        );
      }
      return predictive;
  }
}

module.exports = { pickStrategy, PredictiveStrategy, AutomaticStrategy, UraStrategy };
```

- [ ] **Step 5:** Run:
```bash
cd /Users/carlos/root/ezcall/versions/producao/v2/ez-call-dialer
npm test
node -e "require('./src/pipeline/strategies'); require('./src/pipeline/strategies/UraStrategy'); console.log('OK 3 strategies')"
```
Expected: tudo verde + `OK 3 strategies`.

- [ ] **Step 6: Checkpoint.** Dialer completo nos 3 tipos no runtime.

---

## Task 5: Validação ao vivo → CONSOLIDADA no plano de testes

A validação ao vivo da URA (campanha URA + leads → telefone toca → ouve a URA; CDR; e o **item crítico**: chamadas de URA chegam a CLOSED no CallTracker, senão o cap de simultâneas trava) fica concentrada no **plano de testes consolidado** (próximo passo do projeto), junto com Preditivo/Automático.

---

## Self-Review (autor)

**Spec coverage (visão §5 URA):** callIvr 1 lead/call → Tasks 3/4 ✅; pacing max_parallel (simultâneas via countActive) → Tasks 2/3 ✅; gate opcional por agentes disponíveis → Task 3 ✅; params (ivr/trunk_prefix/did) do type_config → Task 3 ✅; reuso fila de leads → Task 4 ✅; registrar URA → Task 4 ✅; callIvr actionId p/ write-ahead → Task 1 ✅.

**Placeholder scan:** sem TBD; código completo; comandos com saída esperada. Risco conhecido (fecho da URA no tracker) explicitamente flagado p/ o plano de testes — não é placeholder.

**Type/identifier consistency:** `countActive(campaignId)` (tracker↔step↔teste); `callIvr({...actionId})` (service↔step↔teste); `typeConfig.{ivr_id,trunk_prefix,did,require_agents}` (consumido em ura steps, produzido pela repo na 3a); `pickStrategy('URA')→UraStrategy` (registry↔teste); `UraStrategy({steps})` mesma forma das irmãs.
