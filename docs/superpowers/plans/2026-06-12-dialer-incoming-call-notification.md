# Dialer Incoming-Call Notification (toque → card, atendimento → modal) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** When a dialer call rings an agent's extension, show an incoming-call card preloaded with lead data; when the agent answers, auto-open the existing tabulation modal — all over the dialer's own `dialer-call` Redis channel, touching no homologated notification.

**Architecture:** The `ez-call-dialer` (publisher) emits `dialer-call` with a `phase` field in three moments: `ringing` (detected from the existing `DialBegin` → member-dial), `answered` (the existing answer publish, now tagged), and `cancelled` (when a rung extension loses/abandons). `ez-call-agent-ws` already routes `dialer-call` by `extension` (passthrough — verified, no change). The `ez-call-frontend` adds one `case "dialer-call"` to `use-agent-socket.ts` that drives a new incoming-call card on `ringing` and opens the existing `TabulationModal` on `answered`.

**Tech Stack:** Node 18 + Sequelize + `asterisk-manager` + Redis (dialer); `node:test` (dialer unit tests); Next.js 14 + TypeScript + SWR (frontend); raw `ws` (agent-ws).

**Spec:** `ez-call-dialer/docs/superpowers/specs/2026-06-12-dialer-incoming-call-notification-design.md`

**Status:** ✅ CONCLUÍDO + validado ao vivo (2026-06-12). Todas as tarefas executadas (dialer 140/140 testes, frontend tsc limpo). 2 ajustes pós-teste-ao-vivo: (1) card **FIXO** — cancelamento movido p/ fora do `_persistTransition`, só em answer (perdedores) + Hangup do canal raiz, NUNCA em `DialEnd` intermediário; (2) toast genérico `notification-call`/`DISC_` suprimido enquanto há toque do discador ativo (`dialerRingActiveRef`). Card posicionado no canto superior direito (`fixed top-20 right-4`). NÃO commitado (workspace não-git).

**Key invariants (do NOT violate):**
- The ring notification is **informative only** — it NEVER locks the agent. The DND + `DIALER-TABULATION` pause stays exactly where it is today (`DialerService._handleAnswered`, on answer).
- The persisted `extension`/`agent_id` on the attempt is **unchanged** — predictive still records `extension` only at ANSWERED. The ring target is transient (in-memory Sets), never written to the DB.
- The "winner" of a ring (whose card becomes the modal) is `attempt.agentExtension` — the SAME value the existing `answered` publish uses. Ring cancellation is consistent with answer attribution.
- This feature touches ONLY the `dialer-call` channel. `notification-call`, `notification`, `device-state-change`, `dnd-call-hangup`, agent login/pause/lock events are NOT modified.

**Environment note (not git):** This workspace is not a git repository. The "Commit" steps below are written as `git add`/`git commit` per the plan template, but since `git` is unavailable here, treat each "Commit" step as a **checkpoint** (run the verification, confirm green, move on). Do not attempt `git init`.

---

## File Structure

| File | Responsibility | Action |
|---|---|---|
| `ez-call-dialer/src/services/dialerCallPayload.js` | Pure builders for the 3 `dialer-call` payloads + `displayFields` (Fase 1 fixed: Telefone/Nome/Campanha) | Create |
| `ez-call-dialer/test/dialerCallPayload.test.js` | Unit tests for the pure builders | Create |
| `ez-call-dialer/src/state/CallTracker.js` | Add `onRinging`/`onRingCancelled` hooks, `_ringEmitted`/`_ringCancelled` Sets, ring emit on `DialBegin`, cancel resolution on transition | Modify |
| `ez-call-dialer/test/CallTracker.ringing.test.js` | Unit tests for ring emit + cancel logic | Create |
| `ez-call-dialer/src/DialerService.js` | Wire `onRinging`/`onRingCancelled`; add `_handleRinging`/`_handleRingCancelled`; tag answered publish with `phase:"answered"` | Modify |
| `ez-call-frontend/src/types/dialer.ts` | `DialerCallPhase`, `DialerCallContent`, `DialerCallDisplayField`, `DialerRingingCall` | Modify |
| `ez-call-frontend/src/hooks/use-agent-socket.ts` | `case "dialer-call"`, ringing/answered state, new return fields | Modify |
| `ez-call-frontend/src/modules/operator/dialer-incoming-card.tsx` | Presentational incoming-call card | Create |
| `ez-call-frontend/src/modules/operator/operator-dashboard.tsx` | Render card; modal `call={tabulating ?? socket.dialerAnsweredCall}`; clear on close/save | Modify |
| `ez-call-agent-ws/src/index.js` | VERIFY passthrough of `phase`/`displayFields` (likely no change) | Verify |

---

## Phase A — Dialer backend

### Task 1: Pure `dialer-call` payload builders

**Files:**
- Create: `ez-call-dialer/src/services/dialerCallPayload.js`
- Test: `ez-call-dialer/test/dialerCallPayload.test.js`

- [ ] **Step 1: Write the failing test**

Create `ez-call-dialer/test/dialerCallPayload.test.js`:

```js
const { test } = require("node:test");
const assert = require("node:assert/strict");
const {
  buildDisplayFields,
  buildRingingPayload,
  buildCancelledPayload,
} = require("../src/services/dialerCallPayload");

test("buildDisplayFields: Fase 1 fixa (telefone, nome, campanha)", () => {
  const fields = buildDisplayFields({
    phoneNumber: "34999998888",
    leadName: "João Silva",
    campaignName: "Cobrança Maio",
  });
  assert.deepEqual(fields, [
    { label: "Telefone", value: "34999998888" },
    { label: "Nome", value: "João Silva" },
    { label: "Campanha", value: "Cobrança Maio" },
  ]);
});

test("buildDisplayFields: omite valores vazios (exceto telefone sempre)", () => {
  const fields = buildDisplayFields({
    phoneNumber: "34999998888",
    leadName: null,
    campaignName: "",
  });
  assert.deepEqual(fields, [{ label: "Telefone", value: "34999998888" }]);
});

test("buildRingingPayload: roteia pelo ramal + content phase=ringing com displayFields", () => {
  const p = buildRingingPayload({
    attemptId: 4567,
    leadId: 890,
    campaignId: 12,
    campaignName: "Cobrança Maio",
    agentExtension: "1001",
    number: "34999998888",
    lead: { id: 890, name: "João Silva", external_reference: "CTR-77" },
  });
  assert.equal(p.extension, "1001");
  assert.equal(p.content.phase, "ringing");
  assert.equal(p.content.attemptId, 4567);
  assert.equal(p.content.phoneNumber, "34999998888");
  assert.deepEqual(p.content.lead, {
    id: 890,
    name: "João Silva",
    externalReference: "CTR-77",
  });
  assert.equal(p.content.displayFields.length, 3);
  assert.deepEqual(p.content.displayFields[1], { label: "Nome", value: "João Silva" });
});

test("buildRingingPayload: lead ausente cai em { id: leadId }", () => {
  const p = buildRingingPayload({
    attemptId: 1,
    leadId: 2,
    campaignId: 3,
    campaignName: null,
    agentExtension: "1001",
    number: "34988887777",
    lead: null,
  });
  assert.deepEqual(p.content.lead, { id: 2 });
  assert.equal(p.content.displayFields.length, 1); // só telefone
});

test("buildCancelledPayload: payload mínimo phase=cancelled", () => {
  const p = buildCancelledPayload({ attemptId: 4567, extension: "1001" });
  assert.deepEqual(p, {
    extension: "1001",
    content: { phase: "cancelled", extension: "1001", attemptId: 4567 },
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd ez-call-dialer && node --test test/dialerCallPayload.test.js`
Expected: FAIL — `Cannot find module '../src/services/dialerCallPayload'`.

- [ ] **Step 3: Write the implementation**

Create `ez-call-dialer/src/services/dialerCallPayload.js`:

```js
/**
 * dialerCallPayload
 *
 * Construtores PUROS dos 3 payloads do canal Redis `dialer-call` (toque/atendimento/
 * cancelamento). Mantém o DialerService fino e os shapes testáveis sem AMI/Redis/banco.
 * `displayFields` é o array genérico exibido no card de toque — Fase 1 é FIXA
 * (Telefone/Nome/Campanha); a Fase 2 (campos configuráveis) só troca QUEM preenche,
 * sem mudar este contrato.
 *
 * @module services/dialerCallPayload
 */

/** Monta os campos exibidos no card de toque. Telefone sempre; nome/campanha só se houver. */
function buildDisplayFields({ phoneNumber, leadName, campaignName }) {
  const fields = [];
  if (phoneNumber) fields.push({ label: "Telefone", value: String(phoneNumber) });
  if (leadName) fields.push({ label: "Nome", value: String(leadName) });
  if (campaignName) fields.push({ label: "Campanha", value: String(campaignName) });
  return fields;
}

/** Payload da fase `ringing` (toque no ramal). `extension` no topo = roteamento do agent-ws. */
function buildRingingPayload({ attemptId, leadId, campaignId, campaignName, agentExtension, number, lead }) {
  return {
    extension: agentExtension,
    content: {
      phase: "ringing",
      extension: agentExtension,
      attemptId,
      leadId,
      campaignId,
      campaignName: campaignName || null,
      phoneNumber: number,
      lead: lead
        ? { id: Number(lead.id), name: lead.name, externalReference: lead.external_reference }
        : { id: leadId },
      displayFields: buildDisplayFields({
        phoneNumber: number,
        leadName: lead ? lead.name : null,
        campaignName,
      }),
    },
  };
}

/** Payload da fase `cancelled` (ramal parou de tocar sem atender). Mínimo — só p/ fechar o card. */
function buildCancelledPayload({ attemptId, extension }) {
  return {
    extension,
    content: { phase: "cancelled", extension, attemptId },
  };
}

module.exports = { buildDisplayFields, buildRingingPayload, buildCancelledPayload };
```

- [ ] **Step 4: Run test to verify it passes**

Run: `cd ez-call-dialer && node --test test/dialerCallPayload.test.js`
Expected: PASS — 5 tests, 0 failures.

- [ ] **Step 5: Commit (checkpoint)**

```bash
git add ez-call-dialer/src/services/dialerCallPayload.js ez-call-dialer/test/dialerCallPayload.test.js
git commit -m "feat(dialer): pure dialer-call payload builders (ringing/cancelled + displayFields)"
```

---

### Task 2: CallTracker — emit `onRinging` on the member-dial

**Files:**
- Modify: `ez-call-dialer/src/state/CallTracker.js`
- Test: `ez-call-dialer/test/CallTracker.ringing.test.js`

- [ ] **Step 1: Write the failing test**

Create `ez-call-dialer/test/CallTracker.ringing.test.js`:

```js
const { test } = require("node:test");
const assert = require("node:assert/strict");
const CallTracker = require("../src/state/CallTracker");

const NOOP_LOG = { info() {}, warn() {}, debug() {}, error() {} };

// Wires onRinging/onRingCancelled into arrays + a no-op onStateChange (needed so
// _persistTransition runs the ring-resolution on ANSWERED/terminal transitions).
function makeTracker() {
  const rings = [];
  const cancels = [];
  const t = new CallTracker({
    log: NOOP_LOG,
    retentionMs: 1000,
    onStateChange: () => {},
    onRinging: (info) => rings.push(info),
    onRingCancelled: (info) => cancels.push(info),
  });
  return { t, rings, cancels };
}

function wireLinkedId(t, attemptId, linkedid) {
  const attempt = t.attempts.get(attemptId);
  attempt.linkedid = linkedid;
  t.byLinkedId.set(linkedid, attemptId);
  return attempt;
}

test("Automático: DialBegin emite onRinging com o ramal conhecido (directExtension)", () => {
  const { t, rings } = makeTracker();
  const id = t.register({
    actionId: "e1", campaignId: 6, leadId: 2, number: "34991922846",
    attemptId: 555, agentExtension: "6666", directExtension: true,
  });
  wireLinkedId(t, id, "L-ext");
  // No Automático o DialBegin é o agente discando o tronco (destchannel = SIP/TARIFADOR).
  t.handleAmiEvent({ event: "DialBegin", linkedid: "L-ext", destchannel: "SIP/TARIFADOR/5536012034991922846" });
  assert.equal(rings.length, 1);
  assert.equal(rings[0].agentExtension, "6666");
  assert.equal(rings[0].attemptId, 555); // dbAttemptId
});

test("Preditivo: DialBegin da FILA p/ o membro (@from-queue) emite onRinging", () => {
  const { t, rings } = makeTracker();
  const id = t.register({ actionId: "q1", campaignId: 7, leadId: 1, number: "34988", attemptId: 777 });
  wireLinkedId(t, id, "L-q");
  t.handleAmiEvent({ event: "DialBegin", linkedid: "L-q", destchannel: "Local/6666@from-queue-0001" });
  assert.equal(rings.length, 1);
  assert.equal(rings[0].agentExtension, "6666");
});

test("Preditivo: DialBegin p/ o TRONCO (SIP/TARIFADOR) NÃO emite onRinging", () => {
  const { t, rings } = makeTracker();
  const id = t.register({ actionId: "q2", campaignId: 7, leadId: 1, number: "34988", attemptId: 778 });
  wireLinkedId(t, id, "L-q2");
  t.handleAmiEvent({ event: "DialBegin", linkedid: "L-q2", destchannel: "SIP/TARIFADOR/5536012034988" });
  assert.equal(rings.length, 0);
});

test("onRinging é idempotente por ramal (DialBegin repetido do mesmo membro não duplica)", () => {
  const { t, rings } = makeTracker();
  const id = t.register({ actionId: "q3", campaignId: 7, leadId: 1, number: "34988", attemptId: 779 });
  wireLinkedId(t, id, "L-q3");
  t.handleAmiEvent({ event: "DialBegin", linkedid: "L-q3", destchannel: "Local/6666@from-queue-0001" });
  t.handleAmiEvent({ event: "DialBegin", linkedid: "L-q3", destchannel: "Local/6666@from-queue-0001" });
  assert.equal(rings.length, 1);
});

test("DRY_RUN (sem dbAttemptId) NÃO emite onRinging", () => {
  const { t, rings } = makeTracker();
  const id = t.register({ actionId: "q4", campaignId: 7, leadId: 1, number: "34988" }); // sem attemptId
  wireLinkedId(t, id, "L-q4");
  t.handleAmiEvent({ event: "DialBegin", linkedid: "L-q4", destchannel: "Local/6666@from-queue-0001" });
  assert.equal(rings.length, 0);
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd ez-call-dialer && node --test test/CallTracker.ringing.test.js`
Expected: FAIL — `rings.length` is 0 (no `onRinging` wired yet); first test asserts 1.

- [ ] **Step 3: Implement — constructor hooks**

In `ez-call-dialer/src/state/CallTracker.js`, change the constructor signature (line 57) from:

```js
  constructor({ retentionMs, log, onAsteriskIds = null, onStateChange = null, onAnswered = null, onAttemptFailed = null, onCallEnded = null }) {
```

to:

```js
  constructor({ retentionMs, log, onAsteriskIds = null, onStateChange = null, onAnswered = null, onAttemptFailed = null, onCallEnded = null, onRinging = null, onRingCancelled = null }) {
```

Then, immediately after the `this.onCallEnded = onCallEnded;` assignment (line 90), add:

```js

    // Hook opcional disparado quando a fila/automático TOCA o ramal de um agente (Etapa 1 —
    // notificação de toque, ANTES do atendimento). DialerService liga ao _handleRinging →
    // publica dialer-call phase=ringing. INFORMATIVO: NÃO trava o agente. Só dispara com
    // dbAttemptId (chamada real; espelha o guard do onAnswered).
    //   onRinging({ attemptId(db), leadId, campaignId, agentExtension, number })
    this.onRinging = onRinging;

    // Hook opcional disparado quando um ramal que estava tocando PARA de tocar sem virar o
    // atendente (perdedor de ringall, abandono, no-answer). DialerService → _handleRingCancelled
    // → publica dialer-call phase=cancelled (fecha o card). Só p/ ramais que receberam onRinging.
    //   onRingCancelled({ attemptId(db), extension })
    this.onRingCancelled = onRingCancelled;
```

- [ ] **Step 4: Implement — per-attempt ring Sets**

In `register()`, inside the `attempt` object literal, after the `lastError: null,` line (line 160), add:

```js
      // Etapa 1 (notificação de toque): ramais que JÁ receberam onRinging / onRingCancelled
      // para este attempt. Transitórios (só UI) — nunca persistidos no banco.
      _ringEmitted: new Set(),
      _ringCancelled: new Set(),
```

- [ ] **Step 5: Implement — `_emitRinging` helper**

In `CallTracker.js`, add this method right after `_persistTransition` ends (after line 290, before `_timingFields`):

```js

  /**
   * Etapa 1 — dispara onRinging para um ramal que a fila/automático começou a tocar.
   * Idempotente por ramal. Só com dbAttemptId (chamada real) — espelha o guard do onAnswered.
   */
  _emitRinging(attempt, extension) {
    if (!this.onRinging || !attempt.dbAttemptId || !extension) return;
    if (attempt._ringEmitted.has(extension)) return;
    attempt._ringEmitted.add(extension);
    Promise.resolve(
      this.onRinging({
        attemptId: attempt.dbAttemptId,
        leadId: attempt.leadId,
        campaignId: attempt.campaignId,
        agentExtension: extension,
        number: attempt.number,
      })
    ).catch((err) => this.log.warn(`[tracker] onRinging hook falhou (attempt db#${attempt.dbAttemptId}): ${err.message}`));
  }
```

- [ ] **Step 6: Implement — emit on `DialBegin`**

In `handleAmiEvent`, replace the entire `case "DialBegin":` block (lines 490-505) with:

```js
      case "DialBegin":
        // Iniciou Dial. Em FILA (Preditivo, directExtension=false) o destchannel é o ramal de DESTINO
        // (o agente) → extrai. Em callExtension (AUTOMÁTICO, directExtension=true) o agente é a ORIGEM e o
        // destchannel é o TRONCO (SIP/TARIFADOR) discando o lead → NÃO extrair (o agentExtension já veio
        // conhecido do register). Guard por directExtension (a flag da topologia), não pela presença do
        // agentExtension — mais preciso e cobre o caso de agentExtension vazio.
        if (event.destchannel && !attempt.directExtension) {
          const m = event.destchannel.match(/\/([0-9A-Za-z_-]+?)(?:-|@|$)/);
          if (m) attempt.agentExtension = m[1];
        }
        if (attempt.state === "ORIGINATED" || attempt.state === "REGISTERED") {
          attempt.ringing_at = Date.now(); // marco p/ ring_seconds (tocou até atender)
          attempt.state = "RINGING";
          this._persistTransition(attempt);
        }
        // Etapa 1 — notificação de toque. Automático: ramal-alvo direto (directExtension).
        // Preditivo: SÓ o Dial da FILA p/ o membro (destchannel @from-queue) — o Dial p/ o
        // tronco (SIP/TARIFADOR) é ignorado para não notificar "TARIFADOR". NÃO persiste nada.
        {
          let ringExt = null;
          if (attempt.directExtension) {
            ringExt = attempt.agentExtension || null;
          } else if (event.destchannel && /@from-queue/i.test(event.destchannel)) {
            ringExt = attempt.agentExtension || null;
          }
          if (ringExt) this._emitRinging(attempt, ringExt);
        }
        break;
```

- [ ] **Step 7: Run test to verify it passes**

Run: `cd ez-call-dialer && node --test test/CallTracker.ringing.test.js`
Expected: PASS — 5 tests, 0 failures.

- [ ] **Step 8: Run the full CallTracker suite to confirm no regression**

Run: `cd ez-call-dialer && node --test test/CallTracker.*.test.js`
Expected: PASS — all existing CallTracker tests still green.

- [ ] **Step 9: Commit (checkpoint)**

```bash
git add ez-call-dialer/src/state/CallTracker.js ez-call-dialer/test/CallTracker.ringing.test.js
git commit -m "feat(dialer): CallTracker emits onRinging on member-dial (DialBegin), informative only"
```

---

### Task 3: CallTracker — cancel rings on answer/terminal

**Files:**
- Modify: `ez-call-dialer/src/state/CallTracker.js`
- Test: `ez-call-dialer/test/CallTracker.ringing.test.js` (extend)

- [ ] **Step 1: Write the failing tests (append to the ringing test file)**

Append to `ez-call-dialer/test/CallTracker.ringing.test.js`:

```js
test("ANSWERED cancela quem tocou e NÃO é o atendente (agentExtension)", () => {
  const { t, rings, cancels } = makeTracker();
  const id = t.register({ actionId: "q5", campaignId: 7, leadId: 1, number: "34988", attemptId: 901 });
  wireLinkedId(t, id, "L5");
  // dois membros tocam (ringall) → agentExtension acaba sendo o último Dial (7777)
  t.handleAmiEvent({ event: "DialBegin", linkedid: "L5", destchannel: "Local/6666@from-queue-0001" });
  t.handleAmiEvent({ event: "DialBegin", linkedid: "L5", destchannel: "Local/7777@from-queue-0001" });
  assert.equal(rings.length, 2);
  // atendimento (AgentConnect) → atendente = agentExtension corrente (7777)
  t.handleAmiEvent({ event: "AgentConnect", linkedid: "L5", channel: "SIP/7777-0001" });
  // o "perdedor" 6666 é cancelado; o atendente 7777 NÃO (o card vira modal via phase=answered)
  assert.equal(cancels.length, 1);
  assert.equal(cancels[0].extension, "6666");
  assert.equal(cancels[0].attemptId, 901);
});

test("Terminal sem atender (Hangup) cancela TODOS os ramais que tocaram", () => {
  const { t, cancels } = makeTracker();
  const id = t.register({ actionId: "q6", campaignId: 7, leadId: 1, number: "34988", attemptId: 902 });
  wireLinkedId(t, id, "L6");
  t.handleAmiEvent({ event: "DialBegin", linkedid: "L6", destchannel: "Local/6666@from-queue-0001" });
  t.handleAmiEvent({ event: "DialBegin", linkedid: "L6", destchannel: "Local/7777@from-queue-0001" });
  // ninguém atende → Hangup do canal raiz (uniqueid === linkedid) sem answered_at
  t.handleAmiEvent({ event: "Hangup", linkedid: "L6", uniqueid: "L6", cause: "16" });
  const exts = cancels.map((c) => c.extension).sort();
  assert.deepEqual(exts, ["6666", "7777"]);
});

test("Cancelamento é idempotente (não dispara 2x p/ o mesmo ramal)", () => {
  const { t, cancels } = makeTracker();
  const id = t.register({ actionId: "q7", campaignId: 7, leadId: 1, number: "34988", attemptId: 903 });
  wireLinkedId(t, id, "L7");
  t.handleAmiEvent({ event: "DialBegin", linkedid: "L7", destchannel: "Local/6666@from-queue-0001" });
  // abandono na fila + hangup — ambos terminais sem answer; só 1 cancel p/ 6666
  t.handleAmiEvent({ event: "QueueCallerAbandon", linkedid: "L7", queue: "100" });
  t.handleAmiEvent({ event: "Hangup", linkedid: "L7", uniqueid: "L7", cause: "16" });
  assert.equal(cancels.filter((c) => c.extension === "6666").length, 1);
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd ez-call-dialer && node --test test/CallTracker.ringing.test.js`
Expected: FAIL — the 3 new tests fail (`cancels.length` is 0; no cancel logic yet).

- [ ] **Step 3: Implement — terminal-states constant**

In `ez-call-dialer/src/state/CallTracker.js`, after the `PURGEABLE_TERMINAL_STATES` Set (line 54), add:

```js

// Estados em que um attempt terminou SEM atender → todos os ramais que tocaram devem ter o
// card fechado (phase=cancelled). HUNG_UP implica atendimento (tratado pelo ramo answered_at),
// incluído por robustez.
const RING_TERMINAL_STATES = new Set([
  "NO_ANSWER", "NOANSWER", "BUSY", "CONGESTION", "CANCEL", "CANCELED", "FAILED", "ABANDONED", "HUNG_UP",
]);
```

- [ ] **Step 4: Implement — `_emitRingCancelled` + `_resolveRingingOnTransition`**

In `CallTracker.js`, right after the `_emitRinging` method added in Task 2, add:

```js

  /**
   * Etapa 1 — dispara onRingCancelled para um ramal que parou de tocar sem atender.
   * Só p/ ramais que receberam onRinging; idempotente.
   */
  _emitRingCancelled(attempt, extension) {
    if (!this.onRingCancelled || !attempt.dbAttemptId || !extension) return;
    if (!attempt._ringEmitted.has(extension)) return; // nunca tocou → nada a cancelar
    if (attempt._ringCancelled.has(extension)) return;
    attempt._ringCancelled.add(extension);
    Promise.resolve(
      this.onRingCancelled({ attemptId: attempt.dbAttemptId, extension })
    ).catch((err) => this.log.warn(`[tracker] onRingCancelled hook falhou (attempt db#${attempt.dbAttemptId}): ${err.message}`));
  }

  /**
   * Resolve os cards de toque numa transição: se a chamada ATENDEU, cancela todos os ramais
   * que tocaram EXCETO o atendente (agentExtension — mesmo valor que o onAnswered usa). Se
   * terminou SEM atender, cancela TODOS. O atendente NÃO é cancelado: seu card vira modal via
   * phase=answered no front.
   */
  _resolveRingingOnTransition(attempt) {
    if (!attempt._ringEmitted || attempt._ringEmitted.size === 0) return;
    if (attempt.answered_at) {
      for (const ext of attempt._ringEmitted) {
        if (ext !== attempt.agentExtension) this._emitRingCancelled(attempt, ext);
      }
    } else if (RING_TERMINAL_STATES.has(attempt.state)) {
      for (const ext of attempt._ringEmitted) this._emitRingCancelled(attempt, ext);
    }
  }
```

- [ ] **Step 5: Implement — call `_resolveRingingOnTransition` from `_persistTransition`**

In `_persistTransition`, immediately after the guard `if (!this.onStateChange || !attempt.dbAttemptId) return;` (line 254), add a line so ring resolution runs on EVERY transition (answer/terminal), before the dedup early-return:

```js
  _persistTransition(attempt) {
    if (!this.onStateChange || !attempt.dbAttemptId) return;

    // Etapa 1 — resolve os cards de toque (cancela perdedores no atendimento; cancela todos
    // num terminal sem atender). Roda antes do dedup p/ disparar em qualquer transição.
    this._resolveRingingOnTransition(attempt);

    const map = this._stateToPatch(attempt);
```

- [ ] **Step 6: Run the test to verify it passes**

Run: `cd ez-call-dialer && node --test test/CallTracker.ringing.test.js`
Expected: PASS — 8 tests total, 0 failures.

- [ ] **Step 7: Run the full dialer suite to confirm no regression**

Run: `cd ez-call-dialer && node --test test/*.test.js`
Expected: PASS — all tests green (existing suite + the 2 new files).

- [ ] **Step 8: Commit (checkpoint)**

```bash
git add ez-call-dialer/src/state/CallTracker.js ez-call-dialer/test/CallTracker.ringing.test.js
git commit -m "feat(dialer): CallTracker cancels rings on answer (losers) and terminal-no-answer (all)"
```

---

### Task 4: DialerService — wire hooks + publish phases

**Files:**
- Modify: `ez-call-dialer/src/DialerService.js`

(No unit test — `DialerService` is an orchestrator with AMI/Redis/DB deps; the project verifies it live. The pure builders are covered by Task 1; the tracker logic by Tasks 2-3. Live smoke is Task 5.)

- [ ] **Step 1: Import the payload builders**

At the top of `ez-call-dialer/src/DialerService.js`, near the other `require`s, add:

```js
const { buildRingingPayload, buildCancelledPayload } = require("./services/dialerCallPayload");
```

(Place it alongside the existing service/util requires at the top of the file.)

- [ ] **Step 2: Wire the new hooks**

In `DialerService.js`, right after the line `this.callTracker.onAnswered = (info) => this._handleAnswered(info);` (line 257), add:

```js
    // Liga os hooks de TOQUE (Etapa 1) → publica dialer-call phase=ringing/cancelled no Redis.
    // INFORMATIVO: ao contrário do onAnswered, NÃO trava o agente.
    this.callTracker.onRinging = (info) => this._handleRinging(info);
    this.callTracker.onRingCancelled = (info) => this._handleRingCancelled(info);
```

- [ ] **Step 3: Add `phase:"answered"` to the existing answered publish**

In `_handleAnswered`, in the `payload.content` object (starting line 495), add `phase: "answered",` as the first property of `content`:

```js
    // 2) PUBLICAR dialer-call (push do form ao painel). Payload mínimo — fields vêm via API no front.
    const payload = {
      extension: agentExtension,
      content: {
        phase: "answered",
        extension: agentExtension,
        attemptId,
        leadId,
        campaignId,
        campaignName: campaign ? campaign.name : null,
        phoneNumber: number,
        lead: lead
          ? { id: Number(lead.id), name: lead.name, externalReference: lead.external_reference }
          : { id: leadId },
      },
    };
```

- [ ] **Step 4: Add `_handleRinging` and `_handleRingCancelled` methods**

In `DialerService.js`, immediately after the `_handleAnswered` method ends (after line 509, before `async stop(signal)`), add:

```js

  /**
   * Etapa 1 (toque) — chamado pelo CallTracker quando a fila/automático toca o ramal de um
   * agente (hook onRinging). Carrega nome do lead + nome da campanha e publica dialer-call
   * phase=ringing (o front abre o card). NÃO trava o agente (informativo). Tolerante a erro.
   */
  async _handleRinging({ attemptId, leadId, campaignId, agentExtension, number }) {
    if (!agentExtension) return;
    let campaign = null;
    let lead = null;
    try {
      campaign = await this.models.Campaign.findByPk(campaignId);
      lead = await this.models.CampaignLead.findByPk(leadId);
    } catch (err) {
      this.log.warn(`[ringing] falha ao carregar campanha/lead (attempt=${attemptId}): ${err.message}`);
    }
    const payload = buildRingingPayload({
      attemptId,
      leadId,
      campaignId,
      campaignName: campaign ? campaign.name : null,
      agentExtension,
      number,
      lead,
    });
    await this.redisClient.publish("dialer-call", payload);
    this.log.info(`[ringing] dialer-call(ringing) publicado p/ ${agentExtension} (lead=${leadId} campanha=${campaignId})`);
  }

  /**
   * Etapa 1 (cancelamento) — chamado pelo CallTracker quando um ramal que estava tocando para
   * sem atender (hook onRingCancelled). Publica dialer-call phase=cancelled (fecha o card).
   * Payload mínimo, sem query.
   */
  async _handleRingCancelled({ attemptId, extension }) {
    if (!extension) return;
    await this.redisClient.publish("dialer-call", buildCancelledPayload({ attemptId, extension }));
    this.log.debug(`[ringing] dialer-call(cancelled) publicado p/ ${extension} (attempt=${attemptId})`);
  }
```

- [ ] **Step 5: Lint check**

Run: `cd ez-call-dialer && node -c src/DialerService.js && node -c src/services/dialerCallPayload.js`
Expected: no output (syntax OK).

- [ ] **Step 6: Boot the dialer locally and confirm clean startup**

Run (infra must be up — see `ez-call-dialer/CLAUDE.md` "Como rodar"):
```bash
cd ez-call-dialer && npm run dev:local
```
Expected: the boot banner appears with no stack trace; the lines `MySQL conectado`, `Redis conectado`, `AMI Conectado`, `StreamListener iniciado` show. Leave it running for Task 5, or Ctrl-C and restart there.

- [ ] **Step 7: Commit (checkpoint)**

```bash
git add ez-call-dialer/src/DialerService.js
git commit -m "feat(dialer): publish dialer-call ringing/cancelled phases + tag answered with phase"
```

---

### Task 5: Live smoke — observe the 3 phases on Redis

**Files:** none (verification task). Confirms the `@from-queue` destchannel assumption and the phase publishes against the real Asterisk.

> ⚠️ Per `ez-call-dialer/CLAUDE.md`: in homologação the dialer usually runs LOCAL (`npm run dev:local`) with `DIALER_DRY_RUN=false` → REAL calls. Use a real test campaign and a connected test agent extension. `nodemon` reloads on `.js` change; if a change doesn't take effect, Ctrl-C and re-run `npm run dev:local`.

- [ ] **Step 1: Subscribe to the `dialer-call` channel**

In a separate terminal:
```bash
docker exec ez-call-redis sh -lc 'redis-cli -a "$REDIS_PASS" PSUBSCRIBE dialer-call'
```
Leave it streaming.

- [ ] **Step 2: Run a PREDICTIVE campaign call to a connected agent and watch the phases**

Activate a predictive test campaign with a discável lead and a logged-in agent on the queue. Watch the subscriber output.
Expected sequence on `dialer-call`:
1. A message with `"phase":"ringing"` and `"displayFields":[{"label":"Telefone",...},{"label":"Nome",...},{"label":"Campanha",...}]`, `extension` = the agent's ramal — emitted when the queue rings the member.
2. A message with `"phase":"answered"` and the same `attemptId` when the agent answers.

If step 1 never arrives but `answered` does, capture the raw `DialBegin` for the member dial:
```bash
docker logs --since 60s ez-call-dialer | grep -i 'DialBegin\|destchannel'
```
and confirm the member-dial `destchannel` actually contains `@from-queue`. If it uses a different signature (e.g. `SIP/<ext>` directly), adjust the `/@from-queue/i` gate in `CallTracker.js` (Task 2, Step 6) to match the real string and re-run. Document the confirmed signature in the spec's §10.

- [ ] **Step 3: Confirm the `cancelled` phase**

Trigger a no-answer (let the call ring out without the agent answering, or hang up the customer before answer). Expected: a `"phase":"cancelled"` message with the rung `extension` + `attemptId`.

- [ ] **Step 4: Run an AUTOMATIC campaign call and confirm ringing→answered**

Activate an automatic (callExtension) test campaign with an available agent. Expected: `"phase":"ringing"` (with the agent's ramal, when the agent→lead dial begins) then `"phase":"answered"` on bridge.

- [ ] **Step 5: Confirm the lock is unchanged**

After an `answered`, confirm the agent is locked exactly as before (DND + `DIALER-TABULATION` pause). Check the dialer log line `[answered] travado <ramal> (DND + QueuePause ...)`. The ring phase must NOT have produced any lock log.

- [ ] **Step 6: Checkpoint** — no commit (verification only). Record any `@from-queue` adjustment from Step 2 in the spec.

---

## Phase B — Frontend

> The frontend has no unit-test harness for socket hooks (project verifies via `tsc` + Playwright; see `ez-call-frontend/CLAUDE.md`). Each task gates on `npx tsc --noEmit` clean, then Task 10 does Playwright e2e. Access the panel via `http://localhost:88` (NOT `:3000` — cookie `SameSite` breaks the agent WS on Chrome).

### Task 6: Frontend types for the `dialer-call` payload

**Files:**
- Modify: `ez-call-frontend/src/types/dialer.ts`

- [ ] **Step 1: Add the payload types**

In `ez-call-frontend/src/types/dialer.ts`, immediately after the `DialerAgentCall` interface (ends line 646), add:

```ts
// ── Painel do operador: notificação de chamada do discador (canal `dialer-call`) ──

/** Fase do evento `dialer-call` (máquina de estados por `attemptId` no front). */
export type DialerCallPhase = "ringing" | "answered" | "cancelled";

/** Linha label→valor exibida no card de toque (Fase 1 fixa: Telefone/Nome/Campanha). */
export interface DialerCallDisplayField {
  label: string;
  value: string;
}

/** `content` do evento WS `dialer-call` (passthrough do payload publicado pelo dialer). */
export interface DialerCallContent {
  phase: DialerCallPhase;
  extension: string;
  attemptId: number;
  leadId?: number;
  campaignId?: number;
  campaignName?: string | null;
  phoneNumber?: string;
  lead?: { id: number; name?: string | null; externalReference?: string | null };
  displayFields?: DialerCallDisplayField[];
}

/** Estado do card de toque (fase `ringing`) consumido pelo `DialerIncomingCard`. */
export interface DialerRingingCall {
  attemptId: number;
  phoneNumber: string;
  campaignName: string | null;
  displayFields: DialerCallDisplayField[];
}
```

- [ ] **Step 2: Verify TypeScript compiles**

Run: `cd ez-call-frontend && npx tsc --noEmit`
Expected: no errors.

- [ ] **Step 3: Commit (checkpoint)**

```bash
git add ez-call-frontend/src/types/dialer.ts
git commit -m "feat(front): types for dialer-call notification payload (3 phases + displayFields)"
```

---

### Task 7: `use-agent-socket` — handle `dialer-call`

**Files:**
- Modify: `ez-call-frontend/src/hooks/use-agent-socket.ts`

- [ ] **Step 1: Import the new types + DialerAgentCall**

At the top of `ez-call-frontend/src/hooks/use-agent-socket.ts`, after the existing imports (after line 33), add:

```ts
import type {
  DialerAgentCall,
  DialerCallContent,
  DialerRingingCall,
} from "@/types/dialer";
```

- [ ] **Step 2: Extend the `AgentSocketState` interface**

In the `AgentSocketState` interface, after the `eventLate: boolean;` line (line 98), add:

```ts
  /**
   * Chamada do discador TOCANDO no ramal (fase `ringing`). Alimenta o
   * `DialerIncomingCard`. `null` quando não há toque ativo. Informativo —
   * NÃO trava a tela.
   */
  dialerRingingCall: DialerRingingCall | null;
  /**
   * Chamada do discador ATENDIDA (fase `answered`) — dispara a abertura
   * automática do `TabulationModal`. `null` quando não há.
   */
  dialerAnsweredCall: DialerAgentCall | null;
  /** Limpa `dialerAnsweredCall` (chamado ao fechar/salvar o modal). */
  clearDialerAnsweredCall: () => void;
```

- [ ] **Step 3: Add the state hooks**

In `useAgentSocket`, after the `const [dndAlert, setDndAlert] = useState(false);` line (line 154), add:

```ts
  const [dialerRingingCall, setDialerRingingCall] =
    useState<DialerRingingCall | null>(null);
  const [dialerAnsweredCall, setDialerAnsweredCall] =
    useState<DialerAgentCall | null>(null);
```

- [ ] **Step 4: Add the `case "dialer-call"` handler**

In the `switch (subject)` block, immediately before the `case "dnd-call-hangup":` (line 309), add:

```ts
        case "dialer-call": {
          // Canal EXCLUSIVO do discador (≠ `notification-call` genérico, intocado).
          // Máquina de estados por `attemptId`: ringing → card, answered → modal,
          // cancelled → fecha card. NÃO trava a tela (a trava é server-side, no atendimento).
          if (!content || typeof content !== "object") break;
          const c = content as Partial<DialerCallContent>;
          if (typeof c.attemptId !== "number") break;
          const attemptId = c.attemptId;
          if (c.phase === "ringing") {
            setDialerRingingCall({
              attemptId,
              phoneNumber: c.phoneNumber ?? "",
              campaignName: c.campaignName ?? null,
              displayFields: Array.isArray(c.displayFields) ? c.displayFields : [],
            });
            // Notificação nativa (aba oculta) — usa o `notify` já existente, sem
            // tocar no toast homologado `notification-call`.
            notifyRef.current(
              c.lead?.name || c.phoneNumber || "Chamada do discador",
              c.campaignName ? `Campanha: ${c.campaignName}` : "Chamada do discador.",
              { tag: "dialer-incoming" },
            );
          } else if (c.phase === "answered") {
            setDialerRingingCall((prev) =>
              prev && prev.attemptId === attemptId ? null : prev,
            );
            setDialerAnsweredCall({
              attempt_id: attemptId,
              campaign_id: c.campaignId ?? 0,
              campaign_name: c.campaignName ?? null,
              lead_id: c.leadId ?? 0,
              lead_name: c.lead?.name ?? null,
              external_reference: c.lead?.externalReference ?? null,
              phone: c.phoneNumber ?? "",
              status: "ANSWERED",
              answered_at: null,
              talk_seconds: 0,
              needs_tabulation: true,
              disposition_name: null,
            });
          } else if (c.phase === "cancelled") {
            setDialerRingingCall((prev) =>
              prev && prev.attemptId === attemptId ? null : prev,
            );
          }
          break;
        }
```

- [ ] **Step 5: Expose the new fields in the return**

In the `return { ... }` at the end of `useAgentSocket` (line 369), add the three fields (e.g. after `dismissDndAlert: () => setDndAlert(false),`):

```ts
    dialerRingingCall,
    dialerAnsweredCall,
    clearDialerAnsweredCall: () => setDialerAnsweredCall(null),
```

- [ ] **Step 6: Verify TypeScript compiles**

Run: `cd ez-call-frontend && npx tsc --noEmit`
Expected: no errors.

- [ ] **Step 7: Commit (checkpoint)**

```bash
git add ez-call-frontend/src/hooks/use-agent-socket.ts
git commit -m "feat(front): use-agent-socket handles dialer-call (ringing/answered/cancelled)"
```

---

### Task 8: `DialerIncomingCard` component

**Files:**
- Create: `ez-call-frontend/src/modules/operator/dialer-incoming-card.tsx`

- [ ] **Step 1: Create the component**

Create `ez-call-frontend/src/modules/operator/dialer-incoming-card.tsx`:

```tsx
/**
 * DialerIncomingCard
 *
 * Card de chamada entrante do discador (Etapa 1 — toque). Aparece enquanto o ramal
 * toca, mostrando os dados do lead (`displayFields`). Puro: função do estado
 * `dialerRingingCall` do `useAgentSocket`. Some quando o estado zera (atendimento
 * vira modal, ou cancelamento). NÃO trava a tela.
 *
 * @module modules/operator/dialer-incoming-card
 */

"use client";

import { PhoneIncoming } from "lucide-react";
import type { DialerRingingCall } from "@/types/dialer";

export function DialerIncomingCard({ call }: { call: DialerRingingCall | null }) {
  if (!call) return null;
  return (
    <div className="fixed bottom-4 right-4 z-50 w-80 rounded-xl border border-border bg-card p-4 shadow-xl">
      <div className="mb-3 flex items-center gap-2">
        <span className="relative flex h-9 w-9 items-center justify-center rounded-full bg-emerald-100 dark:bg-emerald-950/30">
          <PhoneIncoming
            size={18}
            className="text-emerald-600 dark:text-emerald-400"
          />
          <span className="absolute inset-0 rounded-full ring-2 ring-emerald-400/60 animate-ping" />
        </span>
        <div>
          <p className="text-sm font-semibold text-foreground">
            Chamada do discador
          </p>
          <p className="text-xs text-muted-foreground">chamando…</p>
        </div>
      </div>
      <dl className="space-y-1.5">
        {call.displayFields.map((f) => (
          <div key={f.label} className="flex justify-between gap-3 text-sm">
            <dt className="text-muted-foreground">{f.label}</dt>
            <dd className="truncate text-right font-medium text-foreground">
              {f.value}
            </dd>
          </div>
        ))}
      </dl>
    </div>
  );
}
```

- [ ] **Step 2: Verify TypeScript compiles**

Run: `cd ez-call-frontend && npx tsc --noEmit`
Expected: no errors.

- [ ] **Step 3: Commit (checkpoint)**

```bash
git add ez-call-frontend/src/modules/operator/dialer-incoming-card.tsx
git commit -m "feat(front): DialerIncomingCard presentational component"
```

---

### Task 9: Wire card + modal auto-open in the dashboard

**Files:**
- Modify: `ez-call-frontend/src/modules/operator/operator-dashboard.tsx`

- [ ] **Step 1: Import the card**

In `ez-call-frontend/src/modules/operator/operator-dashboard.tsx`, after the `import { TabulationModal } from "./tabulation-modal";` line (line 48), add:

```tsx
import { DialerIncomingCard } from "./dialer-incoming-card";
```

- [ ] **Step 2: Open the modal from the answered call (modal `call` prop)**

Change the `<TabulationModal>` render (lines 422-434). Replace `call={tabulating}` with the fallback, and clear the socket state on close/save:

```tsx
      <TabulationModal
        call={tabulating ?? socket.dialerAnsweredCall}
        onClose={() => {
          setTabulating(null);
          socket.clearDialerAnsweredCall();
        }}
        onSaved={() => {
          setTabulating(null);
          socket.clearDialerAnsweredCall();
          globalMutate(
            (key) =>
              typeof key === "string" &&
              key.startsWith("/painel-agentes/dialer/my-calls"),
            undefined,
            { revalidate: true },
          );
        }}
      />
```

- [ ] **Step 3: Render the incoming card**

Immediately after the closing `/>` of the `<TabulationModal>` block (after the new block from Step 2), add:

```tsx
      {/* Card de chamada entrante do discador (Etapa 1 — toque). Fixo no canto;
          some no atendimento (vira modal) ou no cancelamento. */}
      <DialerIncomingCard call={socket.dialerRingingCall} />
```

- [ ] **Step 4: Verify TypeScript compiles**

Run: `cd ez-call-frontend && npx tsc --noEmit`
Expected: no errors.

- [ ] **Step 5: Commit (checkpoint)**

```bash
git add ez-call-frontend/src/modules/operator/operator-dashboard.tsx
git commit -m "feat(front): render incoming card + auto-open tabulation modal on dialer answer"
```

---

### Task 10: Playwright e2e of the 4 states

**Files:** none (verification). Access via `http://localhost:88` logged in as a test agent on the operator dashboard.

> The frontend dev server is already running (`ez-call-frontend/CLAUDE.md`); HMR picks up the changes. Drive the WS by either (a) running real dialer calls (Phase A, Task 5 setup) or (b) publishing synthetic `dialer-call` messages to Redis — option (b) is deterministic for UI verification:
> ```bash
> # toque (ringing) p/ o ramal do agente logado (troque 1001 pelo ramal real)
> docker exec ez-call-redis sh -lc 'redis-cli -a "$REDIS_PASS" PUBLISH dialer-call "{\"extension\":\"1001\",\"content\":{\"phase\":\"ringing\",\"extension\":\"1001\",\"attemptId\":999001,\"leadId\":1,\"campaignId\":1,\"campaignName\":\"Smoke\",\"phoneNumber\":\"34999998888\",\"lead\":{\"id\":1,\"name\":\"Lead Smoke\"},\"displayFields\":[{\"label\":\"Telefone\",\"value\":\"34999998888\"},{\"label\":\"Nome\",\"value\":\"Lead Smoke\"},{\"label\":\"Campanha\",\"value\":\"Smoke\"}]}}"'
> ```

- [ ] **Step 1: ringing → card appears**

Publish the `ringing` message above. Expected: the `DialerIncomingCard` appears bottom-right showing Telefone / Nome / Campanha. Take a Playwright snapshot to confirm the three rows render.

- [ ] **Step 2: answered → card closes, modal opens**

Publish (same `attemptId`):
```bash
docker exec ez-call-redis sh -lc 'redis-cli -a "$REDIS_PASS" PUBLISH dialer-call "{\"extension\":\"1001\",\"content\":{\"phase\":\"answered\",\"extension\":\"1001\",\"attemptId\":999001,\"leadId\":1,\"campaignId\":1,\"campaignName\":\"Smoke\",\"phoneNumber\":\"34999998888\",\"lead\":{\"id\":1,\"name\":\"Lead Smoke\"}}}"'
```
Expected: the card disappears and the `TabulationModal` opens (it will fetch the form via `GET /painel-agentes/dialer/attempts/999001/tabulation`; for synthetic ids the fetch may 404 — that's fine for verifying the OPEN behavior; use a real attempt id for the full form). Verify the modal mounts with the lead header.

- [ ] **Step 3: cancelled → card closes (no modal)**

Re-publish `ringing` (Step 1), then publish:
```bash
docker exec ez-call-redis sh -lc 'redis-cli -a "$REDIS_PASS" PUBLISH dialer-call "{\"extension\":\"1001\",\"content\":{\"phase\":\"cancelled\",\"extension\":\"1001\",\"attemptId\":999001}}"'
```
Expected: the card disappears and NO modal opens.

- [ ] **Step 4: cancelled for a DIFFERENT attemptId is ignored**

Publish `ringing` (attemptId 999001), then a `cancelled` with `attemptId: 999002`. Expected: the card stays (mismatched attemptId ignored).

- [ ] **Step 5: close modal does NOT unlock (manual flow intact)**

With the modal open from a REAL answered dialer call, close it without tabulating. Expected: the agent stays paused (DIALER-TABULATION) and the call still appears in "Minhas chamadas" with the pending badge. Submitting the tabulation there unlocks (existing behavior — unchanged).

- [ ] **Step 6: Final tsc gate**

Run: `cd ez-call-frontend && npx tsc --noEmit`
Expected: no errors.

---

## Phase C — agent-ws

### Task 11: Verify `dialer-call` passthrough of `phase`/`displayFields`

**Files:**
- Verify (modify only if needed): `ez-call-agent-ws/src/index.js`

- [ ] **Step 1: Read the `dialer-call` listener**

Open `ez-call-agent-ws/src/index.js` around the `onDialerCallListener` (the function subscribed to `dialer-call`, near line 305-318). Confirm it does `sendMessageToExtension(extension, "dialer-call", content)` — i.e. forwards the whole `content` object untouched.

- [ ] **Step 2: Confirm it does not strip unknown fields**

Verify the handler does NOT pick specific keys from `content` (e.g. no `const { leadId } = content` then re-send a reduced object). If it forwards `content` as-is, `phase` and `displayFields` ride along — NO change needed.

- [ ] **Step 3 (only if it reshapes content): forward the full content**

If the handler reconstructs a reduced object, change it to forward `content` verbatim:
```js
sendMessageToExtension(extension, "dialer-call", content);
```
Restart the container after editing (`docker restart ez-call-agent-ws`) — see `ez-call-agent-ws/CLAUDE.md` (the compose build may be stale; deploy via `docker cp` + restart if needed).

- [ ] **Step 4: Confirm end-to-end delivery**

With the frontend open and the dialer (or synthetic publish) sending the 3 phases, confirm the browser receives `{subject:"dialer-call", content:{phase,...}}` for each phase. Use the agent-ws log line `[dialer-call] entregue ao ramal <ext>` and the card/modal behavior from Task 10.

- [ ] **Step 5: Commit (checkpoint, only if changed)**

```bash
git add ez-call-agent-ws/src/index.js
git commit -m "fix(agent-ws): forward full dialer-call content (phase/displayFields passthrough)"
```

---

## Self-Review

**Spec coverage:**
- §2 escopo (Preditivo+Automático, URA fora) → Tasks 2-3 emit only for `directExtension` (automático) or `@from-queue` (preditivo); URA attempts (`kind==="URA"`) never hit `DialBegin`-member nor AgentConnect, so no ring. ✓
- §4 invariantes (card não trava / fechar≠destrava / extension não persistido) → ring path never calls AMI lock (Task 4 `_handleRinging` has no lock); modal close clears socket state but does not POST (Task 9); ring extension lives only in `_ringEmitted`/`_ringCancelled` Sets, never in `_stateToPatch` (Tasks 2-3). ✓
- §5 contrato 3 fases + displayFields → Task 1 builders + Task 4 publishes + Task 6 types. ✓
- §6 mudanças dialer → Tasks 2-4. (Refinement: ring detected via existing `DialBegin`@from-queue instead of `AgentCalled`; no StreamListener change needed — documented in plan header insight + Task 5 verifies the `@from-queue` signature live.) ✓
- §7 agent-ws passthrough → Task 11. ✓
- §8 frontend (case/card/modal/coexistence) → Tasks 6-10. ✓
- §9 casos de borda (ringall losers, terminal-all, cancelled-mismatch ignored, TTL) → Task 3 tests + Task 10 Step 4. **Client TTL backstop:** NOT implemented in this plan (cancel coverage via answer/terminal transitions is comprehensive). If live testing (Task 5/10) reveals lingering cards in a ring-strategy edge, add a `setTimeout`-based auto-clear in the `ringing` branch of Task 7 as a follow-up. Noted, not silently dropped.

**Placeholder scan:** No TBD/TODO; every code step shows complete code. ✓

**Type consistency:** `dialerRingingCall`/`dialerAnsweredCall`/`clearDialerAnsweredCall` are defined in the interface (Task 7 Step 2), set as state (Step 3), and returned (Step 5) with matching names. `DialerRingingCall`/`DialerCallContent` defined in Task 6 are imported in Tasks 7-8. `buildRingingPayload`/`buildCancelledPayload` defined in Task 1 are imported in Task 4. Hook field names (`onRinging`/`onRingCancelled`) consistent across CallTracker constructor (Task 2), helpers (Tasks 2-3), and DialerService wiring (Task 4). ✓
