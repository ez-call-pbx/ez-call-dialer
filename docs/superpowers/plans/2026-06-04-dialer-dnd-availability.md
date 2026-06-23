# DND na disponibilidade do agente — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Fazer o discador NÃO discar agente em DND, adicionando DND como dimensão de disponibilidade (lido do AstDB via AMI, fail-closed).

**Architecture:** Novo `DndStateService` (estado por **polling** do AstDB) + novo `AmiClient.getDnd(ext)` (DBGet correlacionado por ActionID) + 1 linha no ponto único `AgentStateService.isAvailable` (cobre os 3 tipos) + fiação/refresh periódico no `DialerService`.

**Tech Stack:** Node 18, `asterisk-manager` (AMI), `node --test`. Sem migração, sem ez-call-api, sem frontend.

**Spec:** [`../specs/2026-06-04-dialer-dnd-availability-design.md`](../specs/2026-06-04-dialer-dnd-availability-design.md)

---

## Notas de execução (LEIA antes de começar)

- **`ez-call-dialer` NÃO é repositório git** → **não há `git commit`**. Onde o template falaria "commit", apenas conclua a task.
- **Testes:** `node --test` (estilo: `const { test } = require("node:test"); const assert = require("node:assert")`). Rode a suíte inteira ao fim de cada task: `cd /Users/carlos/root/ezcall/versions/producao/v2/ez-call-dialer && node --test 2>&1 | grep -E "^# (tests|pass|fail)"`. Lint: `node --check <arquivo>`.
- **Node 18 / estilo do projeto:** sem TypeScript; CommonJS (`require`/`module.exports`).
- **Quirk crítico do AMI (Task 1):** `DBGet` NÃO devolve o valor no callback da ação — o valor vem num **evento `dbgetresponse`** correlacionado por `actionid`; o callback da ação só dá `Response: Success`, e chave inexistente vem como **erro** "Database entry not found". Por isso o `getDnd` registra um listener de `dbgetresponse` antes de enviar a ação (igual o `originate` correlaciona por ActionID). Lib usa `actionid` (minúsculo); `newActionId()` gera `<prefix>...`.
- **E2E ao vivo é manual** (ver spec §Testes) — não automatizável aqui (precisa Asterisk + telefone). As tasks entregam unit + lint; o E2E fica para o usuário.
- **Refinamento consciente vs spec (não é violação):** o spec esboçou `isBlocking(ext, now)` com `isAvailable` repassando `now`. Aqui o relógio é **injetado no construtor do `DndStateService`** (`now = () => Date.now()`) e `isBlocking(ext)` não recebe `now` — assim a assinatura de `AgentStateService.isAvailable` **não muda** (consistente com `isInWrapup`, que já usa o relógio internamente). Mesma testabilidade (testes injetam `now`), integração mais limpa.

---

## File Structure

| Arquivo | Responsabilidade |
|---|---|
| `src/clients/AmiClient.js` (modificar) | `getDnd(ext)` — lê DND do AstDB (DBGet + correlação `dbgetresponse`). |
| `src/services/DndStateService.js` (criar) | Estado de DND por ramal (Map), `refresh()` (poll), `isBlocking()` (fail-closed + last-known), `start/stop` (interval). |
| `src/services/AgentStateService.js` (modificar) | Injeção `dndStateService` + 1 linha em `isAvailable`. |
| `src/config.js` (modificar) | Envs `DIALER_DND_REFRESH_MS`, `DIALER_DND_FRESH_TTL_MS`. |
| `src/DialerService.js` (modificar) | Instancia/injeta/inicia o `DndStateService` (refresh da união de ramais) + `stop`. |
| `test/AmiClient.getDnd.test.js`, `test/DndStateService.test.js`, `test/AgentStateService.dnd.test.js` (criar) | Unit. |

---

## Task 1: `AmiClient.getDnd(extension)`

Lê o DND de um ramal do AstDB (`DBGet family=DND key=<ext>`), correlacionando o evento `dbgetresponse` por ActionID.

**Files:**
- Modify: `src/clients/AmiClient.js`
- Test: `test/AmiClient.getDnd.test.js`

- [ ] **Step 1: Escrever o teste que falha**

Crie `test/AmiClient.getDnd.test.js`:

```js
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
```

- [ ] **Step 2: Rodar e ver falhar**

Run: `cd /Users/carlos/root/ezcall/versions/producao/v2/ez-call-dialer && node --test test/AmiClient.getDnd.test.js`
Expected: FAIL — `client.getDnd is not a function`.

- [ ] **Step 3: Implementar `getDnd`**

Em `src/clients/AmiClient.js`, adicione o método logo após `setDnd` (que termina por volta da linha 391):

```js
  /**
   * Lê o DND de um ramal no AstDB (DBGet família=DND, key=<ext>). Espelha o setDnd.
   * O valor do DBGet chega num EVENTO `dbgetresponse` correlacionado por actionid (o callback
   * da ação só dá Response:Success); chave inexistente vem como ERRO "Database entry not found".
   * Resolve: string (em DND) | null (sem DND) ; reject em erro real de AMI / timeout.
   * @param {string} extension
   * @param {number} timeoutMs
   * @returns {Promise<string|null>}
   */
  getDnd(extension, timeoutMs = 5000) {
    if (!this.ami) return Promise.reject(new Error("AMI não conectado"));
    const actionId = this.newActionId();
    return new Promise((resolve, reject) => {
      let settled = false;
      const cleanup = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.ami.removeListener("dbgetresponse", onResponse);
      };
      const onResponse = (evt) => {
        const id = evt && (evt.actionid || evt.ActionID);
        if (id !== actionId) return; // não é a nossa resposta
        const val = evt.val != null ? evt.val : evt.value;
        cleanup();
        resolve(val != null && val !== "" ? String(val) : null);
      };
      const timer = setTimeout(() => {
        cleanup();
        reject(new Error(`DBGet DND/${extension} timeout`));
      }, timeoutMs);
      if (typeof timer.unref === "function") timer.unref();

      this.ami.on("dbgetresponse", onResponse);
      this.ami.action(
        { action: "DBGet", family: "DND", key: extension, actionid: actionId },
        (err) => {
          if (settled) return;
          if (err) {
            const msg = ((err && err.message) || String(err)).toLowerCase();
            if (msg.includes("not found") || msg.includes("no such") || msg.includes("entry not")) {
              cleanup();
              return resolve(null); // chave ausente = sem DND
            }
            cleanup();
            return reject(err);
          }
          // Response: Success → o valor virá no evento dbgetresponse (onResponse) ou timeout.
        }
      );
    });
  }
```

- [ ] **Step 4: Rodar e ver passar**

Run: `node --test test/AmiClient.getDnd.test.js`
Expected: PASS (3/3). Depois `node --check src/clients/AmiClient.js` → sem erro.

---

## Task 2: `DndStateService`

Estado de DND por ramal, com refresh por polling, `isBlocking` fail-closed + last-known, e start/stop.

**Files:**
- Create: `src/services/DndStateService.js`
- Test: `test/DndStateService.test.js`

- [ ] **Step 1: Escrever o teste que falha**

Crie `test/DndStateService.test.js`:

```js
// test/DndStateService.test.js
const { test } = require("node:test");
const assert = require("node:assert");
const DndStateService = require("../src/services/DndStateService");

const noopLog = { info() {}, warn() {}, debug() {}, error() {} };

// relógio controlável
function clock(start = 1000) {
  const c = { t: start };
  c.now = () => c.t;
  return c;
}

test("isBlocking: sem leitura → bloqueia (fail-closed)", () => {
  const svc = new DndStateService({ amiClient: {}, log: noopLog, now: () => 1000 });
  assert.strictEqual(svc.isBlocking("6666"), true);
});

test("refresh + isBlocking: leitura fresca sem DND → libera", async () => {
  const c = clock();
  const ami = { getDnd: async () => null }; // sem DND
  const svc = new DndStateService({ amiClient: ami, log: noopLog, freshTtlMs: 15000, now: c.now });
  await svc.refresh(["6666"]);
  assert.strictEqual(svc.isBlocking("6666"), false);
});

test("refresh + isBlocking: leitura fresca COM DND → bloqueia", async () => {
  const c = clock();
  const ami = { getDnd: async () => "MANUAL" }; // em DND
  const svc = new DndStateService({ amiClient: ami, log: noopLog, freshTtlMs: 15000, now: c.now });
  await svc.refresh(["6666"]);
  assert.strictEqual(svc.isBlocking("6666"), true);
});

test("isBlocking: leitura sem-DND VELHA (> freshTtl) → bloqueia (fail-closed)", async () => {
  const c = clock();
  const ami = { getDnd: async () => null };
  const svc = new DndStateService({ amiClient: ami, log: noopLog, freshTtlMs: 10000, now: c.now });
  await svc.refresh(["6666"]);
  assert.strictEqual(svc.isBlocking("6666"), false); // fresca
  c.t += 10001; // envelhece além do TTL
  assert.strictEqual(svc.isBlocking("6666"), true);
});

test("refresh: falha do getDnd mantém last-known (não rebaixa ramal livre)", async () => {
  const c = clock();
  let mode = "ok";
  const ami = { getDnd: async () => { if (mode === "fail") throw new Error("AMI down"); return null; } };
  const svc = new DndStateService({ amiClient: ami, log: noopLog, freshTtlMs: 15000, now: c.now });
  await svc.refresh(["6666"]);          // grava {dnd:false, readAt:1000}
  assert.strictEqual(svc.isBlocking("6666"), false);
  mode = "fail";
  c.t += 1000;                          // ainda dentro do TTL
  await svc.refresh(["6666"]);          // falha → mantém last-known (readAt continua 1000)
  assert.strictEqual(svc.isBlocking("6666"), false); // last-known fresco ainda libera
});
```

- [ ] **Step 2: Rodar e ver falhar**

Run: `node --test test/DndStateService.test.js`
Expected: FAIL — `Cannot find module '../src/services/DndStateService'`.

- [ ] **Step 3: Implementar o serviço**

Crie `src/services/DndStateService.js`:

```js
/**
 * DndStateService — estado de DND (Do Not Disturb) por ramal, lido do AstDB via AMI.
 *
 * Diferente de AgentStateService/DeviceStateService (event-driven), este é por POLLING:
 * DND não tem stream de eventos no sistema (vive no AstDB family=DND, escrito pelo painel,
 * pelo código *78 do telefone, por device, etc.). refresh() lê o ground-truth periodicamente.
 *
 * Fail-closed: isBlocking() só LIBERA com leitura fresca dizendo "sem DND". Sem leitura,
 * leitura velha (> freshTtlMs) ou DND ativo → bloqueia (cobre boot, AMI fora e DND real).
 * Last-known: falha transitória de um getDnd mantém o valor anterior (não rebaixa um ramal
 * sabidamente livre por um hiccup), envelhecendo só até o freshTtlMs.
 *
 * @module services/DndStateService
 */
class DndStateService {
  constructor({ amiClient, log, freshTtlMs = 15000, refreshMs = 5000, now = () => Date.now() }) {
    this.amiClient = amiClient;
    this.log = log;
    this.freshTtlMs = freshTtlMs;
    this.refreshMs = refreshMs;
    this.now = now;
    this.states = new Map(); // ext -> { dnd:boolean, readAt:ms }
    this._timer = null;
    this._getExtensions = null;
  }

  /** Atualiza o DND dos ramais. Falha de um getDnd mantém o valor anterior (last-known). */
  async refresh(extensions) {
    const list = Array.from(new Set((extensions || []).map(String).filter((e) => e !== "")));
    for (const ext of list) {
      try {
        const val = await this.amiClient.getDnd(ext);
        this.states.set(ext, { dnd: val != null, readAt: this.now() });
      } catch (err) {
        // last-known: NÃO atualiza (mantém valor/readAt anteriores). debug p/ não floodar.
        this.log.debug(`[dnd] getDnd ${ext} falhou (mantém last-known): ${err.message}`);
      }
    }
  }

  /** true = BLOQUEAR discagem. Fail-closed: só libera com leitura fresca dizendo dnd=false. */
  isBlocking(extension) {
    const s = this.states.get(String(extension));
    if (!s) return true;                                       // sem leitura → fail-closed
    if (this.now() - s.readAt > this.freshTtlMs) return true;  // leitura velha → fail-closed
    return s.dnd === true;                                     // fresca: bloqueia só se em DND
  }

  /** Inicia o refresh periódico. getExtensions: async () => string[] (união dos ramais de interesse). */
  start(getExtensions) {
    this._getExtensions = getExtensions;
    if (!this.refreshMs || this.refreshMs <= 0) {
      this.log.info("DndStateService desativado (DIALER_DND_REFRESH_MS=0)");
      return;
    }
    const tick = () => {
      Promise.resolve()
        .then(() => this._getExtensions())
        .then((exts) => this.refresh(exts))
        .catch((e) => this.log.warn(`[dnd] refresh falhou: ${e.message}`));
    };
    tick(); // imediato no start (senão o boot fica fail-closed total até o 1º ciclo)
    this._timer = setInterval(tick, this.refreshMs);
    if (typeof this._timer.unref === "function") this._timer.unref();
    this.log.info(`DndStateService iniciado (refresh=${this.refreshMs}ms, freshTtl=${this.freshTtlMs}ms)`);
  }

  stop() {
    if (this._timer) { clearInterval(this._timer); this._timer = null; }
  }
}

module.exports = DndStateService;
```

- [ ] **Step 4: Rodar e ver passar**

Run: `node --test test/DndStateService.test.js`
Expected: PASS (5/5). Depois `node --check src/services/DndStateService.js`.

---

## Task 3: Integração em `AgentStateService.isAvailable`

Injeta `dndStateService` (opcional) e bloqueia disponibilidade quando o ramal está em DND. Ponto único → cobre os 3 tipos.

**Files:**
- Modify: `src/services/AgentStateService.js`
- Test: `test/AgentStateService.dnd.test.js`

- [ ] **Step 1: Escrever o teste que falha**

Crie `test/AgentStateService.dnd.test.js`:

```js
// test/AgentStateService.dnd.test.js
const { test } = require("node:test");
const assert = require("node:assert");
const AgentStateService = require("../src/services/AgentStateService");

const noopLog = { info() {}, warn() {}, debug() {}, error() {} };
const fakeRedis = { async scanKeys() { return []; }, async mget() { return []; } };

function loggedIdle(svc, ext) {
  svc.isReady = true;
  svc.handleAgentEvent("agent-login", { extension: ext });
}

test("sem dndStateService → comportamento atual (back-compat)", () => {
  const svc = new AgentStateService({ redis: fakeRedis, log: noopLog });
  loggedIdle(svc, "6666");
  assert.strictEqual(svc.isAvailable("6666"), true);
});

test("IDLE + device livre + DND (isBlocking=true) → NÃO disponível", () => {
  const device = { isFree: () => true };
  const dnd = { isBlocking: (e) => e === "6666" };
  const svc = new AgentStateService({ redis: fakeRedis, log: noopLog, deviceStateService: device, dndStateService: dnd });
  loggedIdle(svc, "6666");
  assert.strictEqual(svc.isAvailable("6666"), false);
});

test("IDLE + device livre + sem DND (isBlocking=false) → disponível", () => {
  const device = { isFree: () => true };
  const dnd = { isBlocking: () => false };
  const svc = new AgentStateService({ redis: fakeRedis, log: noopLog, deviceStateService: device, dndStateService: dnd });
  loggedIdle(svc, "6666");
  assert.strictEqual(svc.isAvailable("6666"), true);
});
```

- [ ] **Step 2: Rodar e ver falhar**

Run: `node --test test/AgentStateService.dnd.test.js`
Expected: FAIL no 2º caso (`isAvailable` retorna true porque DND ainda não é checado).

- [ ] **Step 3: Implementar**

Em `src/services/AgentStateService.js`, no `constructor`, adicione o parâmetro e o campo (junto do `deviceStateService`):

```js
  constructor({ redis, log, callTracker = null, deviceStateService = null, dndStateService = null }) {
```
e, logo após a linha `this.deviceStateService = deviceStateService;`:
```js
    // Opcional: quando presente, isAvailable() também exige NÃO estar em DND (AstDB family=DND).
    this.dndStateService = dndStateService;
```

No método `isAvailable`, adicione a linha de DND ANTES do `return true;`:
```js
  isAvailable(extension, wrapupMs = 0) {
    if (this.getState(extension) !== "IDLE") return false;
    if (this.isInWrapup(extension, wrapupMs)) return false;
    if (this.deviceStateService && !this.deviceStateService.isFree(extension)) return false;
    if (this.dndStateService && this.dndStateService.isBlocking(extension)) return false;
    return true;
  }
```

- [ ] **Step 4: Rodar e ver passar**

Run: `node --test test/AgentStateService.dnd.test.js`
Expected: PASS (3/3). Depois `node --check src/services/AgentStateService.js`.

---

## Task 4: Config + fiação no `DialerService`

Adiciona as envs e liga o `DndStateService` (instância + injeção + refresh da união de ramais + stop).

**Files:**
- Modify: `src/config.js`
- Modify: `src/DialerService.js`

- [ ] **Step 1: Adicionar as envs em `src/config.js`**

Na seção `dialer` do config (perto de `rosterCalibrationMs`/`reaperIntervalMs`), adicione:

```js
    dndRefreshMs: parseInt(env.DIALER_DND_REFRESH_MS || "5000", 10),
    dndFreshTtlMs: parseInt(env.DIALER_DND_FRESH_TTL_MS || "15000", 10),
```

- [ ] **Step 2: Importar e instanciar o `DndStateService` no `DialerService`**

Em `src/DialerService.js`, junto dos outros `require` de services (perto de `const DeviceStateService = require("./services/DeviceStateService");`):

```js
const DndStateService = require("./services/DndStateService");
```

Logo após o bloco que instancia `this.deviceStateService = new DeviceStateService({...})`, adicione:

```js
    this.dndStateService = new DndStateService({
      amiClient: this.amiClient,
      log: rootLog.child("dnd-state"),
      refreshMs: config.dialer.dndRefreshMs,
      freshTtlMs: config.dialer.dndFreshTtlMs,
    });
```

E injete no `AgentStateService` (adicione a chave no objeto passado ao `new AgentStateService({...})`):

```js
    this.agentStateService = new AgentStateService({
      redis: this.redisClient,
      log: rootLog.child("agent-state"),
      callTracker: this.callTracker,
      deviceStateService: this.deviceStateService,
      dndStateService: this.dndStateService, // NOVO
    });
```

- [ ] **Step 3: Iniciar o refresh (união QueueRoster ∪ agentes ACTIVE)**

Em `src/DialerService.js`, **após** a linha `const initialCampaigns = await campaignRepository.findActive();` e o loop que semeia o roster (onde `this.queueRosterService` e `campaignRepository` já existem), adicione:

```js
    // DND: refresh periódico (fora do tick) da UNIÃO dos ramais que o dialer avalia —
    // filas conhecidas (preditivo) ∪ agentes ACTIVE das campanhas ativas (automático).
    // Lê o ground-truth do AstDB via AMI. isAvailable() bloqueia quem está em DND.
    this.dndStateService.start(async () => {
      const exts = new Set(this.queueRosterService.getExtensionToQueuesMap().keys());
      const active = await campaignRepository.findActive();
      for (const c of active) {
        const agents = await campaignRepository.getActiveAgentExtensions(c.id);
        for (const e of agents) exts.add(String(e));
      }
      return [...exts];
    });
```

- [ ] **Step 4: Parar no shutdown**

No método `stop()`, junto dos outros `try { ... }` de parada (perto de `if (this.stuckReaper) this.stuckReaper.stop();`), adicione:

```js
    try { if (this.dndStateService) this.dndStateService.stop(); } catch (e) { this.log.error("stop dnd:", e.message); }
```

- [ ] **Step 5: Validar sintaxe + suíte completa**

Run:
```bash
cd /Users/carlos/root/ezcall/versions/producao/v2/ez-call-dialer
node --check src/config.js && node --check src/DialerService.js && node --check src/services/DndStateService.js
node --test 2>&1 | grep -E "^# (tests|pass|fail)"
```
Expected: `node --check` sem erros; suíte verde (todos os testes anteriores + os 3 novos arquivos passam; 0 fail).

---

## Verificação final (E2E manual — usuário, ver spec §Testes)

- [ ] Campanha Automática ativa + agente no roster **em DND** → adicionar lead → **NÃO** disca (snapshot `availableExtensions` exclui o ramal; nenhum Originate). Inspecionar: `redis-cli GET dialer:debug:snapshot` (o ramal não aparece em `availableExtensions`).
- [ ] Mesmo agente **sem DND**, IDLE, device livre → disca normalmente.
- [ ] **Ciclo de tabulação:** sem DND → disca → atende (dialer põe DND de tabulação) → durante a tabulação **não** é re-discado → agente despausa (ez-call-api `delDnd`) → volta a ser discável. (Protege contra "DND preso".)
- [ ] **Fail-closed:** parar o AMI / forçar `getDnd` a falhar além do `DIALER_DND_FRESH_TTL_MS` → o ramal deixa de ser discado.
- [ ] **Kill-switch:** `DIALER_DND_REFRESH_MS=0` → serviço desligado, comportamento legado (não checa DND).

## Sync pós-implementação (ao final, fora das tasks de código)

- Atualizar `ez-call-dialer/CLAUDE.md`: nota sobre DND na disponibilidade (`isAvailable` agora exige não-DND; `DndStateService` por polling; envs novas).
- Memória: registrar a correção (project) + referência a [[feedback_dialer_live_dryrun_smoke_real_call]].
