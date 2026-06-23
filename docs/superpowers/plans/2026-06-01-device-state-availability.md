# Device-state-aware agent availability — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Reforçar a disponibilidade de agente do discador exigindo que o ramal **não esteja em chamada** (device state) além de logado-e-sem-pausa. Vale para os 3 tipos (Preditivo/Automático/URA) via o ponto único `AgentStateService.isAvailable()`.

**Architecture:** Espelha o par já existente `AgentStateService`+`AgentEventListener`. Novo `DeviceStateService` mantém em memória `Map<extension, deviceState>`, hidratado na partida via `SCAN app:Device:State:*` e atualizado ao vivo via Pub/Sub `device-state-change`. `isAvailable()` passa a exigir `deviceState === NOT_INUSE` (chave ausente → **fail-open**). Injeção opcional → back-compat total.

**Tech Stack:** Node 18, `node --test`, RedisClient wrapper (`scanKeys`/`mget`/`subscribe`), Logger.

**Fonte do dado (confirmado):**
- Chave Redis `app:Device:State:<ext>` — escrita pelo ez-call-api (`EzServerCommand::onDeviceStateChange`) a cada AMI `DeviceStateChange`, **incondicional** (sempre fresca, TTL=-1). Valor **JSON-encodado**: `"NOT_INUSE"`.
- Canal Pub/Sub `device-state-change` — payload **cru** `{"extension":"1001","state":"INUSE"}` (sem wrapper `{subject,content}`). Publicado só para agente logado (cobre exatamente a população que nos interessa).
- Vocabulário: `NOT_INUSE` (livre) · `INUSE` · `BUSY` · `RINGING` · `UNAVAILABLE`.

**Decisões travadas:** 3 tipos · fail-open em chave ausente · só `NOT_INUSE` conta como livre.

---

## Task 1: DeviceStateService (lógica pura + hidratação)

**Files:**
- Create: `src/services/DeviceStateService.js`
- Test: `test/deviceStateService.test.js`

- [ ] **Step 1: Write the failing test**

```js
// test/deviceStateService.test.js
const { test } = require("node:test");
const assert = require("node:assert");
const DeviceStateService = require("../src/services/DeviceStateService");

const noopLog = { info() {}, warn() {}, debug() {}, error() {}, child() { return noopLog; } };

function makeRedis(keysValues = {}) {
  return {
    async scanKeys(pattern) {
      // pattern: "app:Device:State:*"
      return Object.keys(keysValues);
    },
    async mget(keys) {
      return keys.map((k) => keysValues[k]);
    },
  };
}

test("hydrate popula o map fazendo JSON.parse do valor JSON-encodado", async () => {
  const redis = makeRedis({
    "app:Device:State:1001": '"NOT_INUSE"',
    "app:Device:State:8888": '"UNAVAILABLE"',
  });
  const svc = new DeviceStateService({ redis, log: noopLog });
  await svc.hydrate();
  assert.strictEqual(svc.getDeviceState("1001"), "NOT_INUSE");
  assert.strictEqual(svc.getDeviceState("8888"), "UNAVAILABLE");
});

test("isFree: NOT_INUSE → true; INUSE/BUSY/RINGING/UNAVAILABLE → false", async () => {
  const svc = new DeviceStateService({ redis: makeRedis(), log: noopLog });
  svc.handleDeviceStateChange({ extension: "1", state: "NOT_INUSE" });
  svc.handleDeviceStateChange({ extension: "2", state: "INUSE" });
  svc.handleDeviceStateChange({ extension: "3", state: "BUSY" });
  svc.handleDeviceStateChange({ extension: "4", state: "RINGING" });
  svc.handleDeviceStateChange({ extension: "5", state: "UNAVAILABLE" });
  assert.strictEqual(svc.isFree("1"), true);
  assert.strictEqual(svc.isFree("2"), false);
  assert.strictEqual(svc.isFree("3"), false);
  assert.strictEqual(svc.isFree("4"), false);
  assert.strictEqual(svc.isFree("5"), false);
});

test("isFree: chave ausente → fail-open (true)", async () => {
  const svc = new DeviceStateService({ redis: makeRedis(), log: noopLog });
  assert.strictEqual(svc.isFree("9999"), true);
});

test("handleDeviceStateChange ignora payload sem extension", async () => {
  const svc = new DeviceStateService({ redis: makeRedis(), log: noopLog });
  svc.handleDeviceStateChange({ state: "INUSE" });
  assert.deepStrictEqual(svc.snapshot(), { total: 0, byState: {} });
});

test("extractExt do nome da chave (app:Device:State:1001 → 1001)", async () => {
  const redis = makeRedis({ "app:Device:State:1001": '"INUSE"' });
  const svc = new DeviceStateService({ redis, log: noopLog });
  await svc.hydrate();
  assert.strictEqual(svc.getDeviceState("1001"), "INUSE");
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd ez-call-dialer && node --test test/deviceStateService.test.js`
Expected: FAIL — `Cannot find module '../src/services/DeviceStateService'`.

- [ ] **Step 3: Write minimal implementation**

```js
// src/services/DeviceStateService.js
/**
 * DeviceStateService
 *
 * Mantém em memória, por ramal (extension), o ESTADO DE DEVICE (ocupação) do
 * Asterisk — para complementar o estado de presença do AgentStateService.
 * Espelha o par AgentStateService/AgentEventListener.
 *
 * Fontes:
 *   1. Hidratação na partida: SCAN `app:Device:State:*` (escrito pelo ez-call-api
 *      em tempo real a cada DeviceStateChange do AMI; valor JSON-encodado, TTL=-1).
 *   2. Pub/Sub `device-state-change`: payload cru `{extension, state}` (publicado
 *      pelo ez-call-api só para agente logado — exatamente a população que nos
 *      interessa). Delegado pelo DeviceStateListener.
 *
 * Estados possíveis: NOT_INUSE (livre) | INUSE | BUSY | RINGING | UNAVAILABLE.
 *
 * Regra de "livre para discagem": deviceState === NOT_INUSE.
 * FAIL-OPEN: ramal SEM entrada conhecida é tratado como livre (confia só na
 * presença login/pausa) — não trava discagem se a infra de device-state estiver
 * incompleta para algum ramal.
 *
 * INVARIANTE: este serviço NÃO conhece presença (login/pausa) nem filas — só o
 * device state por ramal. Quem combina é o AgentStateService.isAvailable().
 */
const KEY_PATTERN = "app:Device:State:*";
const FREE_STATE = "NOT_INUSE";

class DeviceStateService {
  constructor({ redis, log }) {
    this.redis = redis;
    this.log = log;
    // Map<extension, state>
    this.states = new Map();
  }

  /** Lê todas as chaves app:Device:State:* e popula o Map. Roda 1x na partida. */
  async hydrate() {
    const startedAt = Date.now();
    const keys = await this.redis.scanKeys(KEY_PATTERN);
    if (keys.length > 0) {
      const values = await this.redis.mget(keys);
      for (let i = 0; i < keys.length; i++) {
        const ext = this._extractExt(keys[i]);
        const state = this._parseState(values[i]);
        if (ext && state) this.states.set(ext, state);
      }
    }
    this.log.info(
      `DeviceState hidratado em ${Date.now() - startedAt}ms: ${this.states.size} ramal(is). ` +
      JSON.stringify(this.snapshot().byState)
    );
  }

  /** Aplica um evento do canal `device-state-change` (payload {extension, state}). */
  handleDeviceStateChange(content) {
    const ext = content && (content.extension || content.ext);
    const state = content && content.state;
    if (!ext || !state) {
      this.log.debug("device-state-change sem extension/state, ignorado");
      return;
    }
    const prev = this.states.get(String(ext));
    this.states.set(String(ext), state);
    if (prev !== state) this.log.debug(`[device] ${ext}: ${prev || "-"} → ${state}`);
  }

  /** Estado atual do device (ou null se desconhecido). */
  getDeviceState(extension) {
    return this.states.get(String(extension)) || null;
  }

  /**
   * `true` se o ramal está LIVRE (não em chamada).
   * NOT_INUSE → livre. Qualquer outro estado conhecido → ocupado.
   * Estado DESCONHECIDO (sem chave) → FAIL-OPEN (livre).
   */
  isFree(extension) {
    const state = this.states.get(String(extension));
    if (state == null) return true; // fail-open
    return state === FREE_STATE;
  }

  /** Snapshot agregado para observabilidade. */
  snapshot() {
    const byState = {};
    for (const state of this.states.values()) {
      byState[state] = (byState[state] || 0) + 1;
    }
    return { total: this.states.size, byState };
  }

  // ─── helpers ──────────────────────────────────────────────
  _extractExt(redisKey) {
    // "app:Device:State:1001" → "1001"
    const parts = String(redisKey).split(":");
    return parts[parts.length - 1] || null;
  }

  _parseState(value) {
    if (value == null) return null;
    if (typeof value === "object") return null;
    // valor vem JSON-encodado: '"NOT_INUSE"' → "NOT_INUSE"
    try {
      const parsed = JSON.parse(value);
      return typeof parsed === "string" ? parsed : null;
    } catch {
      // tolerante: se já vier sem aspas
      return typeof value === "string" ? value : null;
    }
  }
}

module.exports = DeviceStateService;
```

- [ ] **Step 4: Run test to verify it passes**

Run: `cd ez-call-dialer && node --test test/deviceStateService.test.js`
Expected: PASS (5/5).

- [ ] **Step 5: Commit**

```bash
git add src/services/DeviceStateService.js test/deviceStateService.test.js
git commit -m "feat(dialer): DeviceStateService (device occupancy per extension, fail-open)"
```

---

## Task 2: DeviceStateListener (Pub/Sub device-state-change)

**Files:**
- Create: `src/listeners/DeviceStateListener.js`
- Test: `test/deviceStateListener.test.js`

- [ ] **Step 1: Write the failing test**

```js
// test/deviceStateListener.test.js
const { test } = require("node:test");
const assert = require("node:assert");
const DeviceStateListener = require("../src/listeners/DeviceStateListener");

const noopLog = { info() {}, warn() {}, debug() {}, error() {} };

test("subscribe no canal e delega payload {extension,state} ao service", async () => {
  let subscribedChannel = null;
  let cb = null;
  const redis = {
    async subscribe(channel, handler) { subscribedChannel = channel; cb = handler; },
  };
  const received = [];
  const service = { handleDeviceStateChange: (c) => received.push(c) };
  const listener = new DeviceStateListener({
    redis, deviceStateService: service, channel: "device-state-change", log: noopLog,
  });
  await listener.start();
  assert.strictEqual(subscribedChannel, "device-state-change");

  cb('{"extension":"1001","state":"INUSE"}');
  assert.deepStrictEqual(received, [{ extension: "1001", state: "INUSE" }]);
});

test("payload inválido (JSON quebrado) não derruba o listener", async () => {
  let cb = null;
  const redis = { async subscribe(_c, handler) { cb = handler; } };
  const received = [];
  const listener = new DeviceStateListener({
    redis, deviceStateService: { handleDeviceStateChange: (c) => received.push(c) },
    channel: "device-state-change", log: noopLog,
  });
  await listener.start();
  cb("nao-e-json");
  assert.deepStrictEqual(received, []);
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd ez-call-dialer && node --test test/deviceStateListener.test.js`
Expected: FAIL — `Cannot find module '../src/listeners/DeviceStateListener'`.

- [ ] **Step 3: Write minimal implementation**

```js
// src/listeners/DeviceStateListener.js
/**
 * DeviceStateListener
 *
 * Subscreve o canal Redis Pub/Sub `device-state-change` (publicado pelo ez-call-api
 * a cada DeviceStateChange do AMI, para agente logado) e delega ao DeviceStateService.
 *
 * Payload (cru, sem wrapper subject/content): {"extension":"1001","state":"INUSE"}
 *
 * Espelha o AgentEventListener.
 */
class DeviceStateListener {
  constructor({ redis, deviceStateService, channel, log }) {
    this.redis = redis;
    this.deviceStateService = deviceStateService;
    this.channel = channel || "device-state-change";
    this.log = log;
  }

  async start() {
    await this.redis.subscribe(this.channel, (raw) => this._handleMessage(raw));
    this.log.info(`DeviceStateListener inscrito em ${this.channel}`);
  }

  _handleMessage(raw) {
    let payload;
    try {
      payload = JSON.parse(raw);
    } catch (err) {
      this.log.warn(`payload inválido em ${this.channel}: ${err.message}`);
      return;
    }
    if (!payload || !payload.extension) {
      this.log.debug("device-state-change sem extension, ignorado");
      return;
    }
    this.deviceStateService.handleDeviceStateChange(payload);
  }
}

module.exports = DeviceStateListener;
```

- [ ] **Step 4: Run test to verify it passes**

Run: `cd ez-call-dialer && node --test test/deviceStateListener.test.js`
Expected: PASS (2/2).

- [ ] **Step 5: Commit**

```bash
git add src/listeners/DeviceStateListener.js test/deviceStateListener.test.js
git commit -m "feat(dialer): DeviceStateListener (subscribe device-state-change)"
```

---

## Task 3: Integrar device-state no isAvailable do AgentStateService

**Files:**
- Modify: `src/services/AgentStateService.js`
- Test: `test/agentStateService.deviceState.test.js` (novo arquivo, não mexer nos testes existentes)

- [ ] **Step 1: Write the failing test**

```js
// test/agentStateService.deviceState.test.js
const { test } = require("node:test");
const assert = require("node:assert");
const AgentStateService = require("../src/services/AgentStateService");

const noopLog = { info() {}, warn() {}, debug() {}, error() {} };
const fakeRedis = { async scanKeys() { return []; }, async mget() { return []; } };

function loggedIdle(svc, ext) {
  // força IDLE sem depender de hidratação
  svc.isReady = true;
  svc.handleAgentEvent("agent-login", { extension: ext });
}

test("sem deviceStateService injetado → comportamento atual (back-compat)", () => {
  const svc = new AgentStateService({ redis: fakeRedis, log: noopLog });
  loggedIdle(svc, "1001");
  assert.strictEqual(svc.isAvailable("1001"), true);
});

test("IDLE + device NOT_INUSE → disponível", () => {
  const device = { isFree: (e) => e === "1001" };
  const svc = new AgentStateService({ redis: fakeRedis, log: noopLog, deviceStateService: device });
  loggedIdle(svc, "1001");
  assert.strictEqual(svc.isAvailable("1001"), true);
});

test("IDLE mas device ocupado (isFree=false) → NÃO disponível", () => {
  const device = { isFree: () => false };
  const svc = new AgentStateService({ redis: fakeRedis, log: noopLog, deviceStateService: device });
  loggedIdle(svc, "1001");
  assert.strictEqual(svc.isAvailable("1001"), false);
});

test("device livre mas PAUSED → NÃO disponível (presença ainda manda)", () => {
  const device = { isFree: () => true };
  const svc = new AgentStateService({ redis: fakeRedis, log: noopLog, deviceStateService: device });
  svc.isReady = true;
  svc.handleAgentEvent("agent-login", { extension: "1001" });
  svc.handleAgentEvent("agent-pause", { extension: "1001" });
  assert.strictEqual(svc.isAvailable("1001"), false);
});

test("countAvailable respeita o device-state", () => {
  const device = { isFree: (e) => e !== "2002" }; // 2002 ocupado
  const svc = new AgentStateService({ redis: fakeRedis, log: noopLog, deviceStateService: device });
  loggedIdle(svc, "1001");
  loggedIdle(svc, "2002");
  assert.strictEqual(svc.countAvailable(["1001", "2002"]), 1);
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd ez-call-dialer && node --test test/agentStateService.deviceState.test.js`
Expected: FAIL — o teste "IDLE mas device ocupado" retorna `true` (device ainda não consultado).

- [ ] **Step 3: Implement — aceitar dep opcional + consultar no isAvailable**

No construtor de `AgentStateService` (`src/services/AgentStateService.js`), adicionar `deviceStateService = null` aos parâmetros e guardar:

```js
  constructor({ redis, log, callTracker = null, deviceStateService = null }) {
    this.redis = redis;
    this.log = log;
    this.callTracker = callTracker;
    // Opcional: quando presente, isAvailable() também exige device livre (NOT_INUSE).
    this.deviceStateService = deviceStateService;
    // ... (resto do construtor inalterado)
```

Atualizar `isAvailable` (manter a assinatura e a regra de wrap-up; **adicionar** a checagem de device):

```js
  /**
   * Retorna `true` se o ramal está apto a receber uma nova discagem.
   * Regra: state === IDLE, fora da janela de wrap-up, E (se houver
   * deviceStateService) com o device LIVRE (NOT_INUSE). Device desconhecido
   * é tratado como livre (fail-open) pelo próprio DeviceStateService.isFree().
   */
  isAvailable(extension, wrapupMs = 0) {
    if (this.getState(extension) !== "IDLE") return false;
    if (this.isInWrapup(extension, wrapupMs)) return false;
    if (this.deviceStateService && !this.deviceStateService.isFree(extension)) return false;
    return true;
  }
```

- [ ] **Step 4: Run tests (novo + suíte existente do AgentStateService)**

Run: `cd ez-call-dialer && node --test test/agentStateService.deviceState.test.js && node --test test/`
Expected: PASS no novo arquivo (5/5) e **toda a suíte existente continua verde** (back-compat — sem deviceStateService injetado, comportamento idêntico).

- [ ] **Step 5: Commit**

```bash
git add src/services/AgentStateService.js test/agentStateService.deviceState.test.js
git commit -m "feat(dialer): isAvailable exige device NOT_INUSE quando DeviceStateService presente"
```

---

## Task 4: Wiring no DialerService

**Files:**
- Modify: `src/DialerService.js`
- Modify: o módulo de config do dialer (onde vivem `config.redis.agentEventChannel`/`completedChannel`) — adicionar `deviceStateChannel`.

- [ ] **Step 1: Adicionar a config do canal**

No módulo de config (mesmo objeto que define `agentEventChannel` e `completedChannel` em `config.redis`), adicionar:

```js
    // canal Pub/Sub do device state (ez-call-api publica a cada DeviceStateChange)
    deviceStateChannel: process.env.REDIS_CHANNEL_DEVICE_STATE || "device-state-change",
```

E em `.env.local` / `.env-dev` (documentação; default já cobre):

```
REDIS_CHANNEL_DEVICE_STATE=device-state-change
```

- [ ] **Step 2: Importar os novos módulos** no topo de `src/DialerService.js` (junto dos outros requires de services/listeners):

```js
const DeviceStateService = require("./services/DeviceStateService");
const DeviceStateListener = require("./listeners/DeviceStateListener");
```

E declarar os campos no construtor (junto de `this.agentStateService = null;`):

```js
    this.deviceStateService = null;
    this.deviceStateListener = null;
```

- [ ] **Step 3: Construir/injetar/subscrever/hidratar** dentro de `start()`.

Construir o `DeviceStateService` ANTES do `AgentStateService` (ele é injetado nele). Logo após o bloco do `callTracker` e ANTES de `this.agentStateService = new AgentStateService({...})`:

```js
    this.deviceStateService = new DeviceStateService({
      redis: this.redisClient,
      log: rootLog.child("device-state"),
    });
```

Injetar no `AgentStateService`:

```js
    this.agentStateService = new AgentStateService({
      redis: this.redisClient,
      log: rootLog.child("agent-state"),
      callTracker: this.callTracker,
      deviceStateService: this.deviceStateService, // NOVO
    });
```

Subscrever ANTES de hidratar (mesmo motivo do agent-event — não perder eventos durante a hidratação), logo após `await this.agentEventListener.start();`:

```js
    this.deviceStateListener = new DeviceStateListener({
      redis: this.redisClient,
      deviceStateService: this.deviceStateService,
      channel: config.redis.deviceStateChannel,
      log: rootLog.child("device-state"),
    });
    await this.deviceStateListener.start();
```

Hidratar junto da hidratação do agentState (logo após `await this.agentStateService.hydrate();`):

```js
    await this.deviceStateService.hydrate();
```

- [ ] **Step 4: Verificação manual (boot)**

Run: `cd ez-call-dialer && DOTENV_CONFIG_PATH=.env.local node -r dotenv/config src/index.js` (ou o entrypoint usual do modo host)
Expected (log): aparece `DeviceStateListener inscrito em device-state-change` e `DeviceState hidratado em XXms: N ramal(is). {...}` com os estados reais (ex.: `{"NOT_INUSE":2,"UNAVAILABLE":3}`). Encerrar com Ctrl-C.

- [ ] **Step 5: Commit**

```bash
git add src/DialerService.js <arquivo-de-config>
git commit -m "feat(dialer): wire DeviceStateService/Listener no boot (hydrate + subscribe)"
```

---

## Task 5: Expor device-state no snapshot (observabilidade)

**Files:**
- Modify: `src/services/SnapshotPublisher.js`

**Objetivo:** o snapshot por-ramal (`agentStateService.detailedSnapshot()`) ganha o device-state, para o monitor/dashboard mostrarem *por que* um agente foi excluído (ex.: "IDLE mas device UNAVAILABLE"). Sem isso o operador não entende a contagem.

- [ ] **Step 1: Injetar o deviceStateService no SnapshotPublisher**

No `DialerService.js`, onde o `SnapshotPublisher` é construído (`new SnapshotPublisher({...})`), adicionar:

```js
        deviceStateService: this.deviceStateService,
```

- [ ] **Step 2: Mesclar device-state no snapshot detalhado**

Em `src/services/SnapshotPublisher.js`: aceitar `deviceStateService = null` no construtor e, onde monta `const agents = this.agentStateService.detailedSnapshot();`, enriquecer cada item:

```js
    const agents = this.agentStateService.detailedSnapshot().map((a) => ({
      ...a,
      deviceState: this.deviceStateService ? this.deviceStateService.getDeviceState(a.extension) : null,
    }));
```

- [ ] **Step 3: Verificar o snapshot**

Run (com o dialer rodando): `docker exec ez-call-redis redis-cli -a "$REDIS_PASS" --no-auth-warning GET dialer:debug:snapshot:local` (ou a chave do container conforme o modo)
Expected: cada agente no JSON tem o campo `deviceState` (`"NOT_INUSE"`/`"UNAVAILABLE"`/`null`).

- [ ] **Step 4: Commit**

```bash
git add src/DialerService.js src/services/SnapshotPublisher.js
git commit -m "feat(dialer): incluir deviceState no snapshot por-ramal"
```

---

## Task 6: Documentação + memória

**Files:**
- Modify: `../docs/REDIS_KEYS.md`
- Modify: `CLAUDE.md` (ez-call-dialer)
- Create/Modify: memória + `MEMORY.md`

- [ ] **Step 1: REDIS_KEYS.md** — adicionar a chave e o canal que hoje FALTAM:
  - Linha na tabela de chaves: `app:Device:State:<extension>` | `api` (EzServerCommand, AMI DeviceStateChange) | Estado de device do ramal (`NOT_INUSE`/`INUSE`/`BUSY`/`RINGING`/`UNAVAILABLE`), valor JSON-encodado, TTL=-1. Lido por `agent-ws` e **`dialer` (DeviceStateService)**.
  - Linha na tabela de canais Pub/Sub: `device-state-change` | `ez-call-api` | `agent-ws`, **`dialer` (DeviceStateListener)** — payload `{extension, state}` (cru). Publicado só para agente logado.

- [ ] **Step 2: CLAUDE.md do dialer** — na seção de estado de agente, registrar: `isAvailable` agora = presença (login/pausa) **+ device NOT_INUSE** (DeviceStateService, hidrata `SCAN app:Device:State:*` + Pub/Sub `device-state-change`); fail-open em chave ausente; cobre os 3 tipos via o ponto único.

- [ ] **Step 3: Memória** — criar `reference_dialer_device_state_availability.md` (type reference) explicando o mecanismo + a fonte (`app:Device:State`), o fail-open, e que cobre os 3 tipos. Linkar `[[reference-dialer-pipeline]]`, `[[project-dialer-types-feature]]`. Adicionar 1 linha no `MEMORY.md`.

- [ ] **Step 4: Commit**

```bash
git add ../docs/REDIS_KEYS.md CLAUDE.md
git commit -m "docs(dialer): device-state-aware availability (REDIS_KEYS + CLAUDE + memória)"
```

---

## Notas de execução

- **Sem rebuild Docker:** desenvolver/testar em modo host (`dev:local`), lendo o Redis do container (as chaves `app:Device:State:*` são as MESMAS — não há sufixo `-local` para esta leitura).
- **Não tocar** nos testes existentes do `AgentStateService` — a injeção é opcional e a suíte atual deve continuar verde (gate de back-compat).
- **Ordem no boot importa:** DeviceStateService construído ANTES do AgentStateService (injeção); subscribe ANTES de hydrate (não perder eventos).
- **Validação ao vivo (opcional, com autorização):** com um ramal logado, originar/atender uma chamada manual nesse ramal e confirmar no snapshot que ele sai da contagem de disponíveis enquanto `INUSE`, e volta ao ficar `NOT_INUSE`.
