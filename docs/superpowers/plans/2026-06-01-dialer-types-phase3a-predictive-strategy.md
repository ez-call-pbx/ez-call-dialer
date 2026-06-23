# Fase 3a — Refactor para Strategy (PredictiveStrategy, sem mudar comportamento) — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Extrair o loop por-campanha do pipeline para uma `PredictiveStrategy` selecionada por `dialer_type`, **sem alterar comportamento** — preparando o terreno para `AutomaticStrategy`/`UraStrategy` (3b/3c).

**Architecture:** Hoje `DialerPipeline.runTick()` roda, por campanha, um array fixo de 8 steps (02→08). Movemos esse array para `PredictiveStrategy.run(tick, campaign)` e introduzimos `pickStrategy(dialer_type)` que hoje devolve sempre `PredictiveStrategy` (fallback com warn para tipos ainda não implementados). O `CampaignRepository` passa a expor `dialerType`/`typeConfig`. Steps individuais NÃO mudam. Como todas as campanhas atuais são `PREDICTIVE` (migration 0005), o comportamento é idêntico.

**Tech Stack:** Node 18, Sequelize 6, `node --test` (runner já existente no serviço).

**Visão:** [docs/superpowers/specs/2026-06-01-dialer-types-vision.md](../specs/2026-06-01-dialer-types-vision.md) §5 (pipeline Strategy). **Depende de:** Fase 1 (coluna `type_config` já criada).

> **Sem git neste workspace** — "commit" vira **checkpoint** (sem git). Não rode `git`.

> **Status (2026-06-01):** Tasks 1-3 **implementadas + revisadas** (invariante de não-regressão ✅ verificado; `14/14` testes verdes; review consolidada = ready). **Pendente: Task 4 — não-regressão AO VIVO** (usuário roda um tick de campanha PREDICTIVE e confirma comportamento idêntico).

---

## File Structure

| Arquivo | Responsabilidade | Ação |
|---|---|---|
| `src/models/CampaignSettings.js` | Expor a coluna `type_config` (nova) ao Sequelize | Modify |
| `src/repositories/CampaignRepository.js` | Mapear `dialerType` + `typeConfig` no objeto de campanha | Modify |
| `src/pipeline/strategies/PredictiveStrategy.js` | Roda os 8 steps por-campanha (02→08) — fluxo atual | Create |
| `src/pipeline/strategies/index.js` | `pickStrategy(dialerType)` — registry por tipo | Create |
| `src/pipeline/DialerPipeline.js` | Delegar o loop por-campanha à strategy escolhida | Modify |
| `test/CampaignRepository.mapping.test.js` | Unit: mapeamento expõe dialerType/typeConfig | Create |
| `test/strategies.test.js` | Unit: pickStrategy + PredictiveStrategy roda steps em ordem | Create |

**Invariante de não-regressão:** após o refactor, um tick de campanha `PREDICTIVE` deve produzir exatamente os mesmos `campaign.snapshot/availability/pacing/numbers/originateResults/refill` e o mesmo `campaignResults[]` de hoje.

---

## Task 1: Expor `dialer_type` + `type_config` no model e na repo (TDD)

**Files:**
- Modify: `src/models/CampaignSettings.js`
- Modify: `src/repositories/CampaignRepository.js`
- Create: `test/CampaignRepository.mapping.test.js`

- [ ] **Step 1: Escrever o teste que falha**

Criar `test/CampaignRepository.mapping.test.js`:

```js
const { test } = require("node:test");
const assert = require("node:assert/strict");
const CampaignRepository = require("../src/repositories/CampaignRepository");

// Model falso: findAll devolve 1 campanha com settings, no shape do Sequelize.
function makeRepo(settingsOverrides = {}) {
  const fakeCampaign = {
    id: 7,
    name: "Camp X",
    queue_name: "100",
    settings: {
      aggressiveness_level: "1.50",
      max_attempts_per_phone: 3,
      call_timeout_seconds: 30,
      min_available_agents: 1,
      max_parallel_calls: null,
      pause_all_queues: 1,
      dialer_type: "PREDICTIVE",
      type_config: null,
      ...settingsOverrides,
    },
  };
  const models = {
    Campaign: { findAll: async () => [fakeCampaign] },
    CampaignSettings: {},
  };
  const log = { debug() {}, info() {}, warn() {} };
  return new CampaignRepository({ models, log });
}

test("findActive expõe dialerType e typeConfig no objeto mapeado", async () => {
  const repo = makeRepo();
  const [c] = await repo.findActive();
  assert.equal(c.dialerType, "PREDICTIVE");
  assert.equal(c.typeConfig, null);
});

test("typeConfig vem parseado quando presente; dialerType reflete o tipo", async () => {
  const repo = makeRepo({
    dialer_type: "URA",
    type_config: { ivr_id: 1, trunk_prefix: "55360120" },
  });
  const [c] = await repo.findActive();
  assert.equal(c.dialerType, "URA");
  assert.deepEqual(c.typeConfig, { ivr_id: 1, trunk_prefix: "55360120" });
});
```

- [ ] **Step 2: Rodar e ver falhar**

Run: `cd /Users/carlos/root/ezcall/versions/producao/v2/ez-call-dialer && npm test`
Expected: FAIL — `c.dialerType` é `undefined` (a repo ainda não mapeia).

- [ ] **Step 3: Adicionar `type_config` ao model**

Em `src/models/CampaignSettings.js`, adicionar o campo logo após `max_parallel_calls` (qualquer posição serve; mantenha junto aos demais):

```js
      max_parallel_calls: { type: DataTypes.INTEGER.UNSIGNED, allowNull: true },
      type_config: { type: DataTypes.JSON, allowNull: true }, // migration 0005 (config type-specific aditiva)
```

- [ ] **Step 4: Mapear `dialerType`/`typeConfig` na repo**

Em `src/repositories/CampaignRepository.js`, dentro do objeto retornado por `findActive().map(...)`, adicionar (logo após `aggressiveness`):

```js
        aggressiveness: s ? Number(s.aggressiveness_level) : 1.0,
        dialerType: s ? s.dialer_type : "PREDICTIVE",
        typeConfig: s ? (s.type_config ?? null) : null,
```

- [ ] **Step 5: Rodar e ver passar**

Run: `npm test`
Expected: PASS — os 2 testes novos verdes (e os pré-existentes do `callIvr` continuam verdes).

- [ ] **Step 6: Checkpoint (sem git)**

Arquivos: `src/models/CampaignSettings.js`, `src/repositories/CampaignRepository.js`, `test/CampaignRepository.mapping.test.js`.

---

## Task 2: `PredictiveStrategy` + `pickStrategy` (TDD)

**Files:**
- Create: `src/pipeline/strategies/PredictiveStrategy.js`
- Create: `src/pipeline/strategies/index.js`
- Create: `test/strategies.test.js`

- [ ] **Step 1: Escrever os testes que falham**

Criar `test/strategies.test.js`:

```js
const { test } = require("node:test");
const assert = require("node:assert/strict");
const PredictiveStrategy = require("../src/pipeline/strategies/PredictiveStrategy");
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
  const s = pickStrategy("URA", log);
  assert.ok(s instanceof PredictiveStrategy); // 3a: AUTOMATIC/URA ainda não existem
  assert.match(warned, /URA/);
});
```

- [ ] **Step 2: Rodar e ver falhar**

Run: `npm test`
Expected: FAIL — `Cannot find module '../src/pipeline/strategies/PredictiveStrategy'`.

- [ ] **Step 3: Criar a PredictiveStrategy**

Criar `src/pipeline/strategies/PredictiveStrategy.js`:

```js
/**
 * PredictiveStrategy — discagem para FILA (comportamento original do pipeline).
 *
 * Encapsula a sequência de steps por-campanha (02→08) que antes vivia inline no
 * DialerPipeline. NÃO muda o comportamento: roda exatamente os mesmos steps, na
 * mesma ordem, comunicando-se via o objeto `campaign` (snapshot/availability/
 * pacing/numbers/originateResults/refill) e `tick`.
 *
 * `steps` é injetável só para teste; por padrão usa os 8 steps reais.
 */
const fetchQueueState = require("../steps/02-fetch-queue-state");
const calcAvailability = require("../steps/03-calc-availability");
const calcToDial = require("../steps/04-calc-to-dial");
const refillDialQueue = require("../steps/04b-refill-dial-queue");
const pickNumbers = require("../steps/05-pick-numbers");
const markAsDialing = require("../steps/06-mark-as-dialing");
const originate = require("../steps/07-originate");
const trackPending = require("../steps/08-track-pending");

const DEFAULT_STEPS = [
  fetchQueueState,
  calcAvailability,
  calcToDial,
  refillDialQueue,
  pickNumbers,
  markAsDialing,
  originate,
  trackPending,
];

class PredictiveStrategy {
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

module.exports = PredictiveStrategy;
```

- [ ] **Step 4: Criar o registry `pickStrategy`**

Criar `src/pipeline/strategies/index.js`:

```js
/**
 * Registry de estratégias de discagem por `dialer_type`.
 *
 * Fase 3a: só PREDICTIVE existe. AUTOMATIC e URA serão adicionados em 3b/3c.
 * Tipos ainda não implementados caem em PredictiveStrategy COM warn (fail-soft):
 * hoje não existem campanhas AUTOMATIC/URA (migration 0005 mapeou tudo p/ PREDICTIVE
 * e o cadastro desses tipos só chega na Fase 2), então o fallback não altera nada.
 */
const PredictiveStrategy = require("./PredictiveStrategy");

const predictive = new PredictiveStrategy();

function pickStrategy(dialerType, log) {
  switch (dialerType) {
    case "PREDICTIVE":
      return predictive;
    default:
      if (dialerType && dialerType !== "PREDICTIVE") {
        log?.warn?.(
          `[strategy] dialer_type '${dialerType}' ainda não implementado — usando PredictiveStrategy (fallback)`
        );
      }
      return predictive;
  }
}

module.exports = { pickStrategy, PredictiveStrategy };
```

- [ ] **Step 5: Rodar e ver passar**

Run: `npm test`
Expected: PASS — os 3 testes novos verdes; todos os anteriores continuam verdes.

- [ ] **Step 6: Checkpoint (sem git)**

Arquivos: `src/pipeline/strategies/PredictiveStrategy.js`, `src/pipeline/strategies/index.js`, `test/strategies.test.js`.

---

## Task 3: Delegar o loop por-campanha à strategy no `DialerPipeline`

**Files:**
- Modify: `src/pipeline/DialerPipeline.js`

- [ ] **Step 1: Substituir os imports dos steps por-campanha pelo registry**

Em `src/pipeline/DialerPipeline.js`:

(a) REMOVER os `require` dos 8 steps por-campanha e o array `CAMPAIGN_STEPS` (linhas 28-46), MANTENDO o `require` do step 01 (`fetchCampaigns`). Adicionar o import do registry:

```js
const fetchCampaigns = require("./steps/01-fetch-campaigns");
const { pickStrategy } = require("./strategies");
```

- [ ] **Step 2: Trocar o loop inline pela delegação à strategy**

Em `runTick()`, dentro do `for (const campaignConfig of tick.campaigns)`, substituir o bloco:

```js
      try {
        for (const step of CAMPAIGN_STEPS) {
          await step(tick, campaign);
          // Curto-circuito: ...
        }

        tick.campaignResults.push({
```
por:
```js
      try {
        const strategy = pickStrategy(campaignConfig.dialerType, this.log);
        await strategy.run(tick, campaign);

        tick.campaignResults.push({
```

(O restante do `try` — o `tick.campaignResults.push({...})` com `toDial`/`dialed`/`waiting`/`formula`/`refill` — e o `catch` permanecem EXATAMENTE como estão.)

- [ ] **Step 3: Verificar que o módulo carrega e os testes seguem verdes**

Run:
```bash
cd /Users/carlos/root/ezcall/versions/producao/v2/ez-call-dialer
node -e "require('./src/pipeline/DialerPipeline.js'); require('./src/pipeline/strategies'); console.log('OK DialerPipeline + strategies carregam')"
npm test
```
Expected: imprime `OK ...` (sem erro de require/sintaxe) e `npm test` continua verde.

- [ ] **Step 4: Checkpoint (sem git)**

Arquivo: `src/pipeline/DialerPipeline.js`.

---

## Task 4: Verificação de NÃO-REGRESSÃO ao vivo (usuário)

> Requer o dialer rodando contra o Asterisk/Redis/MySQL de homologação, com ao menos 1 campanha `PREDICTIVE` ACTIVE (estado de hoje).

**Files:** nenhum (validação).

- [ ] **Step 1: Subir o dialer e observar um tick de campanha predictiva**

Run:
```bash
cd /Users/carlos/root/ezcall/versions/producao/v2
./docker-compose-dev.sh up -d ez-call-mysql ez-call-redis ez-call-ami-events
cd ez-call-dialer && npm run dev:local
```
Expected (logs do tick): a sequência por-campanha aparece IGUAL à de antes — `[step 02]`…`[step 08]`, `[step 04b] refill`, e o `campaignResults` no fim do tick com os mesmos campos (`toDial`, `available`, `formula`, etc.). NENHUM warn `[strategy] ... não implementado` (porque a campanha é PREDICTIVE).

- [ ] **Step 2: Conferir o snapshot do monitor (paridade)**

Run: `cd ez-call-dialer && npm run monitor:local` (ou `monitor:container`).
Expected: painéis Campanhas/Agentes/Chamadas/Pacing populados como antes — o `SnapshotPublisher` lê `campaign.snapshot/availability/pacing/...`, que a `PredictiveStrategy` continua preenchendo.

- [ ] **Step 3: Checkpoint final (sem git)**

Refactor concluído sem regressão. Arquivos finais: `CampaignSettings.js`, `CampaignRepository.js`, `strategies/PredictiveStrategy.js`, `strategies/index.js`, `DialerPipeline.js`, +2 arquivos de teste.

---

## Self-Review (autor do plano)

**Spec coverage (vs visão §5):** Strategy por tipo introduzida (PredictiveStrategy + pickStrategy) → Tasks 2/3 ✅. Repo expõe `dialerType`/`typeConfig` p/ o registry escolher → Task 1 ✅. Sem mudança de comportamento (mesmos steps, fallback p/ PREDICTIVE) → garantido + verificado na Task 4 ✅. AutomaticStrategy/UraStrategy explicitamente fora (3b/3c) ✅.

**Placeholder scan:** sem TBD/TODO; todo passo de código tem o conteúdo completo; comandos com saída esperada. ✅

**Type/identifier consistency:** `dialerType`/`typeConfig` idênticos em model→repo→registry; `pickStrategy(dialerType, log)` mesma assinatura no registry, nos testes e na chamada do DialerPipeline; `PredictiveStrategy({steps})` mesma forma na criação e no teste; `campaignConfig.dialerType` casa com o campo mapeado pela repo. ✅
