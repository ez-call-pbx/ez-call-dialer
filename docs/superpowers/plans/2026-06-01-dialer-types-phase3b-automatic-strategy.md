# Fase 3b — AutomaticStrategy (discagem direta para ramal, 1:1) — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax.

**Goal:** Ligar o tipo **AUTOMATIC**: para cada agente disponível da campanha, discar 1 lead via `callExtension` (ramal toca primeiro, depois disca o número), sem fila — registrando a tentativa com o ramal do agente.

**Architecture:** Nova `AutomaticStrategy` (irmã da `PredictiveStrategy`, mesmo shape injetável). Reusa os steps de fila de leads (`04b` refill, `05` claim, `06` mark, `08` track-pending) e adiciona 2 steps próprios: disponibilidade por `dialer_campaign_agents` + pacing 1:1, e originate via `callExtension`. `callExtension` ganha `actionId`/`fireAndForget` (espelhando `callQueue`). Registra `AUTOMATIC` no `pickStrategy`.

**Tech Stack:** Node 18, Sequelize 6, `node --test`. **Depende de:** Fase 3a (strategies + repo expõe `dialerType`), Fase 1 (schema). `CampaignAgent` model e `createAttempt({extension})` já existem.

**Visão:** [specs/2026-06-01-dialer-types-vision.md](../specs/2026-06-01-dialer-types-vision.md) §5. **Decisão confirmada:** automático SEM marcador CDR (`callExtension` puro → `cdr.src` = ramal; rastreio fica em `dialer_campaign_call_attempts`).

> **Sem git** — "commit" vira **checkpoint**. Não rode `git`.

> **Status (2026-06-01):** Tasks 1-4 **implementadas + revisadas** (review consolidada = ready; `24/24` testes verdes; invariante de integração sem-snapshot ✅; contexto do 2º leg alinhado p/ `EZSOFT`). **Pendente: Task 5 — validação AO VIVO** (campanha AUTOMATIC + agentes → ramal toca → disca lead). Nota do review: `SKIPPED_NO_AGENT` é guarda defensiva (não dispara: `toDial ≤ ramais livres` por construção).

---

## File Structure

| Arquivo | Responsabilidade | Ação |
|---|---|---|
| `src/services/CallOriginatorService.js` | `callExtension` ganha `actionId` + `fireAndForget` (espelha `callQueue`) | Modify |
| `src/repositories/CampaignRepository.js` | `getActiveAgentExtensions(campaignId)` (lê `dialer_campaign_agents` ACTIVE) | Modify |
| `src/pipeline/steps/automatic/agent-availability.js` | Disponibilidade por agentes da campanha + pacing 1:1 (substitui 02/03/04) | Create |
| `src/pipeline/steps/automatic/originate-extension.js` | Origina 1 `callExtension` por agente livre (pareado com lead) | Create |
| `src/pipeline/strategies/AutomaticStrategy.js` | Compõe [avail, 04b, 05, 06, originate-ext, 08] | Create |
| `src/pipeline/strategies/index.js` | Registrar `AUTOMATIC` → AutomaticStrategy | Modify |
| `test/CallOriginatorService.callExtension.test.js` | Unit: actionId/fireAndForget | Create |
| `test/CampaignRepository.agents.test.js` | Unit: getActiveAgentExtensions | Create |
| `test/automatic-steps.test.js` | Unit: agent-availability + originate-extension | Create |
| `test/strategies.test.js` | + casos AUTOMATIC | Modify |

**Contrato preservado:** a strategy preenche `campaign.availability`/`pacing`/`numbers`/`originateResults` igual à predictive, então a coleta de resultados + snapshot do `DialerPipeline` seguem funcionando (com `waiting` ausente → 0 via `?? 0`).

---

## Task 1: `callExtension` ganha `actionId` + `fireAndForget` (TDD)

**Files:** Modify `src/services/CallOriginatorService.js`; Create `test/CallOriginatorService.callExtension.test.js`.

- [ ] **Step 1: Teste que falha** — criar `test/CallOriginatorService.callExtension.test.js`:

```js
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
  const { svc, calls } = makeService(() => new Promise(() => {})); // nunca resolve
  const res = await svc.callExtension({ extension: "200", number: "555", context: "from-internal", fireAndForget: true });
  assert.deepEqual(res, { actionId: "dialer-ext-1", response: "Pending", reason: null, uniqueid: null });
  assert.equal(calls.length, 1);
});

test("callExtension sem actionId/fireAndForget (rota HTTP) aguarda e devolve summarize", async () => {
  const { svc } = makeService();
  const res = await svc.callExtension({ extension: "200", number: "555", context: "from-internal", callerName: "Carlos" });
  assert.equal(res.response, "Success");
  assert.equal(res.actionId, "dialer-ext-1"); // gerado internamente
});
```

- [ ] **Step 2: Rodar e ver falhar** — `npm test`. Expected: FAIL (callExtension ignora `actionId`/`fireAndForget` hoje).

- [ ] **Step 3: Implementar** — em `src/services/CallOriginatorService.js`, substituir o método `callExtension` inteiro por:

```js
  async callExtension({ extension, number, context, callerName, timeoutMs, actionId: providedActionId, fireAndForget }) {
    if (!extension) throw badRequest("extension é obrigatório");
    if (!number) throw badRequest("number é obrigatório");
    if (!context) throw badRequest("context é obrigatório");

    const callerid = `${callerName || extension} <${extension}>`;
    const channel = `SIP/${extension}`;
    const actionId = providedActionId || this.amiClient.newActionId();

    this.log.info(`callExtension: ${channel} → exten=${number} ctx=${context} callerid="${callerid}" actionId=${actionId}`);

    const originateParams = {
      channel,
      context,
      exten: number,
      priority: 1,
      callerid,
      timeout: timeoutMs ?? 30000,
      actionid: actionId,
    };

    if (fireAndForget) {
      this.amiClient
        .originate(originateParams, this.defaultTimeoutMs)
        .catch((err) => this.log.warn(`callExtension fire-and-forget falhou actionId=${actionId}: ${err.message}`));
      return { actionId, response: "Pending", reason: null, uniqueid: null };
    }

    const res = await this.amiClient.originate(originateParams, this.defaultTimeoutMs);
    return summarize(res);
  }
```

(Comportamento da rota HTTP preservado: sem `actionId`/`fireAndForget` → gera id, aguarda, devolve `summarize`.)

- [ ] **Step 4: Rodar e ver passar** — `npm test`. Expected: 3 novos verdes + todos os anteriores verdes.

- [ ] **Step 5: Checkpoint (sem git).**

---

## Task 2: `CampaignRepository.getActiveAgentExtensions` (TDD)

**Files:** Modify `src/repositories/CampaignRepository.js`; Create `test/CampaignRepository.agents.test.js`.

- [ ] **Step 1: Teste que falha** — criar `test/CampaignRepository.agents.test.js`:

```js
const { test } = require("node:test");
const assert = require("node:assert/strict");
const CampaignRepository = require("../src/repositories/CampaignRepository");

function makeRepo(rows) {
  const captured = {};
  const models = {
    Campaign: {},
    CampaignSettings: {},
    CampaignAgent: {
      findAll: async (q) => { captured.query = q; return rows; },
    },
  };
  const repo = new CampaignRepository({ models, log: { debug() {}, info() {}, warn() {} } });
  return { repo, captured };
}

test("getActiveAgentExtensions devolve extensions e filtra vazios; filtra status ACTIVE no where", async () => {
  const { repo, captured } = makeRepo([
    { extension: "200" }, { extension: "201" }, { extension: null }, { extension: "" },
  ]);
  const exts = await repo.getActiveAgentExtensions(7);
  assert.deepEqual(exts, ["200", "201"]);
  assert.equal(captured.query.where.campaign_id, 7);
  assert.equal(captured.query.where.status, "ACTIVE");
});
```

- [ ] **Step 2: Rodar e ver falhar** — `npm test`. Expected: FAIL (`repo.getActiveAgentExtensions is not a function`).

- [ ] **Step 3: Implementar** — em `src/repositories/CampaignRepository.js`:

(a) no `constructor`, após `this.CampaignSettings = models.CampaignSettings;`, adicionar:
```js
    this.CampaignAgent = models.CampaignAgent;
```
(b) adicionar o método (depois de `findActive`):
```js
  /**
   * Extensões dos agentes ACTIVE associados à campanha (dialer_campaign_agents).
   * Fonte do "roster" do tipo AUTOMATIC (substitui a fila). Filtra nulos/vazios.
   */
  async getActiveAgentExtensions(campaignId) {
    const rows = await this.CampaignAgent.findAll({
      where: { campaign_id: campaignId, status: "ACTIVE" },
      attributes: ["extension"],
    });
    return rows.map((r) => r.extension).filter((e) => e != null && e !== "");
  }
```

- [ ] **Step 4: Rodar e ver passar** — `npm test`. Expected: novo verde + anteriores verdes.

- [ ] **Step 5: Checkpoint (sem git).**

---

## Task 3: Steps do automático (TDD)

**Files:** Create `src/pipeline/steps/automatic/agent-availability.js`, `src/pipeline/steps/automatic/originate-extension.js`; Create `test/automatic-steps.test.js`.

- [ ] **Step 1: Testes que falham** — criar `test/automatic-steps.test.js`:

```js
const { test } = require("node:test");
const assert = require("node:assert/strict");
const agentAvailability = require("../src/pipeline/steps/automatic/agent-availability");
const originateExtension = require("../src/pipeline/steps/automatic/originate-extension");

const noopLog = { info() {}, warn() {}, error() {} };

test("agent-availability: available = ramais IDLE; pacing chamado com waiting=0 e aggressiveness=1", async () => {
  let pacingArgs = null;
  const tick = { deps: {
    log: noopLog,
    campaignRepository: { getActiveAgentExtensions: async () => ["200", "201", "202"] },
    agentStateService: { isAvailable: (e) => e !== "202" }, // 200,201 livres; 202 não
    pendingDials: { count: () => 1 },
    pacingService: { compute: (a) => { pacingArgs = a; return { toDial: 1, formula: "f" }; } },
  } };
  const campaign = { config: { id: 7 } };
  await agentAvailability(tick, campaign);

  assert.equal(campaign.availability.available, 2);
  assert.deepEqual(campaign.availability.availableExtensions, ["200", "201"]);
  assert.equal(campaign.availability.source, "campaign-agents");
  assert.equal(pacingArgs.waiting, 0);
  assert.equal(pacingArgs.aggressiveness, 1.0);
  assert.equal(pacingArgs.available, 2);
  assert.equal(pacingArgs.pendingDials, 1);
  assert.equal(campaign.pacing.toDial, 1);
});

test("originate-extension: 1 callExtension por par (ramal livre × lead), com write-ahead e fireAndForget", async () => {
  const extCalls = [], attempts = [], tracked = [];
  const tick = { deps: {
    log: noopLog, dryRun: false,
    amiClient: { newActionId: () => "dialer-a" },
    callAttemptRepository: { createAttempt: async (a) => { attempts.push(a); return { id: 55 }; } },
    callTracker: { register: (r) => tracked.push(r) },
    callOriginator: { callExtension: (p) => extCalls.push(p) },
  } };
  const campaign = {
    config: { id: 7, dialContext: "from-internal" },
    numbers: [{ leadId: 1, number: "555", phoneId: 9, dialQueueId: 3 }],
    availability: { availableExtensions: ["200"] },
  };
  await originateExtension(tick, campaign);

  assert.equal(extCalls.length, 1);
  assert.equal(extCalls[0].extension, "200");
  assert.equal(extCalls[0].number, "555");
  assert.equal(extCalls[0].context, "from-internal");
  assert.equal(extCalls[0].fireAndForget, true);
  assert.equal(attempts[0].extension, "200");      // attempt registra o ramal
  assert.equal(attempts[0].actionId, "dialer-a");
  assert.equal(tracked[0].attemptId, 55);
  assert.equal(campaign.originateResults[0].status, "ORIGINATED");
});

test("originate-extension: guard quando faltam ramais (mais leads que livres) → SKIPPED_NO_AGENT", async () => {
  const tick = { deps: { log: noopLog, dryRun: false, amiClient: { newActionId: () => "x" },
    callAttemptRepository: { createAttempt: async () => ({ id: 1 }) }, callTracker: { register() {} },
    callOriginator: { callExtension() {} } } };
  const campaign = {
    config: { id: 7 },
    numbers: [{ leadId: 1, number: "555", phoneId: 9, dialQueueId: 3 }, { leadId: 2, number: "556", phoneId: 10, dialQueueId: 4 }],
    availability: { availableExtensions: ["200"] }, // só 1 ramal p/ 2 leads
  };
  await originateExtension(tick, campaign);
  assert.equal(campaign.originateResults[0].status, "ORIGINATED");
  assert.equal(campaign.originateResults[1].status, "SKIPPED_NO_AGENT");
});
```

- [ ] **Step 2: Rodar e ver falhar** — `npm test`. Expected: FAIL (módulos não existem).

- [ ] **Step 3: Criar `src/pipeline/steps/automatic/agent-availability.js`:**

```js
/**
 * Step (automático) — disponibilidade por AGENTES DA CAMPANHA + pacing 1:1.
 *
 * Substitui os steps 02/03/04 do fluxo de fila (no automático não há fila):
 *   - roster = dialer_campaign_agents (ACTIVE) via CampaignRepository.getActiveAgentExtensions
 *   - disponíveis = quantos desses ramais estão IDLE (AgentStateService.isAvailable)
 *   - pacing 1:1 = PacingService com waiting=0 e aggressiveness=1.0
 *
 * Escreve campaign.availability ({available, availableExtensions, source}) e campaign.pacing.
 */
async function agentAvailability(tick, campaign) {
  const { log, campaignRepository, agentStateService, pacingService, pendingDials } = tick.deps;
  const campaignId = campaign.config.id;

  const extensions = await campaignRepository.getActiveAgentExtensions(campaignId);
  const availableExtensions = extensions.filter((e) => agentStateService.isAvailable(e));
  const available = availableExtensions.length;

  campaign.availability = { available, availableExtensions, source: "campaign-agents" };

  campaign.pacing = pacingService.compute({
    available,
    waiting: 0,
    pendingDials: pendingDials.count(campaignId),
    aggressiveness: 1.0,
    averageTalkTime: null,
  });

  log.info(
    `[auto:avail] campanha=${campaignId} agentes=${extensions.length} livres=${available} → ${campaign.pacing.formula}`
  );
  return campaign;
}

module.exports = agentAvailability;
```

- [ ] **Step 4: Criar `src/pipeline/steps/automatic/originate-extension.js`:**

```js
/**
 * Step (automático) — origina 1 chamada por agente livre via callExtension.
 *
 * Pareia índice-a-índice campaign.numbers[i] (lead claimado em 05) com
 * campaign.availability.availableExtensions[i] (ramal livre). callExtension toca o
 * ramal primeiro e, ao atender, disca o lead em `context` (default from-internal,
 * que roteia a saída — sem precisar de trunk_prefix). Sem marcador DISC_* (decisão
 * de produto): cdr.src = ramal; o rastreio fica no attempt (com extension).
 *
 * Write-ahead (attempt + CallTracker) ANTES do Originate; fireAndForget não bloqueia o tick.
 * Escreve campaign.originateResults (mesmo shape do step 07 de fila).
 */
async function originateExtension(tick, campaign) {
  const { log, amiClient, dryRun, callTracker, callAttemptRepository, callOriginator } = tick.deps;
  campaign.originateResults = [];

  const numbers = campaign.numbers || [];
  const exts = (campaign.availability && campaign.availability.availableExtensions) || [];
  if (numbers.length === 0) return campaign;

  const campaignId = campaign.config.id;
  const context = campaign.config.dialContext || "from-internal";

  for (let i = 0; i < numbers.length; i++) {
    const { leadId, number, phoneId, dialQueueId } = numbers[i];
    const extension = exts[i];

    if (!extension) {
      log.warn(`[auto:originate] sem ramal livre para lead ${leadId} (number=${number}) — pulando`);
      campaign.originateResults.push({ leadId, number, phoneId, dialQueueId, status: "SKIPPED_NO_AGENT" });
      continue;
    }

    const actionId = amiClient.newActionId();

    if (dryRun) {
      if (callTracker) callTracker.register({ actionId, campaignId, leadId, number, phoneId });
      log.info(`[auto:originate] [DRY-RUN] ext=${extension} number=${number} actionId=${actionId}`);
      campaign.originateResults.push({ leadId, number, phoneId, dialQueueId, actionId, extension, status: "DRY_RUN" });
      continue;
    }

    try {
      let attemptId = null;
      if (callAttemptRepository) {
        const attempt = await callAttemptRepository.createAttempt({
          campaignId, leadId, phoneId, dialQueueId, number, actionId, extension,
        });
        attemptId = Number(attempt.id);
      }
      if (callTracker) {
        callTracker.register({ actionId, campaignId, leadId, number, phoneId, attemptId, dialQueueId });
      }
      callOriginator.callExtension({ extension, number, context, actionId, fireAndForget: true });

      log.info(`[auto:originate] ext=${extension} number=${number} actionId=${actionId} attempt=${attemptId}`);
      campaign.originateResults.push({ leadId, number, phoneId, dialQueueId, actionId, attemptId, extension, status: "ORIGINATED" });
    } catch (err) {
      log.error(`[auto:originate] ERRO ext=${extension} number=${number}: ${err.message}`);
      campaign.originateResults.push({ leadId, number, phoneId, dialQueueId, actionId, extension, status: "ERROR", error: err.message });
    }
  }

  return campaign;
}

module.exports = originateExtension;
```

- [ ] **Step 5: Rodar e ver passar** — `npm test`. Expected: os 3 novos verdes + anteriores verdes.

- [ ] **Step 6: Checkpoint (sem git).**

---

## Task 4: `AutomaticStrategy` + registrar AUTOMATIC (TDD)

**Files:** Create `src/pipeline/strategies/AutomaticStrategy.js`; Modify `src/pipeline/strategies/index.js`; Modify `test/strategies.test.js`.

- [ ] **Step 1: Testes que falham** — adicionar ao FIM de `test/strategies.test.js`:

```js
const AutomaticStrategy = require("../src/pipeline/strategies/AutomaticStrategy");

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

test("pickStrategy('URA') ainda faz fallback p/ PredictiveStrategy (com warn) até a 3c", () => {
  let warned = null;
  const s = pickStrategy("URA", { warn: (m) => (warned = m) });
  assert.ok(s instanceof PredictiveStrategy);
  assert.match(warned, /URA/);
});
```
(O `test/strategies.test.js` já importa `PredictiveStrategy` e `{ pickStrategy }` no topo — reutilize esses imports; adicione só o `require` de `AutomaticStrategy`.)

- [ ] **Step 2: Rodar e ver falhar** — `npm test`. Expected: FAIL (`AutomaticStrategy` não existe / `pickStrategy('AUTOMATIC')` devolve predictive).

- [ ] **Step 3: Criar `src/pipeline/strategies/AutomaticStrategy.js`:**

```js
/**
 * AutomaticStrategy — discagem direta para RAMAL (sem fila), 1:1 por agente livre.
 *
 * Reusa os steps da fila de LEADS (04b refill, 05 claim, 06 mark, 08 track-pending) e
 * troca os steps de FILA do Asterisk (02/03/04 → agent-availability) e o originate
 * (07 callQueue → originate-extension/callExtension). Mesmo contrato de `campaign`
 * que a PredictiveStrategy, então a coleta de resultados do DialerPipeline funciona igual.
 */
const agentAvailability = require("../steps/automatic/agent-availability");
const refillDialQueue = require("../steps/04b-refill-dial-queue");
const pickNumbers = require("../steps/05-pick-numbers");
const markAsDialing = require("../steps/06-mark-as-dialing");
const originateExtension = require("../steps/automatic/originate-extension");
const trackPending = require("../steps/08-track-pending");

const DEFAULT_STEPS = [
  agentAvailability,
  refillDialQueue,
  pickNumbers,
  markAsDialing,
  originateExtension,
  trackPending,
];

class AutomaticStrategy {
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

module.exports = AutomaticStrategy;
```

- [ ] **Step 4: Registrar AUTOMATIC** — substituir o conteúdo de `src/pipeline/strategies/index.js` por:

```js
/**
 * Registry de estratégias de discagem por `dialer_type`.
 * 3a: PREDICTIVE. 3b: AUTOMATIC. URA será adicionada em 3c (hoje cai em fallback+warn).
 */
const PredictiveStrategy = require("./PredictiveStrategy");
const AutomaticStrategy = require("./AutomaticStrategy");

const predictive = new PredictiveStrategy();
const automatic = new AutomaticStrategy();

function pickStrategy(dialerType, log) {
  switch (dialerType) {
    case "PREDICTIVE":
      return predictive;
    case "AUTOMATIC":
      return automatic;
    default:
      if (dialerType && !["PREDICTIVE", "AUTOMATIC"].includes(dialerType)) {
        log?.warn?.(
          `[strategy] dialer_type '${dialerType}' ainda não implementado — usando PredictiveStrategy (fallback)`
        );
      }
      return predictive;
  }
}

module.exports = { pickStrategy, PredictiveStrategy, AutomaticStrategy };
```

- [ ] **Step 5: Rodar e ver passar + carga dos módulos** — Run:
```bash
cd /Users/carlos/root/ezcall/versions/producao/v2/ez-call-dialer
npm test
node -e "require('./src/pipeline/strategies'); require('./src/pipeline/strategies/AutomaticStrategy'); console.log('OK strategies')"
```
Expected: tudo verde + `OK strategies`.

- [ ] **Step 6: Checkpoint (sem git).**

---

## Task 5: Verificação ao vivo (usuário)

> Requer dialer rodando + uma campanha **AUTOMATIC** ACTIVE com agentes associados em `dialer_campaign_agents` (ACTIVE, com `extension`) e leads na `dialer_campaign_dial_queue`.

**Files:** nenhum (validação).

- [ ] **Step 1: Preparar dados** — garantir (via cadastro/seed):
  - 1 campanha com `dialer_campaign_settings.dialer_type='AUTOMATIC'`, `status='ACTIVE'`, `is_enabled=1`, `queue_name` NULL.
  - ≥1 linha em `dialer_campaign_agents` (campaign_id, extension de um ramal real, status='ACTIVE').
  - leads importados/ativos para a campanha (dial_queue alimentável).
  - o(s) agente(s) logado(s) e IDLE.

- [ ] **Step 2: Subir e observar o tick** — Run:
```bash
cd /Users/carlos/root/ezcall/versions/producao/v2
./docker-compose-dev.sh up -d ez-call-mysql ez-call-redis ez-call-ami-events
cd ez-call-dialer && npm run dev:local
```
Expected (logs): `[auto:avail] campanha=… agentes=N livres=M → …` e, com agente livre + lead, `[auto:originate] ext=<ramal> number=<lead> actionId=… attempt=…`. O **ramal toca**; ao atender, disca o lead.

- [ ] **Step 3: Conferir o attempt + CDR** —
  - `dialer_campaign_call_attempts`: nova linha com `extension`=ramal, `asterisk_action_id` setado, `dial_queue_id` preenchido.
  - CDR: chamada de saída pelo ramal (sem marcador DISC_*, como decidido).

- [ ] **Step 4: Checkpoint final (sem git).** Tipo AUTOMATIC funcional ponta-a-ponta.

---

## Self-Review (autor do plano)

**Spec coverage (visão §5 AutomaticStrategy):** callExtension 1:1 por agente livre → Tasks 3/4 ✅; roster via `dialer_campaign_agents` → Task 2 ✅; pacing 1:1 (waiting=0, aggr=1) → Task 3 ✅; reuso da fila de leads (04b/05/06/08) → Task 4 (DEFAULT_STEPS) ✅; sem marcador CDR (decisão) → Task 3 (callExtension puro) ✅; registrar AUTOMATIC → Task 4 ✅; callExtension actionId/fireAndForget p/ não bloquear o tick → Task 1 ✅.

**Placeholder scan:** sem TBD/TODO; código completo em cada passo; comandos com saída esperada. Único ponto ambiental: `queueRefillService.refill(campaign.config, available)` (step 04b) é por-campanha — assumo que não exige `queueName`; o implementer deve confirmar ao tocar a Task 4 (se exigir, é ajuste pontual). Flag explícita, não placeholder.

**Type/identifier consistency:** `getActiveAgentExtensions` mesmo nome (repo↔step); `campaign.availability.availableExtensions` produzido por agent-availability e consumido por originate-extension; `callExtension({extension,number,context,actionId,fireAndForget})` assinatura idêntica (service↔step↔testes); `createAttempt({...,extension})` casa com o model (campo já existe); `pickStrategy('AUTOMATIC')` → `AutomaticStrategy` consistente registry↔teste.
