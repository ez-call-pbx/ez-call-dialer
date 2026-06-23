# Preditivo respeita pausa/status da fila no `available` — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** No Preditivo, contar como disponível só os membros que a fila realmente rotearia (`status===1 && !paused`), interseccionados com os 4 portões em memória — eliminando over-dial para ramais pausados na fila.

**Architecture:** `QueueRosterService` ganha um Map paralelo `memberStates` (o `rosters` Set fica intacto) com `{paused,status}` por ramal, populado no `updateFromSnapshot` (dado já vem no `QueueStatus` de todo tick). `AgentAvailabilityService.computeAvailable` (ramo stream, só Preditivo) passa a contar sobre `getRoutableExtensions`.

**Tech Stack:** Node 18, CommonJS, `node --test`. Sem migração, sem ez-call-api, sem frontend.

**Spec:** [`../specs/2026-06-05-dialer-predictive-queue-pause-design.md`](../specs/2026-06-05-dialer-predictive-queue-pause-design.md)

---

## Notas de execução (LEIA antes de começar)

- **`ez-call-dialer` NÃO é repositório git** → **não há `git commit`**. Onde o template falaria "commit", apenas conclua a task.
- **Testes:** `node --test` (`const { test } = require("node:test"); const assert = require("node:assert")`). Suíte inteira ao fim: `cd /Users/carlos/root/ezcall/versions/producao/v2/ez-call-dialer && node --test 2>&1 | grep -E "^# (tests|pass|fail)"`. Lint: `node --check <arquivo>`.
- **NÃO rodar/derrubar o dialer local** (nodemon do usuário pode estar rodando). **NÃO** fazer E2E ao vivo (é manual do usuário).
- **Escopo:** SÓ Preditivo. NÃO tocar Automático/URA. NÃO mudar o tipo do `this.rosters` (continua `Set`); o estado-de-fila vai num Map **paralelo** `memberStates` — senão `getExtensionToQueuesMap`/diff-log/união-do-DND (que iteram o valor como Set) quebram silenciosamente.
- **`status===1`** = `NotInUse` (livre) no glossário do `QueueMember`. `paused` e `status` já vêm normalizados (`QueueService._normalizeMember`: `status:number`, `paused:boolean`).

---

## File Structure

| Arquivo | Responsabilidade |
|---|---|
| `src/services/QueueRosterService.js` (modificar) | Map paralelo `memberStates` + popular no `updateFromSnapshot` + novo `getRoutableExtensions`. |
| `src/services/AgentAvailabilityService.js` (modificar) | Ramo stream conta sobre `getRoutableExtensions` + `reasoning` com exclusão de fila. |
| `test/QueueRosterService.routable.test.js` (criar) | Unit do roster. |
| `test/AgentAvailabilityService.routable.test.js` (criar) | Unit do computeAvailable (stream). |

---

## Task 1: `QueueRosterService` — estado-de-fila por membro + `getRoutableExtensions`

**Files:**
- Modify: `src/services/QueueRosterService.js`
- Test: `test/QueueRosterService.routable.test.js`

- [ ] **Step 1: Escrever o teste que falha**

Crie `test/QueueRosterService.routable.test.js`:

```js
// test/QueueRosterService.routable.test.js
const { test } = require("node:test");
const assert = require("node:assert");
const QueueRosterService = require("../src/services/QueueRosterService");

const noopLog = { info() {}, warn() {}, debug() {}, error() {} };

function svc() {
  return new QueueRosterService({ queueService: {}, queues: [], calibrationMs: 0, log: noopLog });
}

// membros como o QueueService entrega: location p/ extrair ramal + status:number + paused:boolean
function member(ext, status, paused) {
  return { location: `Local/${ext}@from-queue`, status, paused, queue: "100" };
}

test("updateFromSnapshot: getExtensions devolve TODOS os ramais (back-compat, inclui pausados)", () => {
  const s = svc();
  s.updateFromSnapshot({ queueName: "100", members: [member("6666", 1, true), member("6667", 1, false)] });
  const exts = s.getExtensions("100");
  assert.ok(exts instanceof Set);
  assert.deepStrictEqual([...exts].sort(), ["6666", "6667"]);
});

test("getRoutableExtensions: só status===1 && !paused", () => {
  const s = svc();
  s.updateFromSnapshot({
    queueName: "100",
    members: [
      member("6666", 1, true),   // pausado → fora
      member("6667", 1, false),  // NotInUse + não-pausado → entra
      member("6668", 2, false),  // InUse (status 2) → fora
      member("6669", 5, false),  // Unavailable → fora
    ],
  });
  const routable = s.getRoutableExtensions("100");
  assert.ok(routable instanceof Set);
  assert.deepStrictEqual([...routable], ["6667"]);
});

test("getRoutableExtensions: fila desconhecida → Set vazio", () => {
  const s = svc();
  assert.deepStrictEqual([...s.getRoutableExtensions("999")], []);
});

test("updateFromSnapshot: re-snapshot atualiza o estado (despausou → vira roteável)", () => {
  const s = svc();
  s.updateFromSnapshot({ queueName: "100", members: [member("6666", 1, true)] });
  assert.deepStrictEqual([...s.getRoutableExtensions("100")], []);
  s.updateFromSnapshot({ queueName: "100", members: [member("6666", 1, false)] });
  assert.deepStrictEqual([...s.getRoutableExtensions("100")], ["6666"]);
});
```

- [ ] **Step 2: Rodar e ver falhar**

Run: `cd /Users/carlos/root/ezcall/versions/producao/v2/ez-call-dialer && node --test test/QueueRosterService.routable.test.js`
Expected: FAIL — `s.getRoutableExtensions is not a function`.

- [ ] **Step 3: Implementar**

Em `src/services/QueueRosterService.js`, no `constructor`, adicione o Map paralelo logo após `this.rosters = new Map();`:

```js
    // Map<queueName, Set<extension>>
    this.rosters = new Map();
    // Map<queueName, Map<extension, { paused:boolean, status:number }>> — estado-de-fila por membro
    // (paralelo ao rosters p/ NÃO mudar o tipo do valor que os consumidores tratam como Set).
    this.memberStates = new Map();
    this.lastCalibratedAt = new Map();
```

No `updateFromSnapshot`, popular o `memberStates` junto do `Set` (substitua o corpo do loop + o `set`):

```js
  updateFromSnapshot(snapshot) {
    const queueName = snapshot.queueName;
    const extensions = new Set();
    const states = new Map();
    for (const m of snapshot.members) {
      const ext = this._extractExtension(m);
      if (ext) {
        extensions.add(ext);
        states.set(ext, { paused: !!m.paused, status: Number(m.status) });
      }
    }
    const previous = this.rosters.get(queueName);
    this.rosters.set(queueName, extensions);
    this.memberStates.set(queueName, states);
    this.lastCalibratedAt.set(queueName, Date.now());

    if (previous) {
      // Log diff: ramais entraram/saíram do roster
      const added = [...extensions].filter((e) => !previous.has(e));
      const removed = [...previous].filter((e) => !extensions.has(e));
      if (added.length > 0 || removed.length > 0) {
        this.log.info(`[roster:${queueName}] diff: +${added.join(",")} -${removed.join(",")} (total=${extensions.size})`);
      }
    } else {
      this.log.info(`[roster:${queueName}] inicial: ${extensions.size} membro(s) [${[...extensions].join(",")}]`);
    }
  }
```

Adicione o método novo logo após `getExtensions(queueName)`:

```js
  /**
   * Ramais que a FILA realmente rotearia: status===1 (NotInUse) E não-pausado.
   * Usado pelo pacing do Preditivo (computeAvailable) para não contar membro pausado.
   * Fila sem estado conhecido → Set vazio.
   */
  getRoutableExtensions(queueName) {
    const states = this.memberStates.get(queueName);
    if (!states) return new Set();
    const out = new Set();
    for (const [ext, st] of states.entries()) {
      if (st.status === 1 && st.paused === false) out.add(ext);
    }
    return out;
  }
```

- [ ] **Step 4: Rodar e ver passar**

Run: `node --test test/QueueRosterService.routable.test.js`
Expected: PASS (4/4). Depois `node --check src/services/QueueRosterService.js`.

---

## Task 2: `AgentAvailabilityService.computeAvailable` — contar só os roteáveis (stream)

**Files:**
- Modify: `src/services/AgentAvailabilityService.js`
- Test: `test/AgentAvailabilityService.routable.test.js`

- [ ] **Step 1: Escrever o teste que falha**

Crie `test/AgentAvailabilityService.routable.test.js`:

```js
// test/AgentAvailabilityService.routable.test.js
const { test } = require("node:test");
const assert = require("node:assert");
const AgentAvailabilityService = require("../src/services/AgentAvailabilityService");

const noopLog = { info() {}, warn() {}, debug() {}, error() {} };

// agentStateService fake: todos os ramais informados são "disponíveis" nos 4 portões,
// exceto os listados em `blocked` (simula DND/pausa de presença/device).
function fakeAgentState(blocked = []) {
  const block = new Set(blocked);
  return {
    isReady: true,
    getState: (e) => (block.has(e) ? "PAUSED" : "IDLE"),
    isInWrapup: () => false,
    countAvailable(exts) {
      return exts.reduce((acc, e) => (block.has(e) ? acc : acc + 1), 0);
    },
  };
}

// roster fake: getExtensions = todos; getRoutableExtensions = só os roteáveis informados.
function fakeRoster(all, routable) {
  return {
    getExtensions: () => new Set(all),
    getRoutableExtensions: () => new Set(routable),
  };
}

const snap = (queueName) => ({ queueName, counts: { availableMembers: 0, loggedMembers: 0, pausedMembers: 0, busyMembers: 0 } });

test("stream: conta só os roteáveis (membro pausado na fila NÃO entra)", () => {
  // roster tem 6666 (pausado na fila → fora dos roteáveis) e 6667 (roteável). Ambos IDLE em memória.
  const svc = new AgentAvailabilityService({
    agentStateService: fakeAgentState([]),
    queueRosterService: fakeRoster(["6666", "6667"], ["6667"]),
    log: noopLog,
  });
  const r = svc.computeAvailable(snap("100"), 0);
  assert.strictEqual(r.source, "stream");
  assert.strictEqual(r.available, 1);              // só 6667
  assert.match(r.reasoning, /routable=1/);
});

test("stream: roteável mas reprovado num portão em memória (DND) → não conta", () => {
  const svc = new AgentAvailabilityService({
    agentStateService: fakeAgentState(["6667"]),   // 6667 bloqueado (ex.: DND)
    queueRosterService: fakeRoster(["6666", "6667"], ["6667"]),
    log: noopLog,
  });
  const r = svc.computeAvailable(snap("100"), 0);
  assert.strictEqual(r.available, 0);              // roteável pela fila, mas bloqueado em memória
});

test("fallback snapshot inalterado quando roster vazio", () => {
  const svc = new AgentAvailabilityService({
    agentStateService: fakeAgentState([]),
    queueRosterService: fakeRoster([], []),         // roster vazio → cai no fallback
    log: noopLog,
  });
  const s = snap("100"); s.counts.availableMembers = 3;
  const r = svc.computeAvailable(s, 0);
  assert.strictEqual(r.source, "snapshot");
  assert.strictEqual(r.available, 3);
});
```

- [ ] **Step 2: Rodar e ver falhar**

Run: `node --test test/AgentAvailabilityService.routable.test.js`
Expected: FAIL no 1º caso — hoje conta sobre `getExtensions` (2 disponíveis), não sobre os roteáveis (esperado 1).

- [ ] **Step 3: Implementar**

Em `src/services/AgentAvailabilityService.js`, no `computeAvailable`, substitua o BLOCO do ramo stream (o `if (extensions.size > 0) { ... return { ..., source: "stream" }; }`) por:

```js
      const extensions = this.queueRosterService.getExtensions(queueName);
      if (extensions.size > 0) {
        // Conta só quem a FILA rotearia (status===1 && !paused) — interseção com os 4 portões em memória.
        // Membro pausado na fila (ou !NotInUse) é excluído ANTES dos portões, evitando over-dial.
        const exts = [...this.queueRosterService.getRoutableExtensions(queueName)];
        const available = this.agentStateService.countAvailable(exts, wrapupMs);
        const queueExcluded = extensions.size - exts.length;

        // Para o log: estado de cada ramal roteável (útil em poucos ramais).
        let detail = "";
        if (exts.length <= 8) {
          const states = exts.map((e) => `${e}=${this.agentStateService.getState(e)}`);
          detail = ` [${states.join(", ")}]`;
        }
        // Quantos ramais roteáveis estão em wrap-up (IDLE mas em cooldown) — diagnóstico.
        let wrapInfo = "";
        if (wrapupMs > 0) {
          const inWrap = exts.filter((e) => this.agentStateService.isInWrapup(e, wrapupMs)).length;
          wrapInfo = ` wrapup=${inWrap}`;
        }
        const reasoning =
          `queue=${queueName} roster=${extensions.size} routable=${exts.length} ` +
          `(queue-excl=${queueExcluded}: paused/!NotInUse) state-based → available=${available}${wrapInfo}${detail}`;
        this.log.debug(`[AgentAvailability] ${reasoning}`);
        return { available, reasoning, source: "stream" };
      }
```

(O `if (this.agentStateService && this.queueRosterService && this.agentStateService.isReady)` em volta e o ramo fallback `snapshot` ficam INALTERADOS. A condição `extensions.size > 0` continua usando o roster completo — assim, fila conhecida com todos pausados ainda toma o caminho stream e devolve `available=0`, em vez de cair no fallback.)

- [ ] **Step 4: Rodar e ver passar**

Run: `node --test test/AgentAvailabilityService.routable.test.js`
Expected: PASS (3/3). Depois `node --check src/services/AgentAvailabilityService.js`.

---

## Verificação final (após as 2 tasks)

- [ ] **Suíte completa verde:**
  ```bash
  cd /Users/carlos/root/ezcall/versions/producao/v2/ez-call-dialer
  node --check src/services/QueueRosterService.js src/services/AgentAvailabilityService.js
  node --test 2>&1 | grep -E "^# (tests|pass|fail)"
  ```
  Expected: `node --check` sem erro; suíte com **0 fail** (104 anteriores + 7 novos = 111).
- [ ] **Back-compat não-regredida:** `getExtensionToQueuesMap` e a união do refresh de DND continuam funcionando (iteram `rosters` como Set — inalterado). Confirme `node --check` + suíte (os testes de DND/roster existentes seguem verdes).

## E2E manual (usuário — ver spec §Testes)

- [ ] Campanha **Preditiva** ativa; pausar um membro na fila (reproduzir o 6666: `paused` + `Not in use`). No snapshot (`dialer:debug:snapshot`), a `campaigns[].formula`/`reasoning` mostra `routable=<menor>` e `queue-excl=N`; o ramal pausado **não** entra no `available` e não puxa discagem. Despausar → volta a contar.
  ```bash
  docker exec ez-call-redis sh -lc 'redis-cli -a "$REDIS_PASS" GET dialer:debug:snapshot' | jq '.campaigns[] | {id, available, formula}'
  ```

## Sync pós-implementação (ao final, fora das tasks)

- `ez-call-dialer/docs/AVAILABILITY.md`: na seção do Preditivo + tabela de portões, registrar que o `available` do stream agora exclui `paused`/`!NotInUse` da fila (antes dos 4 portões); atualizar o exemplo de `reasoning`.
- `ez-call-dialer/CLAUDE.md`: nota curta no resumo de disponibilidade (Preditivo respeita `QueueMember.paused`/`status`).
- Memória: registrar a correção (project) + relação com [[reference_dialer_availability_doc]] e [[feedback_check_analogous_cases_across_dialer_types]].
