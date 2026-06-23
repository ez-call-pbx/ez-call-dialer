# Discador — Plano B: reaper/reconciliador de itens presos — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Impedir que um lead/item fique preso (re-discagem em loop por evento AMI perdido; `lead.status` "Discando" eterno) e dar ao operador um botão "Destravar presos" — sem tocar chamadas ativas.

**Architecture:** No `ez-call-dialer`: (1) `recoverExpiredReservations` ganha **cap** (item de reserva vencida com `attempts_count >= max_attempts` → `FAILED`, não re-`PENDING`); (2) serviço novo `LeadStatusReconciler` roda no tick e alinha `lead.status` preso à verdade da `dial_queue` (precedência). No `ez-call-api`: endpoint `POST /dialer/campaigns/{id}/unstick` faz um unstick grosseiro (guardado por reserva vencida). No `ez-call-frontend`: botão "Destravar presos" no detalhe da campanha. A camada automática é a fonte da lógica precisa; o manual só "acorda".

**Tech Stack:** Node 18 (CommonJS, `node --test`); PHP 7.4 (Slim + Eloquent Capsule); Next/React/TS + SWR.

**Spec:** `ez-call-dialer/docs/superpowers/specs/2026-06-03-dialer-stuck-reaper-design.md`

---

## ⚠️ Calibração de testes
`ez-call-dialer` usa `node --test`. Testes do reconciliador focam na **lógica de precedência** (`_derive`, pura) + reconcile com `sequelize.query` mockado. O cap testa a estrutura (2 UPDATEs, ordem, status) com `DialQueue.update` mockado. Backend/Frontend: `php -l` / `npx tsc --noEmit` + smoke + E2E.

## Commits
`ez-call-dialer`/`ez-call-api` não são git; `ez-call-frontend` é. `git commit` só quando o Carlos pedir — passos de commit são marcadores.

## File Structure

| Arquivo | Ação | Responsabilidade |
|---|---|---|
| `ez-call-dialer/src/repositories/DialQueueRepository.js` | modificar | cap no `recoverExpiredReservations` |
| `ez-call-dialer/src/services/LeadStatusReconciler.js` | criar | reconciliar `lead.status` preso pela `dial_queue` |
| `ez-call-dialer/test/LeadStatusReconciler.test.js` | criar | unit (precedência + reconcile) |
| `ez-call-dialer/test/DialQueueRepository.cap.test.js` | criar | unit do cap |
| `ez-call-dialer/src/DialerService.js` | modificar | instanciar + injetar o reconciliador no pipeline |
| `ez-call-dialer/src/pipeline/DialerPipeline.js` | modificar | chamar `reconcile(campaignId)` no loop por-campanha |
| `ez-call-api/App/Controller/DialerCampaignController.php` | modificar | método `unstick` |
| `ez-call-api/App/Config/routes.php` | modificar | rota `POST /{id}/unstick` |
| `ez-call-frontend/src/lib/api/dialer.ts` | modificar | `unstickCampaign` |
| `ez-call-frontend/src/hooks/use-dialer-campaigns.ts` | modificar | `unstickAction` |
| `ez-call-frontend/src/views/DiscadorCampanhaDetalhe.tsx` | modificar | botão "Destravar presos" + Confirm + toast |

---

## Task 1: Cap no reclaim (`DialQueueRepository.recoverExpiredReservations`)

**Files:**
- Modify: `ez-call-dialer/src/repositories/DialQueueRepository.js`
- Create: `ez-call-dialer/test/DialQueueRepository.cap.test.js`

- [ ] **Step 1: Teste que falha**

Criar `ez-call-dialer/test/DialQueueRepository.cap.test.js`:

```js
const { test } = require("node:test");
const assert = require("node:assert/strict");
const DialQueueRepository = require("../src/repositories/DialQueueRepository");

// Fake model com spy em update; fake sequelize com literal.
function makeRepo() {
  const calls = [];
  const DialQueue = {
    update(values, opts) {
      calls.push({ values, where: opts.where });
      // 1º update (FAILED) "afeta" 1; 2º (PENDING) "afeta" 2.
      return Promise.resolve([calls.length === 1 ? 1 : 2]);
    },
  };
  const sequelize = { literal: (s) => ({ __literal: s }) };
  const repo = new DialQueueRepository({
    sequelize,
    models: { CampaignDialQueue: DialQueue },
    log: { info() {}, warn() {}, debug() {}, error() {} },
  });
  return { repo, calls };
}

test("cap: esgotados (attempts>=max) viram FAILED ANTES dos demais virarem PENDING", async () => {
  const { repo, calls } = makeRepo();
  const total = await repo.recoverExpiredReservations(9);

  assert.equal(calls.length, 2, "dois UPDATEs (FAILED depois PENDING)");
  assert.equal(calls[0].values.status, "FAILED");
  assert.ok(
    JSON.stringify(calls[0].where).includes("attempts_count >= max_attempts"),
    "1º UPDATE filtra attempts_count >= max_attempts",
  );
  assert.equal(calls[1].values.status, "PENDING");
  // ambos limpam os campos de reserva
  assert.equal(calls[0].values.reserved_by, null);
  assert.equal(calls[1].values.reservation_expires_at, null);
  assert.equal(total, 3, "retorna soma (1 FAILED + 2 PENDING)");
});
```

- [ ] **Step 2: Rodar e ver falhar**

Run: `cd ez-call-dialer && node --test test/DialQueueRepository.cap.test.js`
Expected: FAIL (hoje há 1 UPDATE só, sem ramo FAILED).

- [ ] **Step 3: Implementar o cap**

Em `src/repositories/DialQueueRepository.js`, substituir o corpo de `recoverExpiredReservations` (hoje um único `update` → PENDING) por:

```js
  async recoverExpiredReservations(campaignId = null) {
    const base = {
      status: ["RESERVED", "DIALING"],
      reservation_expires_at: { [Op.lt]: new Date() },
    };
    if (campaignId != null) base.campaign_id = campaignId;

    // 1) Esgotados: reserva vencida E attempts_count >= max_attempts → FAILED definitivo.
    //    Mata o loop de re-discagem quando os eventos AMI se perdem (a tentativa pendurada
    //    já consumiu a última chance). Cumpre o que este método sempre prometeu no docstring.
    const [failed] = await this.DialQueue.update(
      { status: "FAILED", reserved_by: null, reserved_at: null, reservation_expires_at: null },
      { where: { ...base, [Op.and]: [this.sequelize.literal("attempts_count >= max_attempts")] } }
    );

    // 2) Demais vencidos (ainda têm tentativa) → PENDING (re-discam, como antes). Os FAILED do
    //    passo 1 já saíram de RESERVED/DIALING, então não são repegos aqui.
    const [pending] = await this.DialQueue.update(
      { status: "PENDING", reserved_by: null, reserved_at: null, reservation_expires_at: null },
      { where: base }
    );

    if (failed > 0 || pending > 0) {
      this.log.warn(
        `[DialQueueRepository] reservas vencidas: ${pending} → PENDING, ${failed} → FAILED (esgotadas)` +
        (campaignId != null ? ` (campaign=${campaignId})` : "")
      );
    }
    return pending + failed;
  }
```

(O `Op` já está importado no topo do arquivo — usado no `where` atual. `this.sequelize` já existe via constructor.)

- [ ] **Step 4: Rodar e ver passar**

Run: `cd ez-call-dialer && node --test test/DialQueueRepository.cap.test.js`
Expected: PASS.

- [ ] **Step 5: Atualizar o docstring**

No bloco de comentário acima de `recoverExpiredReservations` (linhas ~41-54), trocar a frase "NÃO zera attempts_count: ... evita rediscar infinitamente" por uma que reflita o cap:

```js
   * Cap: itens com attempts_count >= max_attempts viram FAILED (não voltam a PENDING) —
   * encerra de vez o número quando os eventos AMI se perderam (evita re-discagem em loop).
   * Os demais vencidos voltam a PENDING. NÃO zera attempts_count.
```

- [ ] **Step 6: Regressão + commit (marcador)**

Run: `cd ez-call-dialer && node --test`
Expected: suíte verde.

---

## Task 2: `LeadStatusReconciler` (serviço + testes)

**Files:**
- Create: `ez-call-dialer/src/services/LeadStatusReconciler.js`
- Create: `ez-call-dialer/test/LeadStatusReconciler.test.js`

- [ ] **Step 1: Testes que falham**

Criar `ez-call-dialer/test/LeadStatusReconciler.test.js`:

```js
const { test } = require("node:test");
const assert = require("node:assert/strict");
const LeadStatusReconciler = require("../src/services/LeadStatusReconciler");

function makeReconciler(stuckRows) {
  const updates = [];
  const sequelize = {
    query(sql, opts) {
      if (/^\s*SELECT/i.test(sql)) return Promise.resolve(stuckRows);
      updates.push(opts.replacements); // UPDATE
      return Promise.resolve([]);
    },
  };
  const r = new LeadStatusReconciler({ sequelize, log: { warn() {}, info() {}, debug() {} }, graceMs: 120000 });
  return { r, updates };
}

test("_derive: precedência PENDING > COMPLETED > FAILED(INVALID) > sem item", () => {
  const { r } = makeReconciler([]);
  assert.equal(r._derive({ pend: 2, comp: 1, total: 3 }), "READY");      // tem PENDING
  assert.equal(r._derive({ pend: 0, comp: 1, total: 2 }), "COMPLETED");  // contato feito vence
  assert.equal(r._derive({ pend: 0, comp: 0, total: 2 }), "INVALID");    // tem item, todos FAILED
  assert.equal(r._derive({ pend: 0, comp: 0, total: 0 }), "READY");      // sem item de fila
});

test("reconcile: aplica o status derivado por lead e conta por status", async () => {
  const { r, updates } = makeReconciler([
    { id: 10, pend: 1, comp: 0, total: 1 }, // → READY
    { id: 11, pend: 0, comp: 1, total: 2 }, // → COMPLETED
    { id: 12, pend: 0, comp: 0, total: 3 }, // → INVALID
  ]);
  const res = await r.reconcile(9);

  assert.equal(res.reconciled, 3);
  assert.deepEqual(res.byStatus, { READY: 1, COMPLETED: 1, INVALID: 1 });
  assert.deepEqual(updates.map((u) => [u.id, u.next]), [[10, "READY"], [11, "COMPLETED"], [12, "INVALID"]]);
});

test("reconcile: sem presos → no-op", async () => {
  const { r, updates } = makeReconciler([]);
  const res = await r.reconcile(9);
  assert.equal(res.reconciled, 0);
  assert.equal(updates.length, 0);
});
```

- [ ] **Step 2: Rodar e ver falhar**

Run: `cd ez-call-dialer && node --test test/LeadStatusReconciler.test.js`
Expected: FAIL (módulo não existe).

- [ ] **Step 3: Implementar o serviço**

Criar `ez-call-dialer/src/services/LeadStatusReconciler.js`:

```js
/**
 * LeadStatusReconciler (Plano B)
 *
 * Alinha `lead.status` preso à verdade da `dial_queue`. Um lead fica "preso" quando o ciclo
 * de vida de um attempt não fecha (evento AMI perdido / crash): o `createAttempt` setou
 * `lead.status='DIALING'` e nada o corrigiu. A `dial_queue` se auto-cura via
 * `recoverExpiredReservations`, mas NÃO mexe no `lead.status` — este serviço fecha esse gap.
 *
 * Roda no tick (por campanha). Reconciliação PURA: deriva o status do lead pela `dial_queue`,
 * sem tomar decisão de discagem (isso é do ciclo de vida + cap).
 *
 * @module services/LeadStatusReconciler
 */

const { QueryTypes } = require("sequelize");

class LeadStatusReconciler {
  constructor({ sequelize, log, graceMs = 120000 }) {
    this.sequelize = sequelize;
    this.log = log;
    // grace: lead recém-marcado DIALING não é tocado (evita corrida com attempt em criação).
    this.graceMs = graceMs;
  }

  /**
   * Reconcilia leads presos de uma campanha.
   * @returns {Promise<{reconciled:number, byStatus:object}>}
   */
  async reconcile(campaignId) {
    const graceSec = Math.round(this.graceMs / 1000);

    // Presos: DIALING/IN_ATTENDANCE, sem item em-voo (RESERVED/DIALING) e parados > grace.
    // graceSec aplicado via NOW(3) do banco (não `new Date()` bindado — evita skew de timezone).
    const stuck = await this.sequelize.query(
      `
      SELECT l.id AS id,
             SUM(dq.status = 'PENDING')   AS pend,
             SUM(dq.status = 'COMPLETED') AS comp,
             SUM(dq.id IS NOT NULL)       AS total
      FROM dialer_campaign_leads l
      LEFT JOIN dialer_campaign_dial_queue dq
        ON dq.lead_id = l.id AND dq.campaign_id = :campaignId
      WHERE l.campaign_id = :campaignId
        AND l.status IN ('DIALING', 'IN_ATTENDANCE')
        AND l.updated_at < DATE_SUB(NOW(3), INTERVAL :graceSec SECOND)
        AND l.id NOT IN (
          -- "em-voo" inclui ANSWERED (chamada atendida em curso) além de RESERVED/DIALING —
          -- sem isso um lead numa chamada viva > grace viraria INVALID (mata a chamada).
          SELECT lead_id FROM dialer_campaign_dial_queue
          WHERE campaign_id = :campaignId AND status IN ('RESERVED', 'DIALING', 'ANSWERED')
        )
      GROUP BY l.id
      `,
      { replacements: { campaignId, graceSec }, type: QueryTypes.SELECT }
    );

    if (!stuck || stuck.length === 0) return { reconciled: 0, byStatus: {} };

    const byStatus = {};
    for (const row of stuck) {
      const next = this._derive(row);
      await this.sequelize.query(
        `UPDATE dialer_campaign_leads SET status = :next, updated_at = NOW(3)
         WHERE id = :id AND status IN ('DIALING', 'IN_ATTENDANCE')`,
        { replacements: { next, id: row.id } }
      );
      byStatus[next] = (byStatus[next] || 0) + 1;
    }

    this.log.warn(
      `[reconciler] campaign=${campaignId}: ${stuck.length} lead(s) preso(s) reconciliado(s) ${JSON.stringify(byStatus)}`
    );
    return { reconciled: stuck.length, byStatus };
  }

  /** Precedência: PENDING→READY; COMPLETED→COMPLETED (contato feito vence); tem item→INVALID; sem item→READY. */
  _derive(row) {
    const pend = Number(row.pend) || 0;
    const comp = Number(row.comp) || 0;
    const total = Number(row.total) || 0;
    if (pend > 0) return "READY";
    if (comp > 0) return "COMPLETED";
    if (total > 0) return "INVALID"; // tem item, nenhum PENDING/COMPLETED/em-voo → todos FAILED
    return "READY"; // sem item de fila
  }
}

module.exports = LeadStatusReconciler;
```

- [ ] **Step 4: Rodar e ver passar**

Run: `cd ez-call-dialer && node --test test/LeadStatusReconciler.test.js`
Expected: PASS (3 testes).

- [ ] **Step 5: Commit (marcador)**

---

## Task 3: Injetar o reconciliador (DialerService + DialerPipeline)

**Files:**
- Modify: `ez-call-dialer/src/DialerService.js`
- Modify: `ez-call-dialer/src/pipeline/DialerPipeline.js`

- [ ] **Step 1: `require` + instanciar no DialerService**

Em `src/DialerService.js`, junto dos outros `require` de services (perto da linha 37 `const QueueRefillService = require("./services/QueueRefillService");`), adicionar:

```js
const LeadStatusReconciler = require("./services/LeadStatusReconciler");
```

Logo após o bloco do `phonePromotionService` (após a linha `this.callTracker.onAttemptFailed = (info) => phonePromotionService.promoteNextPhone(info);`), adicionar:

```js
    // LeadStatusReconciler (Plano B): alinha lead.status preso à verdade da dial_queue, no tick.
    // grace = 120s (mesma ordem do reservationTtlMs) — não toca lead recém-marcado DIALING.
    const leadStatusReconciler = new LeadStatusReconciler({
      sequelize: this.sequelize,
      log: rootLog.child("reconciler"),
      graceMs: 120000,
    });
```

- [ ] **Step 2: Injetar no pipeline**

No objeto passado a `new DialerPipeline({ ... })` (perto da linha 299), adicionar a chave (ex.: logo após `queueRefillService,`):

```js
      leadStatusReconciler,
```

- [ ] **Step 3: Chamar no loop do tick**

Em `src/pipeline/DialerPipeline.js`, no início do corpo do loop `for (const campaignConfig of tick.campaigns)`, logo após a linha de log `this.log.info(\`──── processando ${campaignConfig.id} ...\`);` e ANTES do gate de janela, adicionar:

```js
      // Reconciliador (Plano B): alinha lead.status preso à verdade da dial_queue. Roda p/ toda
      // campanha do tick, independente de gate/discagem. Erro aqui NÃO derruba o tick.
      if (this.deps.leadStatusReconciler) {
        try {
          await this.deps.leadStatusReconciler.reconcile(campaignConfig.id);
        } catch (err) {
          this.log.warn(`[tick] reconciler falhou (campaign ${campaignConfig.id}): ${err.message}`);
        }
      }
```

- [ ] **Step 4: lint + regressão**

Run: `cd ez-call-dialer && node --check src/DialerService.js && node --check src/pipeline/DialerPipeline.js && node --test`
Expected: sem erro de sintaxe; suíte verde.

- [ ] **Step 5: Commit (marcador)**

---

## Task 4: Backend — endpoint `unstick`

**Files:**
- Modify: `ez-call-api/App/Controller/DialerCampaignController.php`
- Modify: `ez-call-api/App/Config/routes.php`

- [ ] **Step 1: método `unstick`**

Em `App/Controller/DialerCampaignController.php`, adicionar o método (ex.: logo após `status()`):

```php
  /**
   * POST /dialer/campaigns/{id}/unstick — "Destravar presos" (recuperação manual).
   * Acorda itens/leads presos SEM tocar chamada ativa (guarda por reserva vencida). A camada
   * automática do dialer (cap no reclaim + LeadStatusReconciler) assenta o estado fino depois.
   */
  public function unstick($request, $response, $args)
  {
    $id       = $args['id'] ?? false;
    $campaign = DialerCampaign::find($id);
    if (!$campaign) {
      return $response->withJson(['message' => 'Campanha não encontrada'], 404);
    }

    $conn   = DB::connection('default');
    $result = $conn->transaction(function () use ($conn, $id) {
      // (a) itens RESERVED/DIALING com reserva VENCIDA → PENDING (não toca chamada ativa).
      $items = $conn->table('dialer_campaign_dial_queue')
        ->where('campaign_id', $id)
        ->whereIn('status', ['RESERVED', 'DIALING'])
        ->whereRaw('reservation_expires_at < NOW(3)')
        ->update([
          'status'                 => 'PENDING',
          'reserved_by'            => null,
          'reserved_at'            => null,
          'reservation_expires_at' => null,
          'updated_at'             => $conn->raw('NOW(3)'),
        ]);

      // (b) leads DIALING/IN_ATTENDANCE SEM item em-voo → READY (a camada automática refina
      //     para COMPLETED/INVALID conforme a dial_queue nos ticks seguintes).
      $leads = $conn->table('dialer_campaign_leads')
        ->where('campaign_id', $id)
        ->whereIn('status', ['DIALING', 'IN_ATTENDANCE'])
        ->whereNotIn('id', function ($q) use ($id) {
          // "em-voo" inclui ANSWERED (chamada atendida em curso) — não reseta lead com chamada
          // viva. O item-reset (a) acima fica só em RESERVED/DIALING (NUNCA reclama ANSWERED).
          $q->select('lead_id')->from('dialer_campaign_dial_queue')
            ->where('campaign_id', $id)
            ->whereIn('status', ['RESERVED', 'DIALING', 'ANSWERED']);
        })
        ->update(['status' => 'READY', 'updated_at' => $conn->raw('NOW(3)')]);

      return ['unstuck_items' => (int) $items, 'unstuck_leads' => (int) $leads];
    });

    $this->deleteCache(['DialerCampaign:index:*', 'DialerCampaign:list', 'DialerCampaign:show:' . $id]);
    return $response->withJson(array_merge(['success' => true], $result));
  }
```

- [ ] **Step 2: rota**

Em `App/Config/routes.php`, logo após a linha `$campaignGroup->put('/{id}/status', [DialerCampaignController::class, 'status']);` (linha ~133), adicionar:

```php
    $campaignGroup->post('/{id}/unstick', [DialerCampaignController::class, 'unstick']);
```

- [ ] **Step 3: lint**

Run: `docker exec ez-call-api php -l App/Controller/DialerCampaignController.php`
Expected: `No syntax errors detected`.

- [ ] **Step 4: smoke (token admin)**

```bash
TOKEN=$(curl -s -X POST "http://localhost:88/ezcall/api/auth/login/" -H "Content-Type: application/json" -d '{"username":"admin","password":"123123","remember":false}' | node -e 'let s="";process.stdin.on("data",c=>s+=c);process.stdin.on("end",()=>{console.log(JSON.parse(s).token)})')
curl -s -w "\nHTTP %{http_code}\n" -X POST "http://localhost:88/ezcall/api/dialer/campaigns/9/unstick" -H "Authorization: Bearer $TOKEN"
```
Expected: `HTTP 200` com `{"success":true,"unstuck_items":N,"unstuck_leads":M}`. Campanha inexistente → 404.

- [ ] **Step 5: Commit (marcador)**

---

## Task 5: Frontend — botão "Destravar presos"

**Files:**
- Modify: `ez-call-frontend/src/lib/api/dialer.ts`
- Modify: `ez-call-frontend/src/hooks/use-dialer-campaigns.ts`
- Modify: `ez-call-frontend/src/views/DiscadorCampanhaDetalhe.tsx`

- [ ] **Step 1: `unstickCampaign` no api client**

Em `src/lib/api/dialer.ts`, logo após o método `updateCampaignStatus` (linha ~133), adicionar:

```ts
  /** Destrava itens/leads presos da campanha (não toca chamada ativa). */
  async unstickCampaign(id: string | number) {
    return withPresentation<{ unstuck_items: number; unstuck_leads: number }>(
      () =>
        this.post<{ unstuck_items: number; unstuck_leads: number }>(
          `/dialer/campaigns/${id}/unstick`,
          {},
        ),
      `/dialer/campaigns/${id}/unstick`,
      "post",
      {},
    );
  }
```

- [ ] **Step 2: `unstickAction` no hook**

Em `src/hooks/use-dialer-campaigns.ts`, dentro de `useDialerCampaignActions`, após o `changeStatusAction`, adicionar:

```ts
  const unstickAction = async (id: string | number) => {
    const result = await dialerApi.unstickCampaign(id);
    if (result.error) throw new Error(result.error);
    await invalidateAllForPrefix("dialer-campaigns");
    await refetchKey(campaignDetailKey(id)); // revalida o detalhe (key crua)
    await refetchKey(`/dialer/campaigns/${id}/overview`); // overview reflete os leads reconciliados
    return result.data;
  };
```

E incluir `unstickAction` no objeto retornado por `useDialerCampaignActions` (junto de `changeStatusAction`, `deleteAction`):

```ts
    unstickAction,
```

(`refetchKey` e `campaignDetailKey` já existem no arquivo — usados pelo fix de revalidação do detalhe.)

- [ ] **Step 3: botão + Confirm + handler na view**

Em `src/views/DiscadorCampanhaDetalhe.tsx`:

(a) garantir os imports (Button já é usado p/ o status; adicionar `Confirm`):

```tsx
import { Button } from "@/components/Button";
import { Confirm } from "@/components/Dialog";
```

(b) desestruturar `unstickAction` do hook (onde já pega `useCampaign, changeStatusAction`):

```tsx
  const { useCampaign, changeStatusAction, unstickAction } = useDialerCampaigns();
```

(c) estado + handler (perto do `handleStatusChange`):

```tsx
  const [unstickOpen, setUnstickOpen] = useState(false);

  const handleUnstick = async () => {
    try {
      const r = await unstickAction(campaignId);
      const items = r?.unstuck_items ?? 0;
      const leads = r?.unstuck_leads ?? 0;
      toast(`Destravado: ${items} item(ns) de fila e ${leads} lead(s).`, "success");
    } catch (e) {
      toast(e instanceof Error ? e.message : "Erro ao destravar.", "error");
    } finally {
      setUnstickOpen(false);
    }
  };
```

(d) adicionar o botão no cluster do header — substituir `renderHeaderActions`:

```tsx
  const renderHeaderActions = () => {
    if (!campaign) return null;
    return (
      <div className="flex items-center gap-2">
        <Button variant="secondary" size="md" onClick={() => setUnstickOpen(true)}>
          Destravar presos
        </Button>
        {renderStatusButton()}
      </div>
    );
  };
```

(e) renderizar o `Confirm` (perto do final do `return`, junto dos outros overlays/dialogs):

```tsx
      <Confirm
        open={unstickOpen}
        onClose={() => setUnstickOpen(false)}
        onConfirm={handleUnstick}
        title="Destravar presos"
        message={
          "Reseta leads/itens presos (status 'Discando' sem chamada em andamento) para que voltem ao fluxo. NÃO afeta chamadas ativas. Pode rodar quantas vezes quiser."
        }
        confirmText="Destravar"
        cancelText="Cancelar"
      />
```

(Se `useState` ainda não estiver importado de `react` no arquivo, ele já está — a view usa estado para abas/etc.)

- [ ] **Step 4: tsc**

Run: `cd ez-call-frontend && npx tsc --noEmit`
Expected: sem erro.

- [ ] **Step 5: Commit (frontend é git — só se autorizado)**

---

## Task 6: Gates finais + E2E

- [ ] **Step 1:** `cd ez-call-dialer && node --test` (suíte inteira) + `node --check` nos arquivos tocados.
- [ ] **Step 2:** `docker exec ez-call-api php -l App/Controller/DialerCampaignController.php` + `php -l App/Config/routes.php` + `cd ez-call-frontend && npx tsc --noEmit`.
- [ ] **Step 3: E2E (`localhost:88`):**
  1. Forçar um preso: `UPDATE dialer_campaign_leads SET status='DIALING', updated_at = DATE_SUB(NOW(3), INTERVAL 5 MINUTE) WHERE id=<lead de teste>` (sem item RESERVED/DIALING). No detalhe da campanha → **"Destravar presos"** → toast com contadores → o lead some de "Discando" (vira READY/COMPLETED/INVALID conforme a dial_queue).
  2. Cap: deixar um item `dial_queue` `DIALING` com `attempts_count = max_attempts` e `reservation_expires_at` no passado → no próximo tick (campanha ativa) vira `FAILED` (não re-disca). Conferir no log `→ FAILED (esgotadas)`.
  3. Reconciliador automático: lead `DIALING` parado > 2min sem item em-voo, campanha ativa → no tick o `lead.status` é corrigido sem ação manual.
  4. Não-regressão: chamada URA real em andamento (reserva válida) NÃO é destravada nem pelo botão nem pelo cap.

---

## Self-Review

**Spec coverage:**
- Tratativa 1 (cap → FAILED por max_attempts; não toca reserva válida) → Task 1 ✓
- Tratativa 2 (reconciliador, precedência PENDING>COMPLETED>INVALID>READY, grace) → Task 2 + wiring Task 3 ✓
- Tratativa 3 (endpoint unstick guardado por reserva vencida + botão por-campanha) → Task 4 + Task 5 ✓
- Edge "nunca toca chamada ativa" → cap usa `reservation_expires_at < NOW` (Task 1); unstick idem (`whereRaw NOW(3)`, Task 4); reconciliador exige ausência de item em-voo (Task 2) ✓
- Idempotência → cap/reconcile/unstick no-op sem presos ✓
- Sem hop HTTP PHP→dialer → unstick escreve MySQL direto (Task 4) ✓

**Placeholder scan:** nenhum — todo passo tem código/comando concreto.

**Type/consistency:** `recoverExpiredReservations` mantém assinatura (`campaignId`) e retorno (número). `LeadStatusReconciler.reconcile(campaignId)` → `{reconciled, byStatus}`; `_derive(row)` lê `pend/comp/total`. `leadStatusReconciler` injetado no pipeline e lido em `this.deps.leadStatusReconciler` (guardado por `if`). Backend retorna `{success, unstuck_items, unstuck_leads}`; `unstickCampaign` tipa esse shape; `unstickAction` retorna `result.data`; a view lê `r?.unstuck_items/leads`. `refetchKey`/`campaignDetailKey` já existem no hook. Rota `POST /{id}/unstick` casa o controller `unstick`.

**Ordem TDD:** Tasks 1 e 2 escrevem teste→falha→implementação→passa; Task 3 só faz wiring (regressão pela suíte). Backend/Frontend validados por php -l/tsc/smoke/E2E.
