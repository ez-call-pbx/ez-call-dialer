# URA — Regra de "answer mínimo" (descarte de answer falso) — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Na URA, descartar como *answer falso* um atendimento que durou menos que um limiar configurável (default 2s) e não envolveu agente — reclassificando-o como `NO_ANSWER`/`FALSE_ANSWER` (lead volta a discável/reciclável) em vez de marcar o lead `COMPLETED`.

**Architecture:** A decisão vive no `CallTracker` (núcleo Node, máquina de estado), no `case "HUNG_UP"` do `_stateToPatch` — uma guarda que reclassifica quando `kind==="URA"`, sem agente, e `talk_time_sec < limiar`. O limiar é um setting global (`settings` prefix='dialer', name='ura_min_answer_seconds'), lido pelo `SettingsRepository.getDialerConfig()` (já lê trunk_prefix/did) e propagado ao `CallTracker` a cada tick pelo `DialerPipeline.runTick`. O frontend é data-driven → o seed faz o campo aparecer sozinho.

**Tech Stack:** Node.js (CommonJS), Sequelize 6, `node:test`/`node:assert`, MySQL 8.

## Global Constraints

- **Workspace NÃO é git** → não há `git commit`. Após cada task, rode a suíte de testes do dialer em vez de commitar.
- **Comentários e textos de UI em PT-BR; identificadores em inglês.** (Convenção do projeto.)
- **Limiar default = 2 (segundos).** Limiar `0` desliga a regra. Nome do setting: `ura_min_answer_seconds`. `failure_reason` do answer falso: `FALSE_ANSWER`.
- **Escopo: somente URA sem atendimento de agente** (`kind==="URA" && !attempt._uraAgentAnswered`). Automático/Preditivo NÃO mudam.
- **`talk_time_sec` é em segundos** (`Math.round((hangup_at - answered_at)/1000)`, calculado no handler de Hangup).
- Testes do dialer rodam de dentro de `ez-call-dialer/` com `node --test`.

## File Structure

- `ez-call-dialer/src/state/CallTracker.js` — **modificar**: campo `uraMinAnswerSec` (constructor) + helper `_isUraFalseAnswer` + guarda no `case "HUNG_UP"` do `_stateToPatch`.
- `ez-call-dialer/test/CallTracker.uraFalseAnswer.test.js` — **criar**: testes da guarda.
- `ez-call-dialer/src/repositories/SettingsRepository.js` — **modificar**: ler/parsear `ura_min_answer_seconds`.
- `ez-call-dialer/test/SettingsRepository.test.js` — **criar**: testes do parse (mock de `Setting.findAll`).
- `ez-call-dialer/src/pipeline/DialerPipeline.js` — **modificar**: default `uraMinAnswerSec` + propagação ao `callTracker` por tick.
- `ez-call-mysql/init-db/01-init-db.sql` — **modificar**: seed do setting (instalação nova) + aplicar INSERT idempotente no banco de dev existente.

---

### Task 1: CallTracker — guarda de answer falso da URA no HUNG_UP

**Files:**
- Modify: `ez-call-dialer/src/state/CallTracker.js` (constructor ~67; `_stateToPatch` `case "HUNG_UP"` ~479; novo método `_isUraFalseAnswer`)
- Test: `ez-call-dialer/test/CallTracker.uraFalseAnswer.test.js` (criar)

**Interfaces:**
- Produces: `CallTracker` ganha o campo público `uraMinAnswerSec` (Number, default 2), setável em runtime (a Task 3 escreve `callTracker.uraMinAnswerSec` por tick). `_isUraFalseAnswer(attempt) => boolean`.
- Consumes: estado de `attempt` já existente (`kind`, `_uraAgentAnswered`, `talk_time_sec`, `hangup_at`).

- [ ] **Step 1: Escrever o teste que falha** — `ez-call-dialer/test/CallTracker.uraFalseAnswer.test.js`:

```js
const { test } = require("node:test");
const assert = require("node:assert/strict");
const CallTracker = require("../src/state/CallTracker");

function makeTracker(uraMinAnswerSec = 2) {
  const calls = { stateChange: [], attemptFailed: [] };
  const log = { info() {}, debug() {}, error() {}, warn() {} };
  const t = new CallTracker({
    log,
    retentionMs: 1000,
    uraMinAnswerSec,
    onStateChange: (p) => calls.stateChange.push(p),
    onAttemptFailed: (p) => calls.attemptFailed.push(p),
  });
  return { t, calls };
}

function wireLinkedId(t, attemptId, linkedid) {
  const attempt = t.attempts.get(attemptId);
  attempt.linkedid = linkedid;
  t.byLinkedId.set(linkedid, attemptId);
  return attempt;
}

// Atende (Newstate=Up) e desliga logo → talk≈0s < 2s, sem agente → answer falso.
test("URA answer falso (talk<limiar, sem agente) → NO_ANSWER/FALSE_ANSWER/READY", () => {
  const { t, calls } = makeTracker(2);
  const id = t.register({ actionId: "f1", campaignId: 9, leadId: 50, number: "349", phoneId: 1, attemptId: 57, dialQueueId: 53, kind: "URA" });
  const attempt = wireLinkedId(t, id, "Lf1");

  t.handleAmiEvent({ event: "Newstate", linkedid: "Lf1", uniqueid: "Lf1", channelstatedesc: "Up" });
  t.handleAmiEvent({ event: "Hangup", linkedid: "Lf1", uniqueid: "Lf1", cause: 16 });

  const last = calls.stateChange.at(-1);
  assert.equal(last.attempt.status, "NO_ANSWER");
  assert.equal(last.attempt.failure_reason, "FALSE_ANSWER");
  assert.equal(last.attempt.answered_at, null, "answered_at limpo (não foi contato real)");
  assert.equal(last.dialQueueStatus, "FAILED");
  assert.equal(last.leadStatus, "READY");
  assert.equal(calls.attemptFailed.length, 1, "dispara onAttemptFailed (retry)");
});

// Atendimento real (talk>=limiar) → comportamento atual intacto.
test("URA atendimento real (talk>=limiar) → FINISHED/COMPLETED inalterado", () => {
  const { t, calls } = makeTracker(2);
  const id = t.register({ actionId: "f2", campaignId: 9, leadId: 50, number: "349", phoneId: 1, attemptId: 57, dialQueueId: 53, kind: "URA" });
  const attempt = wireLinkedId(t, id, "Lf2");

  t.handleAmiEvent({ event: "Newstate", linkedid: "Lf2", uniqueid: "Lf2", channelstatedesc: "Up" });
  attempt.answered_at = Date.now() - 3000; // força talk≈3s
  t.handleAmiEvent({ event: "Hangup", linkedid: "Lf2", uniqueid: "Lf2", cause: 16 });

  const last = calls.stateChange.at(-1);
  assert.equal(last.attempt.status, "FINISHED");
  assert.equal(last.dialQueueStatus, "COMPLETED");
  assert.equal(last.leadStatus, "COMPLETED");
});

// Agente atendeu na URA→fila → NÃO reclassifica mesmo com talk curto.
test("URA com agente (_uraAgentAnswered) + talk<limiar → não reclassifica", () => {
  const { t, calls } = makeTracker(2);
  const id = t.register({ actionId: "f3", campaignId: 9, leadId: 50, number: "349", phoneId: 1, attemptId: 57, dialQueueId: 53, kind: "URA" });
  const attempt = wireLinkedId(t, id, "Lf3");

  t.handleAmiEvent({ event: "Newstate", linkedid: "Lf3", uniqueid: "Lf3", channelstatedesc: "Up" });
  attempt._uraAgentAnswered = true;
  t.handleAmiEvent({ event: "Hangup", linkedid: "Lf3", uniqueid: "Lf3", cause: 16 });

  assert.equal(calls.stateChange.at(-1).attempt.status, "FINISHED");
});

// Limiar 0 desliga a regra.
test("URA limiar 0 → regra desligada (FINISHED mesmo com talk curto)", () => {
  const { t, calls } = makeTracker(0);
  const id = t.register({ actionId: "f4", campaignId: 9, leadId: 50, number: "349", phoneId: 1, attemptId: 57, dialQueueId: 53, kind: "URA" });
  wireLinkedId(t, id, "Lf4");

  t.handleAmiEvent({ event: "Newstate", linkedid: "Lf4", uniqueid: "Lf4", channelstatedesc: "Up" });
  t.handleAmiEvent({ event: "Hangup", linkedid: "Lf4", uniqueid: "Lf4", cause: 16 });

  assert.equal(calls.stateChange.at(-1).attempt.status, "FINISHED");
});

// Não-URA com atendimento curto → intacto (a guarda só age em kind==="URA").
test("não-URA com talk curto → FINISHED (guarda não dispara)", () => {
  const { t, calls } = makeTracker(2);
  const id = t.register({ actionId: "f5", campaignId: 7, leadId: 1, number: "349", phoneId: 1, attemptId: 80, dialQueueId: 70 }); // sem kind
  const attempt = wireLinkedId(t, id, "Lf5");
  attempt.answered_at = Date.now(); // simula atendimento (BridgeEnter/AgentConnect)

  t.handleAmiEvent({ event: "Hangup", linkedid: "Lf5", uniqueid: "Lf5", cause: 16 });

  assert.equal(calls.stateChange.at(-1).attempt.status, "FINISHED");
});
```

- [ ] **Step 2: Rodar o teste e ver falhar**

Run (de `ez-call-dialer/`): `node --test test/CallTracker.uraFalseAnswer.test.js`
Expected: o 1º teste FALHA — `status` vem `FINISHED` (não `NO_ANSWER`), porque a guarda ainda não existe.

- [ ] **Step 3: Adicionar `uraMinAnswerSec` ao constructor do CallTracker**

Em `src/state/CallTracker.js`, no `constructor({ ... })` (~linha 67), adicionar `uraMinAnswerSec = 2` ao destructuring e, no corpo (junto das outras atribuições, antes de `this.attempts = new Map()`):

```js
// Limiar (segundos) abaixo do qual um atendimento de URA SEM agente é tratado como answer
// falso da operadora. Setado por tick pelo DialerPipeline a partir do setting global
// `dialer/ura_min_answer_seconds`. 0 (ou inválido) → regra desligada / default 2.
this.uraMinAnswerSec = Number.isFinite(uraMinAnswerSec) ? uraMinAnswerSec : 2;
```

(Assinatura: `constructor({ retentionMs, log, uraMinAnswerSec = 2, onAsteriskIds = null, ... })`.)

- [ ] **Step 4: Adicionar o helper `_isUraFalseAnswer`**

Em `src/state/CallTracker.js`, logo antes de `_stateToPatch(attempt)` (~linha 446):

```js
/**
 * Answer falso da URA: a URA "atendeu" (Newstate=Up) mas a chamada durou menos que o
 * limiar E não houve atendimento de AGENTE (URA→fila). Caso clássico de answer supervision
 * falso da operadora (billsec≈1). Só URA sem agente → reclassificável sem efeito colateral.
 */
_isUraFalseAnswer(attempt) {
  return (
    attempt.kind === "URA" &&
    !attempt._uraAgentAnswered &&
    attempt.talk_time_sec != null &&
    this.uraMinAnswerSec > 0 &&
    attempt.talk_time_sec < this.uraMinAnswerSec
  );
}
```

- [ ] **Step 5: Adicionar a guarda no `case "HUNG_UP"` do `_stateToPatch`**

Em `src/state/CallTracker.js`, no `case "HUNG_UP":` (~linha 479), inserir ANTES do `return` que monta o patch `FINISHED`:

```js
case "HUNG_UP":
  // Answer falso da URA (sem agente, duração < limiar): reclassifica como NO_ANSWER puro
  // (não-contato) → lead volta a discável/reciclável, em vez de COMPLETED. Limpa answered_at
  // ANTES de _timingFields para não derivar ring_seconds/bridged_at de um atendimento descartado.
  if (this._isUraFalseAnswer(attempt)) {
    const talk = attempt.talk_time_sec || 0;
    attempt.answered_at = null;
    return {
      attempt: {
        status: "NO_ANSWER",
        failure_reason: "FALSE_ANSWER",
        answered_at: null,
        ended_at: toDate(attempt.hangup_at),
        talk_seconds: talk,
        ...this._timingFields(attempt),
      },
      dialQueueStatus: "FAILED",
      leadStatus: "READY",
    };
  }
  // Atendeu e desligou → tentativa concluída. talk_seconds calculado pelo tracker.
  return {
    // ...código existente do FINISHED, inalterado...
```

(Não alterar o bloco `FINISHED` existente; apenas inserir o `if` acima dele.)

- [ ] **Step 6: Rodar os testes da task e ver passar**

Run: `node --test test/CallTracker.uraFalseAnswer.test.js`
Expected: 5/5 PASS.

- [ ] **Step 7: Rodar a suíte completa do dialer (regressão)**

Run: `node --test`
Expected: tudo verde, incluindo `test/CallTracker.ura.test.js` e `test/CallTracker.uraQueueAnswer.test.js` (o caminho normal da URA não pode ter regredido). Workspace não é git → sem commit; a suíte verde é o gate.

---

### Task 2: SettingsRepository — ler `ura_min_answer_seconds`

**Files:**
- Modify: `ez-call-dialer/src/repositories/SettingsRepository.js` (`getDialerConfig`)
- Test: `ez-call-dialer/test/SettingsRepository.test.js` (criar)

**Interfaces:**
- Produces: `getDialerConfig()` passa a retornar `{ trunkPrefix, did, uraMinAnswerSec }` — `uraMinAnswerSec` é Number ≥ 0 (default 2 se ausente/inválido/negativo). A Task 3 consome `uraMinAnswerSec`.

- [ ] **Step 1: Escrever o teste que falha** — `ez-call-dialer/test/SettingsRepository.test.js`:

```js
const { test } = require("node:test");
const assert = require("node:assert/strict");
const SettingsRepository = require("../src/repositories/SettingsRepository");

function repoWith(rows) {
  const models = { Setting: { findAll: async () => rows } };
  const log = { debug() {}, warn() {}, info() {}, error() {} };
  return new SettingsRepository({ models, log });
}

test("getDialerConfig parseia ura_min_answer_seconds", async () => {
  const cfg = await repoWith([
    { name: "trunk_prefix", content: "0" },
    { name: "ura_min_answer_seconds", content: "3" },
  ]).getDialerConfig();
  assert.equal(cfg.uraMinAnswerSec, 3);
  assert.equal(cfg.trunkPrefix, "0");
});

test("getDialerConfig default 2 quando ausente", async () => {
  const cfg = await repoWith([{ name: "trunk_prefix", content: "0" }]).getDialerConfig();
  assert.equal(cfg.uraMinAnswerSec, 2);
});

test("getDialerConfig default 2 quando inválido/negativo", async () => {
  assert.equal((await repoWith([{ name: "ura_min_answer_seconds", content: "abc" }]).getDialerConfig()).uraMinAnswerSec, 2);
  assert.equal((await repoWith([{ name: "ura_min_answer_seconds", content: "-5" }]).getDialerConfig()).uraMinAnswerSec, 2);
});

test("getDialerConfig aceita 0 (desliga a regra)", async () => {
  const cfg = await repoWith([{ name: "ura_min_answer_seconds", content: "0" }]).getDialerConfig();
  assert.equal(cfg.uraMinAnswerSec, 0);
});
```

- [ ] **Step 2: Rodar e ver falhar**

Run: `node --test test/SettingsRepository.test.js`
Expected: FALHA — `cfg.uraMinAnswerSec` é `undefined`.

- [ ] **Step 3: Implementar a leitura/parse**

Em `src/repositories/SettingsRepository.js`, no `getDialerConfig()`: (a) incluir `"ura_min_answer_seconds"` no array `name`; (b) adicionar parser e campo no retorno.

```js
async getDialerConfig() {
  const rows = await this.Setting.findAll({
    where: { prefix: "dialer", name: ["trunk_prefix", "did", "ura_min_answer_seconds"] },
    attributes: ["name", "content"],
  });

  const byName = {};
  for (const r of rows) byName[r.name] = r.content;

  const clean = (v) => {
    if (v == null) return null;
    const s = String(v).trim();
    return s === "" ? null : s;
  };
  // segundos: inteiro >= 0; ausente/inválido/negativo → default 2. 0 é válido (desliga a regra).
  const parseSec = (v) => {
    const n = parseInt(String(v == null ? "" : v).trim(), 10);
    return Number.isFinite(n) && n >= 0 ? n : 2;
  };

  return {
    trunkPrefix: clean(byName.trunk_prefix),
    did: clean(byName.did),
    uraMinAnswerSec: parseSec(byName.ura_min_answer_seconds),
  };
}
```

- [ ] **Step 4: Rodar e ver passar**

Run: `node --test test/SettingsRepository.test.js`
Expected: 4/4 PASS.

- [ ] **Step 5: Suíte completa**

Run: `node --test`
Expected: tudo verde.

---

### Task 3: DialerPipeline — propagar o limiar ao CallTracker por tick

**Files:**
- Modify: `ez-call-dialer/src/pipeline/DialerPipeline.js` (`runTick`, ~linhas 49 e 56-61)

**Interfaces:**
- Consumes: `this.deps.settingsRepository.getDialerConfig()` (Task 2, agora com `uraMinAnswerSec`) e `this.deps.callTracker` (já injetado — confirmado no `DialerService`, `new DialerPipeline({... callTracker ...})`).
- Produces: a cada tick, `callTracker.uraMinAnswerSec` reflete o setting global atual (sem restart, mesma cadência do trunk_prefix).

- [ ] **Step 1: Default do novo campo no fallback de `dialerConfig`**

Em `src/pipeline/DialerPipeline.js`, linha ~49, trocar:

```js
let dialerConfig = { trunkPrefix: null, did: null };
```

por:

```js
let dialerConfig = { trunkPrefix: null, did: null, uraMinAnswerSec: 2 };
```

- [ ] **Step 2: Propagar ao CallTracker após ler o dialerConfig**

Em `src/pipeline/DialerPipeline.js`, logo após o bloco `try/catch` que faz `dialerConfig = await this.deps.settingsRepository.getDialerConfig();` (antes de montar o objeto `tick`, ~linha 57), inserir:

```js
// Propaga o limiar de answer-mínimo da URA ao CallTracker (que decide o HUNG_UP fora do tick).
// Relido por tick → mudança no setting global reflete sem restart (igual ao trunk_prefix).
if (this.deps.callTracker && Number.isFinite(dialerConfig.uraMinAnswerSec)) {
  this.deps.callTracker.uraMinAnswerSec = dialerConfig.uraMinAnswerSec;
}
```

- [ ] **Step 3: Verificar que nada quebrou (regressão da suíte)**

Run (de `ez-call-dialer/`): `node --test`
Expected: tudo verde (a mudança é aditiva; nenhum teste existente depende do shape antigo de `dialerConfig`).

- [ ] **Step 4: Sanidade da propagação (inspeção dirigida)**

Não há harness de teste para `runTick` isolado (faz fetch de campanhas, AMI, etc.). Validar por inspeção do diff (2 trechos acima) + confirmar no Step de validação ao vivo (Task 5) que, com o setting em N, o `callTracker.uraMinAnswerSec` reflete N. Registrar no PR/nota que a cobertura da propagação é via e2e.

---

### Task 4: Seed do setting `ura_min_answer_seconds`

**Files:**
- Modify: `ez-call-mysql/init-db/01-init-db.sql` (após a linha do `did`, ~linha 391)
- Aplicar no banco de DEV existente (init-db só roda em volume zerado).

**Interfaces:**
- Produces: linha em `settings` (prefix='dialer', name='ura_min_answer_seconds', type='Number') → o dialer (Task 2) a lê e o frontend data-driven a renderiza como `<NumberInput>` em Configurações→Discador.

- [ ] **Step 1: Adicionar o seed ao init-db (instalação nova)**

Em `ez-call-mysql/init-db/01-init-db.sql`, inserir após a linha do `did` (position 1), antes do `COMMIT;`:

```sql
INSERT INTO `settings` (`id`, `prefix`, `name`, `content`, `title`, `type`, `required`, `description`, `max_length`, `position`, `created_at`, `updated_at`, `deleted_at`) VALUES (NULL, 'dialer', 'ura_min_answer_seconds', '2', 'Tempo minimo de atendimento da URA (s)', 'Number', '1', 'Atendimentos de URA mais curtos que isto sao tratados como answer falso da operadora (nao contam como contato; o lead volta a ser discavel). 0 desliga.', 4, 2, NOW(), NOW(), NULL);
```

(Sem acentos no SQL, espelhando as linhas vizinhas.)

- [ ] **Step 2: Aplicar no banco de DEV existente (idempotente)**

Run:

```bash
docker exec ez-call-mysql sh -lc 'mysql -uroot -p"t4p7qAoynGBWuB4EGc9Bpphnl" ezcall -e "
INSERT INTO settings (prefix, name, content, title, type, required, description, max_length, position, created_at, updated_at)
SELECT * FROM (SELECT
  '"'"'dialer'"'"' AS prefix, '"'"'ura_min_answer_seconds'"'"' AS name, '"'"'2'"'"' AS content,
  '"'"'Tempo minimo de atendimento da URA (s)'"'"' AS title, '"'"'Number'"'"' AS type, 1 AS required,
  '"'"'Atendimentos de URA mais curtos que isto sao tratados como answer falso da operadora (nao contam como contato; o lead volta a ser discavel). 0 desliga.'"'"' AS description,
  4 AS max_length, 2 AS position, NOW() AS created_at, NOW() AS updated_at) AS tmp
WHERE NOT EXISTS (SELECT 1 FROM settings s WHERE s.prefix='"'"'dialer'"'"' AND s.name='"'"'ura_min_answer_seconds'"'"');
"'
```

(A tabela derivada `(SELECT ...constantes...) AS tmp` evita o erro "target table in FROM" do MySQL. Se a versão recusar, fallback: rodar um `SELECT COUNT(*) ... WHERE name='ura_min_answer_seconds'`; se 0, INSERT direto sem `WHERE NOT EXISTS`.)

- [ ] **Step 3: Confirmar a linha**

Run:

```bash
docker exec ez-call-mysql sh -lc 'mysql -uroot -p"t4p7qAoynGBWuB4EGc9Bpphnl" ezcall -t -e "SELECT id, prefix, name, content, type, position FROM settings WHERE prefix=\"dialer\" ORDER BY position;"'
```

Expected: 3 linhas (`trunk_prefix` pos 0, `did` pos 1, `ura_min_answer_seconds` pos 2, content `2`, type `Number`).

---

### Task 5: Validação ao vivo (e2e) — confirmação final

**Files:** nenhum (verificação).

- [ ] **Step 1: Deploy do código do dialer**

O container `ez-call-dialer` está ativo. Confirmar como o código Node chega ao container (bind mount vs imagem): consultar `docs/DOCKER_DEV.md` (serviço Node com `VOLUME /app`). Se houver bind mount com nodemon, a mudança recarrega; senão, `docker cp` dos arquivos alterados + `docker restart ez-call-dialer` (padrão já usado em outros serviços Node deste workspace). Confirmar no log que o serviço reiniciou sem erro.

- [ ] **Step 2: Confirmar o setting na UI**

Abrir Configurações → Discador no frontend. Esperado: campo "Tempo minimo de atendimento da URA (s)" (NumberInput) com valor 2, ao lado de trunk_prefix/did.

- [ ] **Step 3: Cenário ao vivo (usuário)**

Numa campanha URA, discar para um número que devolve answer falso (billsec≈1 — ex.: celular não atendido). Esperado: o attempt termina `status=NO_ANSWER`, `failure_reason=FALSE_ANSWER`, lead **não** vira `COMPLETED` (segue discável); e fica elegível à reciclagem. Calibrar o limiar pela UI se necessário (ex.: 3s) e reconfirmar.

---

## Self-Review (preenchido)

- **Cobertura do spec:** Comportamento → Task 1 (guarda+patch). Config/onde → Tasks 2 (lê) + 3 (propaga) + 4 (seed/UI data-driven). Bordas (null/0/agente/não-URA) → testes da Task 1 + parser da Task 2. Testes → Tasks 1-2 (`node --test`) + Task 5 (e2e). Sem gaps.
- **Placeholders:** nenhum — todo step tem código/comando real.
- **Consistência de tipos:** `uraMinAnswerSec` (Number) usado igual em CallTracker (campo/`_isUraFalseAnswer`), SettingsRepository (retorno) e DialerPipeline (propagação). `failure_reason='FALSE_ANSWER'` e `name='ura_min_answer_seconds'` idênticos em todas as tasks.
