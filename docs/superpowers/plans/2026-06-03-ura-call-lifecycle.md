# URA Call Lifecycle (broadcast) + trunk_prefix obrigatório — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Fazer o dialer registrar o desfecho de uma chamada URA (broadcast) — atendida (canal `Up`) → concluída; não-atendida → falha+retry — para a lead sair do limbo "discando"; e tornar `trunk_prefix` obrigatório em campanha URA.

**Architecture:** O `CallTracker` ganha um ramo guardado por `attempt.kind === "URA"`: `Newstate=Up` → `ANSWERED` (sem hooks de agente); `Hangup` após Up → `FINISHED`/`COMPLETED`/lead `COMPLETED`; `Hangup`/`DialEnd` sem Up → `NO_ANSWER`/`FAILED` → `PhonePromotion` (retry/exhaust). O `StreamListener` passa a repassar `Newstate`; o `ura/originate` marca `kind:"URA"`. Item B (prefixo obrigatório): validação no backend (422) + Zod required no front + gate em runtime no `DialerPipeline.runTick`.

**Tech Stack:** Node 18 (CommonJS, `node --test`); PHP 7.4 (Slim + Eloquent); Next/React/TypeScript + Zod.

**Spec:** `ez-call-dialer/docs/superpowers/specs/2026-06-03-ura-call-lifecycle-design.md`

---

## ⚠️ Calibração de testes
O `ez-call-dialer` usa `node --test` (test runner nativo). Há cobertura de `CallTracker` em `test/CallTracker.*.test.js` — espelhar esse estilo. Backend/Frontend sem runner aqui → gates `php -l` / `npx tsc --noEmit` + E2E manual.

## Commits
`ez-call-dialer` e `ez-call-api` **não são repositórios git**; `ez-call-frontend` é. `git commit` só quando o Carlos pedir — os passos de commit abaixo são marcadores (no dialer/api, pular).

## File Structure

| Arquivo | Ação | Responsabilidade |
|---|---|---|
| `ez-call-dialer/src/state/CallTracker.js` | modificar | ramo URA: `kind` no register; `Newstate Up`→ANSWERED; hangup-sem-answer→NO_ANSWER; `_stateToPatch` URA; guarda cenário 4 |
| `ez-call-dialer/test/CallTracker.ura.test.js` | criar | unit do ramo URA + regressão |
| `ez-call-dialer/src/pipeline/steps/ura/originate.js` | modificar | passar `kind:"URA"` nos dois `register` |
| `ez-call-dialer/src/listeners/StreamListener.js` | modificar | whitelist `Newstate` |
| `ez-call-dialer/src/pipeline/DialerPipeline.js` | modificar | gate runtime: URA sem `trunk_prefix` não disca |
| `ez-call-api/App/Controller/DialerCampaignController.php` | modificar | `validate()` exige `trunk_prefix` em URA (422) |
| `ez-call-frontend/src/modules/dialer/campaigns/campaign-validation.ts` | modificar | `trunk_prefix` required no ramo URA |

---

## Task 1: `CallTracker` — ramo URA + testes (TDD)

**Files:**
- Modify: `ez-call-dialer/src/state/CallTracker.js`
- Create: `ez-call-dialer/test/CallTracker.ura.test.js`

- [ ] **Step 1: Escrever os testes que falham**

Criar `ez-call-dialer/test/CallTracker.ura.test.js`:

```js
const { test } = require("node:test");
const assert = require("node:assert/strict");
const CallTracker = require("../src/state/CallTracker");

// Tracker com spies opcionais de persistência. Registramos com attemptId (db) para
// que _persistTransition dispare (ele é no-op sem dbAttemptId).
function makeTracker() {
  const calls = { stateChange: [], attemptFailed: [], warns: [] };
  const log = {
    info() {}, debug() {}, error() {},
    warn(msg) { calls.warns.push(msg); },
  };
  const t = new CallTracker({
    log,
    retentionMs: 1000,
    onStateChange: (p) => { calls.stateChange.push(p); },
    onAttemptFailed: (p) => { calls.attemptFailed.push(p); },
  });
  return { t, calls };
}

function wireLinkedId(t, attemptId, linkedid) {
  const attempt = t.attempts.get(attemptId);
  attempt.linkedid = linkedid;
  t.byLinkedId.set(linkedid, attemptId);
  return attempt;
}

test("URA: Newstate Up no canal raiz marca ANSWERED (sem hook de agente)", () => {
  const { t } = makeTracker();
  const id = t.register({ actionId: "u1", campaignId: 9, leadId: 50, number: "34991922846", phoneId: 68, attemptId: 57, dialQueueId: 53, kind: "URA" });
  const attempt = wireLinkedId(t, id, "L-ura");

  t.handleAmiEvent({ event: "Newstate", linkedid: "L-ura", uniqueid: "L-ura", channelstatedesc: "Up" });

  assert.equal(attempt.state, "ANSWERED");
  assert.ok(attempt.answered_at, "answered_at preenchido");
  assert.equal(t.activeAgents.size, 0, "URA não mapeia agente");
});

test("URA: Hangup após Up → FINISHED/COMPLETED/lead COMPLETED", () => {
  const { t, calls } = makeTracker();
  const id = t.register({ actionId: "u2", campaignId: 9, leadId: 50, number: "349", phoneId: 68, attemptId: 57, dialQueueId: 53, kind: "URA" });
  const attempt = wireLinkedId(t, id, "L2");

  t.handleAmiEvent({ event: "Newstate", linkedid: "L2", uniqueid: "L2", channelstatedesc: "Up" });
  t.handleAmiEvent({ event: "Hangup", linkedid: "L2", uniqueid: "L2", cause: 16 });

  assert.equal(attempt.state, "HUNG_UP");
  const last = calls.stateChange.at(-1);
  assert.equal(last.attempt.status, "FINISHED");
  assert.equal(last.dialQueueStatus, "COMPLETED");
  assert.equal(last.leadStatus, "COMPLETED");
});

test("URA: Hangup SEM Up → NO_ANSWER/FAILED → onAttemptFailed (retry)", () => {
  const { t, calls } = makeTracker();
  const id = t.register({ actionId: "u3", campaignId: 9, leadId: 51, number: "349", phoneId: 70, attemptId: 58, dialQueueId: 54, kind: "URA" });
  const attempt = wireLinkedId(t, id, "L3");

  t.handleAmiEvent({ event: "Hangup", linkedid: "L3", uniqueid: "L3", cause: 19 });

  assert.equal(attempt.state, "NO_ANSWER");
  const last = calls.stateChange.at(-1);
  assert.equal(last.dialQueueStatus, "FAILED");
  assert.equal(last.leadStatus, "READY");
  assert.equal(calls.attemptFailed.length, 1, "onAttemptFailed chamado (PhonePromotion)");
});

test("URA: DialEnd BUSY sem Up → BUSY/FAILED", () => {
  const { t, calls } = makeTracker();
  const id = t.register({ actionId: "u4", campaignId: 9, leadId: 52, number: "349", phoneId: 71, attemptId: 59, dialQueueId: 55, kind: "URA" });
  const attempt = wireLinkedId(t, id, "L4");

  t.handleAmiEvent({ event: "DialEnd", linkedid: "L4", uniqueid: "L4", dialstatus: "BUSY" });
  t.handleAmiEvent({ event: "Hangup", linkedid: "L4", uniqueid: "L4", cause: 17 });

  assert.equal(attempt.state, "BUSY");
  assert.equal(calls.stateChange.at(-1).dialQueueStatus, "FAILED");
});

test("URA: guarda do cenário 4 — AgentConnect não atende e loga warn", () => {
  const { t, calls } = makeTracker();
  const id = t.register({ actionId: "u5", campaignId: 9, leadId: 53, number: "349", phoneId: 72, attemptId: 60, dialQueueId: 56, kind: "URA" });
  const attempt = wireLinkedId(t, id, "L5");

  t.handleAmiEvent({ event: "AgentConnect", linkedid: "L5", channel: "SIP/6666-0001" });

  assert.notEqual(attempt.state, "ANSWERED");
  assert.ok(calls.warns.some((w) => /URA transferida/i.test(w)), "logou warn de URA transferida");
});

test("REGRESSÃO: Newstate Up NÃO atende em chamada não-URA (fila/Automático)", () => {
  const { t } = makeTracker();
  const id = t.register({ actionId: "q1", campaignId: 7, leadId: 1, number: "349" }); // sem kind
  const attempt = wireLinkedId(t, id, "Lq");

  t.handleAmiEvent({ event: "Newstate", linkedid: "Lq", uniqueid: "Lq", channelstatedesc: "Up" });

  assert.notEqual(attempt.state, "ANSWERED");
});
```

- [ ] **Step 2: Rodar os testes e confirmar que falham**

Run: `cd ez-call-dialer && node --test test/CallTracker.ura.test.js`
Expected: FAIL (ramo URA ainda não existe: `Newstate` não tratado, hangup-sem-Up fica `ORIGINATED`, `_stateToPatch` sem URA, guarda ausente).

- [ ] **Step 3: `register` aceita `kind`**

Em `src/state/CallTracker.js`, no método `register`, adicionar `kind = null` à desestruturação. Substituir:

```js
  register({ actionId, campaignId, leadId, number, phoneId = null, attemptId: dbAttemptId = null, dialQueueId = null, agentExtension = null, directExtension = false }) {
```

por:

```js
  register({ actionId, campaignId, leadId, number, phoneId = null, attemptId: dbAttemptId = null, dialQueueId = null, agentExtension = null, directExtension = false, kind = null }) {
```

E no objeto `attempt`, logo após a linha `directExtension: !!directExtension,`, adicionar:

```js
      // kind: tipo de discagem. "URA" liga o ramo sem-agente (atende via Newstate=Up,
      // sem AgentConnect/BridgeEnter). null/ausente = fluxo de fila/ramal de sempre.
      kind: kind || null,
```

- [ ] **Step 4: tratar `Newstate` (URA atende no Up) + guarda do cenário 4**

Em `handleAmiEvent`, dentro do `switch (event.event)`, adicionar o case `Newstate` (pode ser logo após o case `Newchannel`):

```js
      case "Newstate":
        // URA não tem perna de agente → o canal RAIZ ir a "Up" É o atendimento.
        // Para fila/Automático o "Up" do raiz NÃO é atendimento (quem atende é o agente
        // via AgentConnect/BridgeEnter) — por isso o guard por kind === "URA".
        if (attempt.kind === "URA" && !attempt.answered_at) {
          const stateDesc = event.channelstatedesc || event.ChannelStateDesc;
          const isUp = stateDesc === "Up" || String(event.channelstate || event.ChannelState) === "6";
          const isRoot = !event.uniqueid || !event.linkedid || event.uniqueid === event.linkedid;
          if (isUp && isRoot) {
            attempt.answered_at = Date.now();
            attempt.state = "ANSWERED";
            this.log.debug(`[tracker] ${attempt.attemptId} URA ANSWERED (Newstate Up)`);
            this._persistTransition(attempt);
          }
        }
        break;
```

E adicionar a **guarda do cenário 4** no início dos cases `QueueCallerJoin` e `AgentConnect`. No `case "QueueCallerJoin":`, como primeira instrução:

```js
      case "QueueCallerJoin":
        if (attempt.kind === "URA") {
          this.log.warn(`[tracker] ${attempt.attemptId} URA transferida p/ fila (QueueCallerJoin) — fluxo não suportado neste design; ignorando`);
          break;
        }
```

(o restante do case `QueueCallerJoin` permanece igual, abaixo dessas linhas).

No `case "AgentConnect":` — atenção: ele hoje é alvo de `falls through` vindo do `BridgeEnter`. Para a guarda valer também ao cair do BridgeEnter, adicionar a checagem como primeira instrução do bloco `AgentConnect`:

```js
      case "AgentConnect":
        if (attempt.kind === "URA") {
          this.log.warn(`[tracker] ${attempt.attemptId} URA transferida p/ fila (AgentConnect) — fluxo não suportado neste design; ignorando`);
          break;
        }
        if (!attempt.answered_at) {
```

(o corpo existente do `AgentConnect` segue após essas linhas).

- [ ] **Step 5: hangup-sem-atendimento de URA vira `NO_ANSWER` (não fica `ORIGINATED`)**

No `case "Hangup":`, dentro do ramo `else` (hangup antes de atendimento), localizar:

```js
              if (attempt.state !== "ABANDONED") {
                if (attempt.enteredQueue) {
                  attempt.state = "ABANDONED";
                  attempt.abandonedInQueue = attempt.queueName || null;
                } else if (attempt.state === "RINGING") {
                  attempt.state = "NO_ANSWER";
                } else {
                  attempt.state = attempt.state || "FAILED";
                }
              }
```

e substituir por (adiciona o ramo URA `ORIGINATED/REGISTERED` → `NO_ANSWER`):

```js
              if (attempt.state !== "ABANDONED") {
                if (attempt.enteredQueue) {
                  attempt.state = "ABANDONED";
                  attempt.abandonedInQueue = attempt.queueName || null;
                } else if (attempt.state === "RINGING") {
                  attempt.state = "NO_ANSWER";
                } else if (attempt.kind === "URA" && (attempt.state === "ORIGINATED" || attempt.state === "REGISTERED")) {
                  // URA não passa por RINGING (DialBegin sem linkedid neste Asterisk) — sem Up,
                  // o desligamento é "não atendeu". Sem isso ficaria em ORIGINATED (sem case no
                  // _stateToPatch) e a lead travaria "discando" para sempre.
                  attempt.state = "NO_ANSWER";
                } else {
                  attempt.state = attempt.state || "FAILED";
                }
              }
```

- [ ] **Step 6: `_stateToPatch` ciente de URA (ANSWERED sem IN_ATTENDANCE; HUNG_UP → lead COMPLETED)**

No `_stateToPatch`, no `case "ANSWERED":`, trocar a linha `leadStatus: "IN_ATTENDANCE",` por:

```js
          // URA não tem atendimento de agente → não marca o lead como IN_ATTENDANCE.
          leadStatus: attempt.kind === "URA" ? null : "IN_ATTENDANCE",
```

E no `case "HUNG_UP":`, trocar a linha `leadStatus: null, // tabulação/sucesso é Cenário C — lead segue para fluxo de tabulação depois` por:

```js
          // Fila/Automático: lead segue p/ tabulação (null). URA (broadcast, sem agente):
          // contato concluído → lead COMPLETED (não disca de novo).
          leadStatus: attempt.kind === "URA" ? "COMPLETED" : null,
```

- [ ] **Step 7: Rodar os testes e confirmar que passam**

Run: `cd ez-call-dialer && node --test test/CallTracker.ura.test.js`
Expected: PASS (6/6).

- [ ] **Step 8: Regressão geral do CallTracker**

Run: `cd ez-call-dialer && node --test test/CallTracker.*.test.js`
Expected: PASS (todos — o ramo URA é guardado por `kind` e não toca fila/Automático).

- [ ] **Step 9: Commit** (marcador — dialer não é git)

---

## Task 2: `ura/originate` marca `kind:"URA"` no register

**Files:**
- Modify: `ez-call-dialer/src/pipeline/steps/ura/originate.js`

- [ ] **Step 1: passar `kind:"URA"` nos dois `register`**

No bloco DRY_RUN, trocar:

```js
      if (callTracker) callTracker.register({ actionId, campaignId, leadId, number, phoneId });
```

por:

```js
      if (callTracker) callTracker.register({ actionId, campaignId, leadId, number, phoneId, kind: "URA" });
```

No bloco real, trocar:

```js
      if (callTracker) {
        callTracker.register({ actionId, campaignId, leadId, number, phoneId, attemptId, dialQueueId });
      }
```

por:

```js
      if (callTracker) {
        callTracker.register({ actionId, campaignId, leadId, number, phoneId, attemptId, dialQueueId, kind: "URA" });
      }
```

- [ ] **Step 2: lint**

Run: `cd ez-call-dialer && node --check src/pipeline/steps/ura/originate.js`
Expected: sem erro.

- [ ] **Step 3: Commit** (marcador)

---

## Task 3: `StreamListener` repassa `Newstate`

**Files:**
- Modify: `ez-call-dialer/src/listeners/StreamListener.js`

- [ ] **Step 1: adicionar `Newstate` ao whitelist**

No `isInteresting`, após a linha `eventName === "DialState" ||`, adicionar:

```js
      // Newstate: na URA (canal direto no tronco, sem perna de agente) o canal raiz ir a "Up"
      // é o ÚNICO sinal de atendimento. DialBegin/DialEnd neste Asterisk saem sem linkedid
      // (descartados em handleAmiEvent); Newchannel/Newstate/Hangup trazem linkedid.
      eventName === "Newstate" ||
```

- [ ] **Step 2: lint**

Run: `cd ez-call-dialer && node --check src/listeners/StreamListener.js`
Expected: sem erro.

- [ ] **Step 3: Commit** (marcador)

---

## Task 4: gate runtime — URA sem `trunk_prefix` não disca

**Files:**
- Modify: `ez-call-dialer/src/pipeline/DialerPipeline.js`

- [ ] **Step 1: adicionar o gate logo após o gate de janela**

Em `runTick`, imediatamente APÓS o bloco do gate de janela (o `if (!dateOk || !scheduleOk) { ... continue; }`) e ANTES do `try {`, inserir:

```js
      // Gate B — URA exige trunk_prefix. Sem o prefixo de operadora a ligada não toca
      // (atendimento falso). O backend já bloqueia salvar URA sem prefixo, mas campanhas
      // criadas antes da regra podem não ter — aqui é o backstop: sem prefixo → não disca.
      const uraNoPrefix =
        campaignConfig.dialerType === "URA" &&
        !(campaignConfig.typeConfig && campaignConfig.typeConfig.trunk_prefix);
      if (uraNoPrefix) {
        const reason = "URA sem trunk_prefix (obrigatório)";
        campaign.pacing = { toDial: 0, formula: reason };
        campaign.scheduleSkipped = true;
        this.log.info(`[tick] campanha ${campaignConfig.id} ${reason} — pulando`);
        tick.campaignResults.push({
          campaignId: campaignConfig.id,
          queueName: campaignConfig.queueName,
          toDial: 0,
          dialed: 0,
          skipped: true,
          scheduleSkipped: true,
          durationMs: Date.now() - campaignStartedAt,
          waiting: 0,
          available: 0,
          availableSource: null,
          effectiveLoad: 0,
          formula: reason,
          refill: null,
        });
        continue;
      }
```

- [ ] **Step 2: lint**

Run: `cd ez-call-dialer && node --check src/pipeline/DialerPipeline.js`
Expected: sem erro.

- [ ] **Step 3: Commit** (marcador)

---

## Task 5: Backend — `validate()` exige `trunk_prefix` em URA

**Files:**
- Modify: `ez-call-api/App/Controller/DialerCampaignController.php`

- [ ] **Step 1: adicionar a checagem no `validate()`**

Em `private function validate($body, $isCreate)`, imediatamente ANTES do `return false;` final, inserir:

```php
    // URA exige prefixo de operadora (trunk_prefix). Sem ele a operadora dá atendimento
    // falso e a ligada não toca. Vale no create (settings sempre presente) e no update
    // que envia settings de URA.
    $settings = $body['settings'] ?? null;
    if (is_array($settings) && ($settings['dialer_type'] ?? null) === 'URA') {
      $tc     = $settings['type_config'] ?? [];
      $prefix = is_array($tc) ? ($tc['trunk_prefix'] ?? null) : null;
      if ($prefix === null || trim((string) $prefix) === '') {
        return 'Campanha URA exige prefixo de operadora (trunk_prefix)';
      }
    }
```

- [ ] **Step 2: lint (PHP 7.4 no container)**

Run: `docker exec ez-call-api php -l App/Controller/DialerCampaignController.php`
Expected: `No syntax errors detected`.

- [ ] **Step 3: Smoke (token admin `$TOKEN`)**

```bash
# Criar URA sem trunk_prefix → 422
curl -s -o /dev/null -w "%{http_code}\n" -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -X POST "http://localhost:88/ezcall/api/dialer/campaigns/" \
  -d '{"name":"URA sem prefixo","project_id":1,"settings":{"dialer_type":"URA","type_config":{"ivr_id":1}}}'
```
Expected: `422`.

- [ ] **Step 4: Commit** (marcador — api não é git)

---

## Task 6: Frontend — `trunk_prefix` required no ramo URA

**Files:**
- Modify: `ez-call-frontend/src/modules/dialer/campaigns/campaign-validation.ts`

- [ ] **Step 1: tornar `trunk_prefix` obrigatório no `uraSettings`**

No `type_config` do `uraSettings`, trocar:

```ts
    trunk_prefix: z.string().max(40, { error: "Máximo: 40 caracteres" }).nullable().optional(),
```

por:

```ts
    trunk_prefix: z
      .string({ error: "Prefixo de operadora é obrigatório para URA" })
      .min(1, "Prefixo de operadora é obrigatório para URA")
      .max(40, { error: "Máximo: 40 caracteres" }),
```

- [ ] **Step 2: tsc**

Run: `cd ez-call-frontend && npx tsc --noEmit`
Expected: sem erro.

- [ ] **Step 3: Verificar enforcement no form**

Abrir `ez-call-frontend/src/modules/dialer/campaigns/campaign-form.tsx` e confirmar que o submit valida via o schema de `campaign-validation.ts` (zodResolver ou parse explícito). Se o form usar o `<Form>` catalogado SEM `zodResolver`, o `.min(1)` por-campo ainda roda (regra por-campo é honrada; só `.refine()` cross-field que não). De toda forma, o **backend (Task 5) é o gate duro** — o front é UX. Anotar no relatório qual é o caso.

- [ ] **Step 4: Commit** (frontend é git — só se o Carlos pedir)

---

## Task 7: Gates finais + E2E

- [ ] **Step 1:** `cd ez-call-dialer && node --test` (toda a suíte) + `node --check` nos 4 arquivos do dialer.
- [ ] **Step 2:** `docker exec ez-call-api php -l App/Controller/DialerCampaignController.php` + `cd ez-call-frontend && npx tsc --noEmit`.
- [ ] **Step 3: E2E (`localhost:88`, dialer local em DRY_RUN=false, número real com prefixo):**
  1. Criar campanha **URA sem** `trunk_prefix` → salvar **bloqueado** (422/erro no form).
  2. Criar URA **com** `trunk_prefix` correto + 1 lead → **atende** → desliga → no painel a lead vai a **Concluída** (sai de "discando"); `dialer_campaign_call_attempts` mostra `FINISHED` com `talk_seconds`; `dial_queue` `COMPLETED`.
  3. Número que **não atende** → após `max_attempts`, lead **INVALID** (retry via PhonePromotion observável).
  4. Conferir no snapshot/monitor que a campanha não fica re-discando a mesma lead concluída.

---

## Self-Review

**Spec coverage:**
- A.1 `kind:"URA"` no register → Task 1 Step 3 + Task 2 ✓
- A.2 whitelist `Newstate` → Task 3 ✓
- A.3 ramo URA (Up→ANSWERED; hangup-sem-Up→NO_ANSWER; DialEnd falha) → Task 1 Steps 4,5 ✓
- A.4 `_stateToPatch` URA (ANSWERED sem IN_ATTENDANCE; HUNG_UP→lead COMPLETED) → Task 1 Step 6 ✓
- A.5 guarda cenário 4 (QueueCallerJoin/AgentConnect → warn, break) → Task 1 Step 4 ✓
- B backend 422 → Task 5 ✓; B front required → Task 6 ✓; B gate runtime → Task 4 ✓
- Edge: reserva não re-discando no meio (dialQueueStatus ANSWERED no Up) → coberto por A.4 ANSWERED → `dialQueueStatus: "ANSWERED"` (já no case existente, fora do conjunto reclamável) ✓
- Testes unit + backend smoke + E2E → Tasks 1,5,7 ✓

**Placeholder scan:** nenhum — todo passo tem código/comando concreto.

**Type/consistency:** `kind` definido no `register` (Task 1) e passado por `ura/originate` (Task 2) e pelos testes (Task 1) — mesmo literal `"URA"`. `_stateToPatch`/handlers leem `attempt.kind`. `campaignConfig.dialerType`/`campaignConfig.typeConfig.trunk_prefix` conferidos no `CampaignRepository` (expõe `dialerType` e `typeConfig`). Backend lê `$body['settings']['dialer_type']` + `['type_config']['trunk_prefix']` (shape de create/update). Zod `uraSettings.type_config.trunk_prefix` é o campo certo (linha ~103 do arquivo).

**Ordem TDD:** Task 1 escreve testes que falham (Steps 1-2) antes da implementação (Steps 3-6); os testes passam `kind` direto, então Task 1 não depende de Task 2 para passar.
