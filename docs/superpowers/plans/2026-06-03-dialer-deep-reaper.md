# Discador — Deep reaper (hardening dos residuais) — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Fechar os 3 residuais de "preso" (campanha não-ACTIVE; `ANSWERED` preso; `DIALING` com `reservation_expires_at NULL`) com um job periódico ("deep reaper") fora do tick.

**Architecture:** Novo serviço `StuckReaper` (setInterval, default 5min, all-campaigns) orquestra 3 passos idempotentes: `recoverExpiredReservations(null)` (já existe) → `reapStaleInFlight(maxAge)` (NOVO backstop de duração) → `reconcileAll()` (NOVO; itera campanhas com leads presos). Só `ez-call-dialer`, sem migração.

**Tech Stack:** Node 18 (CommonJS, `node --test`), Sequelize 6 + mysql2.

**Spec:** `ez-call-dialer/docs/superpowers/specs/2026-06-03-dialer-deep-reaper-design.md`

---

## ⚠️ Calibração de testes
`node --test`. Unidades mockam `sequelize`/model. Datas SEMPRE via `NOW(3)`/`DATE_SUB(NOW(3), INTERVAL :n SECOND)` no SQL — nunca `new Date()` bindado (bug de timezone conhecido).

## Commits
`ez-call-dialer` não é git. Passos de commit são marcadores (pular).

## File Structure

| Arquivo | Ação | Responsabilidade |
|---|---|---|
| `src/repositories/DialQueueRepository.js` | modificar | novo `reapStaleInFlight(maxAgeMs)` (backstop de duração) |
| `src/services/LeadStatusReconciler.js` | modificar | novo `reconcileAll()` (itera campanhas com presos) |
| `src/services/StuckReaper.js` | criar | orquestrador (3 passos + setInterval) |
| `src/config.js` | modificar | envs `reaperIntervalMs`, `maxCallAgeMs` |
| `src/DialerService.js` | modificar | instanciar + `start()`/`stop()` o reaper |
| `test/DialQueueRepository.reapStaleInFlight.test.js` | criar | unit do backstop |
| `test/LeadStatusReconciler.reconcileAll.test.js` | criar | unit do reconcileAll |
| `test/StuckReaper.test.js` | criar | unit do orquestrador |

---

## Task 1: `reapStaleInFlight(maxAgeMs)` no DialQueueRepository (backstop)

**Files:**
- Modify: `ez-call-dialer/src/repositories/DialQueueRepository.js`
- Create: `ez-call-dialer/test/DialQueueRepository.reapStaleInFlight.test.js`

- [ ] **Step 1: Teste que falha**

Criar `ez-call-dialer/test/DialQueueRepository.reapStaleInFlight.test.js`:

```js
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { Op } = require("sequelize");
const DialQueueRepository = require("../src/repositories/DialQueueRepository");

function makeRepo() {
  const modelUpdates = [];
  const rawQueries = [];
  const DialQueue = {
    update(values, opts) {
      modelUpdates.push({ values, where: opts.where });
      // 1ª chamada (ANSWERED→COMPLETED) afeta 3; 2ª (DIALING→FAILED) afeta 2.
      return Promise.resolve([modelUpdates.length === 1 ? 3 : 2]);
    },
  };
  const sequelize = {
    literal: (s) => ({ __literal: s }),
    query(sql) { rawQueries.push(sql); return Promise.resolve([{}]); },
  };
  const repo = new DialQueueRepository({
    sequelize,
    models: { CampaignDialQueue: DialQueue },
    log: { info() {}, warn() {}, debug() {}, error() {} },
  });
  return { repo, modelUpdates, rawQueries };
}

test("reapStaleInFlight: ANSWERED velho → COMPLETED; DIALING velho → FAILED; conta os dois", async () => {
  const { repo, modelUpdates, rawQueries } = makeRepo();
  const res = await repo.reapStaleInFlight(3600000); // 1h

  // 2 updates de model (dial_queue): ANSWERED→COMPLETED depois DIALING→FAILED
  assert.equal(modelUpdates.length, 2);
  assert.equal(modelUpdates[0].values.status, "COMPLETED");
  assert.equal(modelUpdates[0].where.status, "ANSWERED");
  assert.ok(modelUpdates[0].where.updated_at[Op.lt], "filtra por updated_at < cutoff (não toca chamada viva)");
  assert.equal(modelUpdates[1].values.status, "FAILED");
  assert.equal(modelUpdates[1].where.status, "DIALING");
  assert.equal(modelUpdates[1].values.reserved_by, null); // limpa reserva

  // 2 raw queries fecham o attempt vinculado com o marcador
  assert.ok(rawQueries.some((q) => /REAPED_STUCK_ANSWERED/.test(q)), "marca attempt ANSWERED reaped");
  assert.ok(rawQueries.some((q) => /REAPED_STUCK_DIALING/.test(q)), "marca attempt DIALING reaped");

  assert.deepEqual(res, { reapedAnswered: 3, reapedDialing: 2 });
});
```

- [ ] **Step 2: Rodar e ver falhar**

Run: `cd ez-call-dialer && node --test test/DialQueueRepository.reapStaleInFlight.test.js`
Expected: FAIL (`reapStaleInFlight` não existe).

- [ ] **Step 3: Implementar `reapStaleInFlight`**

Em `src/repositories/DialQueueRepository.js`, adicionar o método (ex.: logo após `recoverExpiredReservations`):

```js
  /**
   * Backstop de duração (deep reaper): itens parados há mais que maxAgeMs em DIALING/ANSWERED
   * são considerados mortos (chamada real não dura tanto) e terminalizados — fecha os residuais
   * que o reclaim por reserva não pega (ANSWERED preso; DIALING com reservation_expires_at NULL).
   * Mede pelo `updated_at` (quando o item entrou no estado atual). Fecha o attempt vinculado
   * (last_attempt_id) com um failure_reason marcador. NUNCA toca item < maxAgeMs (chamada viva).
   *
   * Ordem por ramo: marca o ATTEMPT antes (o JOIN filtra por dq.status, que o UPDATE do dq muda).
   *
   * @param {number} maxAgeMs - idade máxima no estado antes de considerar morto.
   * @returns {Promise<{reapedAnswered:number, reapedDialing:number}>}
   */
  async reapStaleInFlight(maxAgeMs) {
    const ageSec = Math.max(1, Math.round(maxAgeMs / 1000));
    const cutoff = this.sequelize.literal(`DATE_SUB(NOW(3), INTERVAL ${ageSec} SECOND)`);

    // ── ANSWERED morto: atendeu, término perdido → NÃO re-disca (contato feito).
    // 1) fecha o attempt vinculado com o marcador (enquanto dq.status ainda é ANSWERED).
    await this.sequelize.query(
      `UPDATE dialer_campaign_call_attempts a
         JOIN dialer_campaign_dial_queue dq ON dq.last_attempt_id = a.id
          SET a.status = 'FINISHED', a.failure_reason = 'REAPED_STUCK_ANSWERED',
              a.ended_at = NOW(3), a.updated_at = NOW(3)
        WHERE dq.status = 'ANSWERED'
          AND dq.updated_at < DATE_SUB(NOW(3), INTERVAL :ageSec SECOND)
          AND a.ended_at IS NULL`,
      { replacements: { ageSec } }
    );
    // 2) dial_queue ANSWERED → COMPLETED (terminal; não re-disca).
    const [reapedAnswered] = await this.DialQueue.update(
      { status: "COMPLETED" },
      { where: { status: "ANSWERED", updated_at: { [Op.lt]: cutoff } } }
    );

    // ── DIALING morto: nunca atendeu (sem contato) → FAILED (lead reconcilia depois).
    //    Pega de brinde o DIALING com reservation_expires_at NULL (reclaim normal ignora).
    await this.sequelize.query(
      `UPDATE dialer_campaign_call_attempts a
         JOIN dialer_campaign_dial_queue dq ON dq.last_attempt_id = a.id
          SET a.status = 'NO_ANSWER', a.failure_reason = 'REAPED_STUCK_DIALING',
              a.ended_at = NOW(3), a.updated_at = NOW(3)
        WHERE dq.status = 'DIALING'
          AND dq.updated_at < DATE_SUB(NOW(3), INTERVAL :ageSec SECOND)
          AND a.ended_at IS NULL`,
      { replacements: { ageSec } }
    );
    const [reapedDialing] = await this.DialQueue.update(
      { status: "FAILED", reserved_by: null, reserved_at: null, reservation_expires_at: null },
      { where: { status: "DIALING", updated_at: { [Op.lt]: cutoff } } }
    );

    if (reapedAnswered > 0 || reapedDialing > 0) {
      this.log.warn(
        `[reaper] backstop ${ageSec}s: ${reapedAnswered} ANSWERED→COMPLETED, ${reapedDialing} DIALING→FAILED`
      );
    }
    return { reapedAnswered, reapedDialing };
  }
```

(`Op` já está importado no topo: `const { QueryTypes, Op } = require("sequelize")`.)

- [ ] **Step 4: Rodar e ver passar**

Run: `cd ez-call-dialer && node --test test/DialQueueRepository.reapStaleInFlight.test.js`
Expected: PASS.

- [ ] **Step 5: Regressão + commit (marcador)**

Run: `cd ez-call-dialer && node --test`
Expected: suíte verde.

---

## Task 2: `reconcileAll()` no LeadStatusReconciler

**Files:**
- Modify: `ez-call-dialer/src/services/LeadStatusReconciler.js`
- Create: `ez-call-dialer/test/LeadStatusReconciler.reconcileAll.test.js`

- [ ] **Step 1: Teste que falha**

Criar `ez-call-dialer/test/LeadStatusReconciler.reconcileAll.test.js`:

```js
const { test } = require("node:test");
const assert = require("node:assert/strict");
const LeadStatusReconciler = require("../src/services/LeadStatusReconciler");

test("reconcileAll: itera as campanhas com presos e acumula contadores", async () => {
  const sequelize = {
    query: async (sql) => (/SELECT\s+DISTINCT/i.test(sql) ? [{ campaignId: 9 }, { campaignId: 12 }] : []),
  };
  const r = new LeadStatusReconciler({ sequelize, log: { warn() {}, info() {}, debug() {} }, graceMs: 120000 });

  // Stub do reconcile por-campanha (já testado isoladamente) p/ focar no loop/acúmulo.
  const calls = [];
  r.reconcile = async (cid) => {
    calls.push(cid);
    return cid === 9
      ? { reconciled: 2, byStatus: { READY: 2 } }
      : { reconciled: 1, byStatus: { INVALID: 1 } };
  };

  const res = await r.reconcileAll();
  assert.deepEqual(calls, [9, 12]);
  assert.equal(res.reconciled, 3);
  assert.equal(res.campaigns, 2);
  assert.deepEqual(res.byStatus, { READY: 2, INVALID: 1 });
});

test("reconcileAll: sem campanhas com presos → no-op", async () => {
  const sequelize = { query: async () => [] };
  const r = new LeadStatusReconciler({ sequelize, log: { warn() {}, info() {}, debug() {} }, graceMs: 120000 });
  const res = await r.reconcileAll();
  assert.deepEqual(res, { reconciled: 0, byStatus: {}, campaigns: 0 });
});
```

- [ ] **Step 2: Rodar e ver falhar**

Run: `cd ez-call-dialer && node --test test/LeadStatusReconciler.reconcileAll.test.js`
Expected: FAIL (`reconcileAll` não existe).

- [ ] **Step 3: Implementar `reconcileAll`**

Em `src/services/LeadStatusReconciler.js`, adicionar o método (após `reconcile`):

```js
  /**
   * Variante all-campaigns: lista os campaign_id DISTINTOS com lead candidato a preso e roda o
   * `reconcile(campaignId)` (já testado) para cada um. Usado pelo deep reaper (fora do tick),
   * cobrindo campanhas não-ACTIVE que o tick não processa.
   * @returns {Promise<{reconciled:number, byStatus:object, campaigns:number}>}
   */
  async reconcileAll() {
    const graceSec = Math.round(this.graceMs / 1000);
    const rows = await this.sequelize.query(
      `SELECT DISTINCT campaign_id AS campaignId
         FROM dialer_campaign_leads
        WHERE status IN ('DIALING', 'IN_ATTENDANCE')
          AND updated_at < DATE_SUB(NOW(3), INTERVAL :graceSec SECOND)`,
      { replacements: { graceSec }, type: QueryTypes.SELECT }
    );

    let reconciled = 0;
    const byStatus = {};
    for (const row of rows) {
      const res = await this.reconcile(row.campaignId);
      reconciled += res.reconciled;
      for (const [k, v] of Object.entries(res.byStatus)) {
        byStatus[k] = (byStatus[k] || 0) + v;
      }
    }
    return { reconciled, byStatus, campaigns: rows.length };
  }
```

(`QueryTypes` já está importado no topo: `const { QueryTypes } = require("sequelize")`.)

- [ ] **Step 4: Rodar e ver passar**

Run: `cd ez-call-dialer && node --test test/LeadStatusReconciler.reconcileAll.test.js`
Expected: PASS (2 testes).

- [ ] **Step 5: Commit (marcador)**

---

## Task 3: serviço `StuckReaper` (orquestrador)

**Files:**
- Create: `ez-call-dialer/src/services/StuckReaper.js`
- Create: `ez-call-dialer/test/StuckReaper.test.js`

- [ ] **Step 1: Teste que falha**

Criar `ez-call-dialer/test/StuckReaper.test.js`:

```js
const { test } = require("node:test");
const assert = require("node:assert/strict");
const StuckReaper = require("../src/services/StuckReaper");

const nolog = { info() {}, warn() {}, debug() {}, error() {} };

test("runOnce: chama os 3 passos na ordem (reclaim → backstop → reconcile)", async () => {
  const order = [];
  const reaper = new StuckReaper({
    dialQueueRepository: {
      recoverExpiredReservations: async (id) => { order.push(`reclaim:${id}`); },
      reapStaleInFlight: async (ms) => { order.push(`backstop:${ms}`); },
    },
    leadStatusReconciler: { reconcileAll: async () => { order.push("reconcile"); } },
    log: nolog,
    intervalMs: 300000,
    maxCallAgeMs: 3600000,
  });
  await reaper.runOnce();
  assert.deepEqual(order, ["reclaim:null", "backstop:3600000", "reconcile"]);
});

test("runOnce: um passo que lança NÃO impede os demais", async () => {
  const order = [];
  const reaper = new StuckReaper({
    dialQueueRepository: {
      recoverExpiredReservations: async () => { throw new Error("boom"); },
      reapStaleInFlight: async () => { order.push("backstop"); },
    },
    leadStatusReconciler: { reconcileAll: async () => { order.push("reconcile"); } },
    log: nolog,
  });
  await reaper.runOnce(); // não rejeita
  assert.deepEqual(order, ["backstop", "reconcile"]);
});

test("start: intervalMs=0 → não agenda timer", () => {
  const reaper = new StuckReaper({ dialQueueRepository: {}, leadStatusReconciler: {}, log: nolog, intervalMs: 0 });
  reaper.start();
  assert.equal(reaper._timer, null);
  reaper.stop(); // idempotente
});
```

- [ ] **Step 2: Rodar e ver falhar**

Run: `cd ez-call-dialer && node --test test/StuckReaper.test.js`
Expected: FAIL (módulo não existe).

- [ ] **Step 3: Implementar o serviço**

Criar `ez-call-dialer/src/services/StuckReaper.js`:

```js
/**
 * StuckReaper (deep reaper) — Plano B, hardening.
 *
 * Job periódico FORA do tick de 5s (que só processa campanhas ACTIVE). Roda all-campaigns e
 * orquestra 3 passos idempotentes, nesta ordem (a reconciliação lê a dial_queue já terminalizada
 * pelo backstop):
 *   1. recoverExpiredReservations(null) — reclaim+cap em TODAS as campanhas.
 *   2. reapStaleInFlight(maxCallAgeMs)   — backstop de duração (ANSWERED/DIALING velho → terminal).
 *   3. reconcileAll()                    — alinha lead.status preso em todas as campanhas.
 *
 * Cada passo é isolado (try/catch): um erro loga warn e NÃO impede os demais nem derruba o serviço.
 *
 * @module services/StuckReaper
 */

class StuckReaper {
  constructor({ dialQueueRepository, leadStatusReconciler, log, intervalMs = 300000, maxCallAgeMs = 3600000 }) {
    this.dialQueueRepository = dialQueueRepository;
    this.leadStatusReconciler = leadStatusReconciler;
    this.log = log;
    this.intervalMs = intervalMs;
    this.maxCallAgeMs = maxCallAgeMs;
    this._timer = null;
  }

  async runOnce() {
    // 1) reclaim all-campaigns (reserva vencida → PENDING / FAILED se esgotada).
    try {
      await this.dialQueueRepository.recoverExpiredReservations(null);
    } catch (e) {
      this.log.warn(`[reaper] reclaim falhou: ${e.message}`);
    }
    // 2) backstop de duração (ANSWERED/DIALING parado > maxCallAgeMs → terminal).
    try {
      await this.dialQueueRepository.reapStaleInFlight(this.maxCallAgeMs);
    } catch (e) {
      this.log.warn(`[reaper] backstop falhou: ${e.message}`);
    }
    // 3) reconcilia lead.status preso em todas as campanhas.
    try {
      await this.leadStatusReconciler.reconcileAll();
    } catch (e) {
      this.log.warn(`[reaper] reconcile falhou: ${e.message}`);
    }
  }

  start() {
    if (!this.intervalMs || this.intervalMs <= 0) {
      this.log.info("StuckReaper desativado (DIALER_REAPER_INTERVAL_MS=0)");
      return;
    }
    this.log.info(`StuckReaper iniciado (intervalo=${this.intervalMs}ms, teto=${this.maxCallAgeMs}ms)`);
    this._timer = setInterval(() => {
      this.runOnce().catch((e) => this.log.error(`[reaper] runOnce: ${e.message}`));
    }, this.intervalMs);
    // unref: não impede o processo de encerrar.
    if (typeof this._timer.unref === "function") this._timer.unref();
  }

  stop() {
    if (this._timer) {
      clearInterval(this._timer);
      this._timer = null;
    }
  }
}

module.exports = StuckReaper;
```

- [ ] **Step 4: Rodar e ver passar**

Run: `cd ez-call-dialer && node --test test/StuckReaper.test.js`
Expected: PASS (3 testes).

- [ ] **Step 5: Commit (marcador)**

---

## Task 4: config + wiring no DialerService

**Files:**
- Modify: `ez-call-dialer/src/config.js`
- Modify: `ez-call-dialer/src/DialerService.js`

- [ ] **Step 1: envs no config.js**

Em `src/config.js`, dentro do objeto `dialer: { ... }`, logo após a linha `rosterCalibrationMs: parseInt(env.DIALER_ROSTER_CALIBRATION_MS || "60000", 10),`, adicionar:

```js
    // Deep reaper (hardening dos residuais de "preso"): job periódico FORA do tick.
    // 0 desliga. Default 5 min.
    reaperIntervalMs: parseInt(env.DIALER_REAPER_INTERVAL_MS || "300000", 10),
    // Teto do backstop: item DIALING/ANSWERED parado mais que isso = morto. Default 1h.
    maxCallAgeMs: parseInt(env.DIALER_MAX_CALL_AGE_MS || "3600000", 10),
```

- [ ] **Step 2: `require` do StuckReaper no DialerService**

Em `src/DialerService.js`, junto dos outros `require` de services (perto de `const LeadStatusReconciler = require("./services/LeadStatusReconciler");`), adicionar:

```js
const StuckReaper = require("./services/StuckReaper");
```

- [ ] **Step 3: instanciar + start após o `leadStatusReconciler`**

Em `src/DialerService.js`, logo após o bloco `const leadStatusReconciler = new LeadStatusReconciler({ ... });` (≈ linha 290-295), adicionar:

```js
    // Deep reaper (Plano B hardening): fecha os residuais que o tick (só-ACTIVE) não pega —
    // campanha pausada, ANSWERED preso, DIALING com reserva NULL. Roda fora do tick.
    this.stuckReaper = new StuckReaper({
      dialQueueRepository: numberPicker, // = DialQueueRepository (reclaim + reapStaleInFlight)
      leadStatusReconciler,
      log: rootLog.child("reaper"),
      intervalMs: config.dialer.reaperIntervalMs,
      maxCallAgeMs: config.dialer.maxCallAgeMs,
    });
    this.stuckReaper.start();
```

(`numberPicker` é a instância de `DialQueueRepository` declarada antes — `const numberPicker = new DialQueueRepository({...})`. `leadStatusReconciler` está em escopo.)

- [ ] **Step 4: parar no shutdown**

Em `src/DialerService.js`, no método `stop(signal)`, junto das outras paradas (perto de `try { if (this.queueRosterService) await this.queueRosterService.stop(); } ...`), adicionar:

```js
    try { if (this.stuckReaper) this.stuckReaper.stop(); } catch (e) { this.log.error("stop reaper:", e.message); }
```

- [ ] **Step 5: lint + regressão**

Run: `cd ez-call-dialer && node --check src/config.js && node --check src/DialerService.js && node --check src/services/StuckReaper.js && node --test`
Expected: sem erro de sintaxe; suíte verde.

- [ ] **Step 6: Commit (marcador)**

---

## Task 5: Gates finais + E2E

- [ ] **Step 1:** `cd ez-call-dialer && node --test` (suíte inteira) + `node --check` nos 5 arquivos tocados/criados.
- [ ] **Step 2: E2E (`localhost:88` / MySQL, campanha de teste):**
  1. Numa campanha **PAUSADA**, forçar um preso: `UPDATE dialer_campaign_dial_queue SET status='ANSWERED', updated_at=DATE_SUB(NOW(3), INTERVAL 2 HOUR) WHERE id=<X>;` + `UPDATE dialer_campaign_leads SET status='IN_ATTENDANCE', updated_at=DATE_SUB(NOW(3),INTERVAL 2 HOUR) WHERE id=<lead>;`. Esperar 1 ciclo do reaper (ou reiniciar o dialer): item → `COMPLETED`, attempt vinculado com `failure_reason='REAPED_STUCK_ANSWERED'`, lead → `COMPLETED`.
  2. `DIALING` 2h numa pausada → `FAILED` → lead `READY`/`INVALID` (conforme telefones restantes). Conferir log `[reaper] backstop ...`.
  3. **Não-regressão:** item `ANSWERED` recente (`updated_at` agora) → **intocado** pelo reaper.
  4. Conferir que com `DIALER_REAPER_INTERVAL_MS=0` o reaper não inicia (log "desativado").

---

## Self-Review

**Spec coverage:**
- Passo 1 reclaim(null) → usado pelo StuckReaper.runOnce (Task 3) ✓
- Passo 2 backstop `reapStaleInFlight` (DIALING→FAILED incl. reservation NULL; ANSWERED→COMPLETED + marcador; nunca < N) → Task 1 ✓
- Passo 3 `reconcileAll` (itera campanhas com presos, reusa `reconcile`) → Task 2 ✓
- Orquestrador setInterval + 3 passos isolados + on/off por env → Task 3 ✓
- Config envs + wiring start/stop → Task 4 ✓
- Casos 1 (não-ACTIVE: reclaim(null)+reconcileAll rodam fora do tick), 2 (ANSWERED preso: backstop), 3 (DIALING reserva NULL: backstop por updated_at) → cobertos ✓

**Placeholder scan:** nenhum.

**Type/consistency:** `reapStaleInFlight(maxAgeMs)` → `{reapedAnswered, reapedDialing}`; `reconcileAll()` → `{reconciled, byStatus, campaigns}`; `StuckReaper` consome `dialQueueRepository.recoverExpiredReservations(null)` + `.reapStaleInFlight(maxCallAgeMs)` + `leadStatusReconciler.reconcileAll()`. `numberPicker` (DialQueueRepository) e `leadStatusReconciler` em escopo no DialerService. Envs `reaperIntervalMs`/`maxCallAgeMs` lidas de `config.dialer`. Datas via `NOW(3)`/`DATE_SUB` (sem `new Date()` bindado).

**Ordem TDD:** Tasks 1-3 escrevem teste→falha→implementação→passa; Task 4 é wiring (regressão pela suíte). Backstop guardado por `Op.lt cutoff` (nunca toca < N).
