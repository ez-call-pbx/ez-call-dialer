# Discador — Reciclagem de leads sem-sucesso — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) ou superpowers:executing-plans. Steps usam checkbox (`- [ ]`).

**Goal:** Reciclar (re-ativar) leads terminais de no-contato para novas rodadas seletivas, com auditoria/métricas por rodada — sem duplicar leads e sem lista nova.

**Architecture:** Migração (1 tabela `dialer_campaign_recycles` + 3 colunas: `is_recyclable`, `current_recycle_id`, `recycle_id`). PHP faz a re-ativação (intenção) + preview/auditoria/métricas; o Node só carimba `recycle_id` no `createAttempt`; o front tem o modal de reciclar + histórico. "Reciclagem #N" = operação/rodada, não lista.

**Tech Stack:** MySQL 8 (umzug migrations), PHP 7.4 (Slim + Eloquent Capsule), Node 18 (Sequelize, `node --test`), Next/React/TS.

**Spec:** `ez-call-dialer/docs/superpowers/specs/2026-06-04-dialer-lead-recycling-design.md`

---

## ⚠️ Calibração
- Migrator: umzug com tracking (`dialer_migrations`) → roda 1x; **DDL plana** (sem procedures/DELIMITER — o splitter quebra). `ALTER ADD COLUMN`/`CREATE INDEX` simples (como `0009`).
- **Gotcha do migrator:** o nodemon só reinicia ao mudar `.js`. Após criar a `.sql`, **tocar um `.js`** (ex.: `touch src/index.js`) ou `docker restart` p/ aplicar.
- Datas em SQL via `NOW(3)` (nunca `new Date()` bindado).
- Commits: dialer/api não-git; front git. `git commit` só quando o Carlos pedir.

## File Structure

| Arquivo | Ação | Responsabilidade |
|---|---|---|
| `ez-call-dialer/migrations/0010-dialer-recycling.sql` | criar | tabela `dialer_campaign_recycles` + 3 colunas |
| `ez-call-dialer/src/models/CampaignCallAttempt.js` | modificar | atributo `recycle_id` |
| `ez-call-dialer/src/models/CampaignLead.js` | modificar | atributo `current_recycle_id` |
| `ez-call-dialer/src/repositories/CallAttemptRepository.js` | modificar | `createAttempt` carimba `recycle_id` |
| `ez-call-dialer/test/CallAttemptRepository.recycleStamp.test.js` | criar | unit do carimbo |
| `ez-call-api/App/Model/Dialer/DialerCampaignDisposition.php` | modificar | `is_recyclable` ($fillable/$casts) |
| `ez-call-api/App/Controller/DialerCampaignDispositionController.php` | modificar | `is_recyclable` no `$flags` |
| `ez-call-api/App/Model/Dialer/DialerCampaignRecycle.php` | criar | model da tabela de operações |
| `ez-call-api/App/Controller/DialerRecycleController.php` | criar | `preview` / `recycle` / `index` |
| `ez-call-api/App/Config/routes.php` | modificar | 3 rotas de reciclagem |
| `ez-call-frontend/src/types/dialer.ts` | modificar | tipos de reciclagem + `is_recyclable` |
| `ez-call-frontend/src/lib/api/dialer.ts` | modificar | `recyclePreview`/`recycle`/`listRecycles` |
| `ez-call-frontend/src/hooks/use-dialer-recycles.ts` | criar | hook do modal + histórico |
| `ez-call-frontend/src/modules/dialer/campaign-detail/recycle-dialog.tsx` | criar | modal de reciclar (preview+seleção) |
| `ez-call-frontend/src/modules/dialer/campaign-detail/tab-recycles.tsx` | criar | aba/histórico de reciclagens |
| `ez-call-frontend/src/views/DiscadorCampanhaDetalhe.tsx` | modificar | botão "Reciclar" + aba "Reciclagens" |
| `ez-call-frontend/src/modules/dialer/campaign-detail/disposition-form.tsx` | modificar | checkbox "Reciclável" |

---

## Task 1: Migração 0010 (schema da reciclagem)

**Files:** Create `ez-call-dialer/migrations/0010-dialer-recycling.sql`

- [ ] **Step 1: criar a migração (DDL plana)**

```sql
-- Reciclagem de leads sem-sucesso. Sem .down.sql (migrator faz glob; down viraria fantasma).
-- Reversão manual: DROP TABLE dialer_campaign_recycles; DROP COLUMN is_recyclable/current_recycle_id/recycle_id.

CREATE TABLE IF NOT EXISTS dialer_campaign_recycles (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
    campaign_id BIGINT UNSIGNED NOT NULL,
    criteria JSON NULL COMMENT 'desfechos/dispositions selecionados na operação',
    leads_count INT UNSIGNED NOT NULL DEFAULT 0 COMMENT 'leads re-ativados (estático)',
    created_by INT NULL COMMENT 'FK lógica -> admin users.id',
    created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    PRIMARY KEY (id),
    INDEX idx_dialer_campaign_recycles_campaign (campaign_id, created_at),
    CONSTRAINT fk_dialer_campaign_recycles_campaign
        FOREIGN KEY (campaign_id) REFERENCES dialer_campaigns(id)
        ON DELETE RESTRICT ON UPDATE CASCADE
);

ALTER TABLE dialer_campaign_dispositions
  ADD COLUMN is_recyclable TINYINT(1) NOT NULL DEFAULT 0 AFTER requires_callback;

ALTER TABLE dialer_campaign_leads
  ADD COLUMN current_recycle_id BIGINT UNSIGNED NULL DEFAULT NULL AFTER current_disposition_id;

ALTER TABLE dialer_campaign_call_attempts
  ADD COLUMN recycle_id BIGINT UNSIGNED NULL DEFAULT NULL AFTER disposition_id;

CREATE INDEX idx_dialer_campaign_call_attempts_recycle
  ON dialer_campaign_call_attempts (recycle_id);
```

- [ ] **Step 2: aplicar + verificar**

Run: `cd ez-call-dialer && touch src/index.js` (força o nodemon a reiniciar e rodar a migração) — ou `docker restart ez-call-dialer`.
Verify:
```bash
PASS=t4p7qAoynGBWuB4EGc9Bpphnl
docker exec ez-call-mysql mysql -uroot -p"$PASS" ezcall -e "SHOW TABLES LIKE 'dialer_campaign_recycles'; SHOW COLUMNS FROM dialer_campaign_dispositions LIKE 'is_recyclable'; SHOW COLUMNS FROM dialer_campaign_leads LIKE 'current_recycle_id'; SHOW COLUMNS FROM dialer_campaign_call_attempts LIKE 'recycle_id';"
```
Expected: a tabela e as 3 colunas existem.

- [ ] **Step 3: Commit** (marcador)

---

## Task 2: Dialer carimba `recycle_id` no `createAttempt`

**Files:**
- Modify: `ez-call-dialer/src/models/CampaignCallAttempt.js`, `src/models/CampaignLead.js`, `src/repositories/CallAttemptRepository.js`
- Create: `ez-call-dialer/test/CallAttemptRepository.recycleStamp.test.js`

- [ ] **Step 1: atributos nos models**

Em `src/models/CampaignCallAttempt.js`, junto dos atributos (ex.: após `disposition_id` se existir, ou junto dos demais BIGINT), adicionar:
```js
      recycle_id: { type: DataTypes.BIGINT.UNSIGNED, allowNull: true },
```
Em `src/models/CampaignLead.js`, junto de `current_disposition_id`:
```js
      current_recycle_id: { type: DataTypes.BIGINT.UNSIGNED, allowNull: true },
```

- [ ] **Step 2: teste que falha**

Criar `ez-call-dialer/test/CallAttemptRepository.recycleStamp.test.js`:
```js
const { test } = require("node:test");
const assert = require("node:assert/strict");
const CallAttemptRepository = require("../src/repositories/CallAttemptRepository");

function makeRepo(currentRecycleId) {
  let created = null;
  const noop = { update: async () => [1] };
  const sequelize = {
    transaction: async (cb) => cb({}),               // executa o callback com uma "tx" fake
    query: async () => [{ current_recycle_id: currentRecycleId }], // SELECT do lead
    literal: (s) => ({ __literal: s }),
  };
  const repo = new CallAttemptRepository({
    sequelize,
    models: {
      CampaignCallAttempt: { create: async (vals) => { created = vals; return { id: 999 }; } },
      CampaignDialQueue: noop, CampaignLead: noop, CampaignLeadPhone: noop,
    },
    log: { info() {}, warn() {}, debug() {}, error() {} },
  });
  return { repo, getCreated: () => created };
}

test("createAttempt carimba recycle_id a partir do current_recycle_id do lead", async () => {
  const { repo, getCreated } = makeRepo(7);
  await repo.createAttempt({ campaignId: 9, leadId: 50, phoneId: 68, dialQueueId: 53, number: "34999", actionId: "a1" });
  assert.equal(getCreated().recycle_id, 7);
});

test("createAttempt grava recycle_id NULL quando o lead não está reciclado", async () => {
  const { repo, getCreated } = makeRepo(null);
  await repo.createAttempt({ campaignId: 9, leadId: 51, phoneId: 69, dialQueueId: 54, number: "34988", actionId: "a2" });
  assert.equal(getCreated().recycle_id, null);
});
```

Run: `cd ez-call-dialer && node --test test/CallAttemptRepository.recycleStamp.test.js` → FAIL (createAttempt ainda não lê/carimba).

- [ ] **Step 3: implementar o carimbo**

Em `src/repositories/CallAttemptRepository.js`, no `createAttempt`, ANTES do `this.Attempt.create(...)`, ler o `current_recycle_id` do lead e incluir no create. Substituir o início do callback da transação:

```js
  async createAttempt({ campaignId, leadId, phoneId, dialQueueId, number, actionId, extension = null, agentId = null }) {
    return this.sequelize.transaction(async (transaction) => {
      // Carimbo de reciclagem: a ligação herda a rodada atual do lead (NULL = 1ª passada).
      const [leadRow] = await this.sequelize.query(
        "SELECT current_recycle_id FROM dialer_campaign_leads WHERE id = :leadId",
        { replacements: { leadId }, type: QueryTypes.SELECT, transaction }
      );
      const recycleId = leadRow ? leadRow.current_recycle_id : null;

      const attempt = await this.Attempt.create(
        {
          campaign_id: campaignId,
          lead_id: leadId,
          phone_id: phoneId,
          dial_queue_id: dialQueueId,
          agent_id: agentId,
          extension,
          phone: number,
          phone_normalized: number,
          asterisk_action_id: actionId,
          status: "ORIGINATED",
          started_at: new Date(),
          recycle_id: recycleId,
        },
        { transaction }
      );
```
(O `QueryTypes` já está importado no topo: `const { QueryTypes, Op } = require("sequelize")`. O resto do método — updates de DialQueue/Lead/Phone — fica igual.)

- [ ] **Step 4: passar + regressão**

Run: `cd ez-call-dialer && node --test test/CallAttemptRepository.recycleStamp.test.js && node --test`
Expected: PASS (2) + suíte verde.

- [ ] **Step 5: Commit** (marcador)

---

## Task 3: Backend — flag `is_recyclable` na disposition

**Files:** Modify `ez-call-api/App/Model/Dialer/DialerCampaignDisposition.php`, `App/Controller/DialerCampaignDispositionController.php`

- [ ] **Step 1: model**

Em `DialerCampaignDisposition.php`, adicionar `'is_recyclable'` ao `$fillable` (junto de `requires_callback`) e ao `$casts`:
```php
    'is_recyclable'     => 'boolean',
```

- [ ] **Step 2: controller `$flags`**

Em `DialerCampaignDispositionController.php`, adicionar `'is_recyclable'` ao array `$flags`:
```php
  private $flags = ['is_success', 'is_final', 'requires_callback', 'blocks_lead', 'blocks_phone', 'is_recyclable'];
```
(`create`/`bulk`/`update` usam `$flags` p/ montar os atributos, então a flag passa a ser aceita e persistida automaticamente. `index`/`show` devolvem o model com os $casts → o front recebe `is_recyclable`.)

- [ ] **Step 3: lint + smoke**

Run: `docker exec ez-call-api php -l App/Controller/DialerCampaignDispositionController.php && docker exec ez-call-api php -l App/Model/Dialer/DialerCampaignDisposition.php`
Expected: sem erros.

- [ ] **Step 4: Commit** (marcador)

---

## Task 4: Backend — `DialerRecycleController` (preview / recycle / index) + model + rotas

**Files:**
- Create: `ez-call-api/App/Model/Dialer/DialerCampaignRecycle.php`, `App/Controller/DialerRecycleController.php`
- Modify: `ez-call-api/App/Config/routes.php`

> **Definições de elegibilidade (válidas p/ os 3 métodos):** lead da campanha com `status = 'INVALID'` (terminal sem-sucesso, fora de em-voo), cuja **lista não está arquivada** (`dialer_campaign_lists.archived_at IS NULL`), e cujo **último attempt** tem desfecho **reciclável**:
> - automático: `attempt.status IN ('NO_ANSWER','BUSY','CONGESTION')` com `disposition_id IS NULL`; **ou**
> - agente: `attempt.disposition_id` aponta p/ disposition com `is_recyclable = 1`.
> O telefone re-ativado é o do último attempt, se `is_valid=1 AND is_blocked=0`.

- [ ] **Step 1: model `DialerCampaignRecycle`**

Criar `ez-call-api/App/Model/Dialer/DialerCampaignRecycle.php`:
```php
<?php

namespace App\Model\Dialer;

use Illuminate\Database\Eloquent\Model;

class DialerCampaignRecycle extends Model
{
  protected $table = 'dialer_campaign_recycles';
  public $timestamps = false; // só created_at (default do banco)

  protected $fillable = ['campaign_id', 'criteria', 'leads_count', 'created_by'];

  protected $casts = [
    'campaign_id' => 'integer',
    'criteria'    => 'array',
    'leads_count' => 'integer',
    'created_by'  => 'integer',
  ];
}
```

- [ ] **Step 2: controller — `preview`, `recycle`, `index`**

Criar `ez-call-api/App/Controller/DialerRecycleController.php`:
```php
<?php

namespace App\Controller;

use App\Model\Dialer\DialerCampaign;
use App\Model\Dialer\DialerCampaignRecycle;
use Illuminate\Database\Capsule\Manager as DB;

/**
 * Reciclagem de leads sem-sucesso (rediscagem). Re-ativa leads terminais de no-contato
 * (status=INVALID) com desfecho reciclável, em lista NÃO arquivada, p/ uma nova rodada.
 * Não duplica lead nem cria lista; "Reciclagem #N" é uma operação (dialer_campaign_recycles).
 * PHP 7.4.
 */
class DialerRecycleController extends Controller
{
  private $autoOutcomes = ['NO_ANSWER', 'BUSY', 'CONGESTION'];

  /** Subquery: id do último attempt por lead da campanha. */
  private function lastAttemptSql()
  {
    return "(SELECT MAX(a2.id) FROM dialer_campaign_call_attempts a2 WHERE a2.lead_id = l.id)";
  }

  /** GET /dialer/campaigns/{id}/recycle/preview — elegíveis agrupados por desfecho. */
  public function preview($request, $response, $args)
  {
    $id = $args['id'] ?? false;
    if (!DialerCampaign::find($id)) {
      return $response->withJson(['message' => 'Campanha não encontrada'], 404);
    }
    $rows = $this->eligibleQuery($id)
      ->select(DB::raw("
        COALESCE(d.name, a.status) AS outcome_label,
        CASE WHEN d.id IS NOT NULL THEN CONCAT('disp:', d.id) ELSE a.status END AS outcome_key,
        COUNT(DISTINCT l.id) AS leads
      "))
      ->groupBy('outcome_key', 'outcome_label')
      ->get();

    $total = 0;
    foreach ($rows as $r) { $total += (int) $r->leads; }
    return $response->withJson([
      'buckets' => $rows->map(function ($r) {
        return ['outcome' => $r->outcome_key, 'label' => $r->outcome_label, 'leads' => (int) $r->leads];
      })->all(),
      'total_eligible' => $total,
    ]);
  }

  /** POST /dialer/campaigns/{id}/recycle — re-ativa os leads dos buckets selecionados. */
  public function recycle($request, $response, $args)
  {
    $id = $args['id'] ?? false;
    if (!DialerCampaign::find($id)) {
      return $response->withJson(['message' => 'Campanha não encontrada'], 404);
    }
    $body     = $request->getParsedBody();
    $outcomes = $body['outcomes'] ?? [];
    if (!is_array($outcomes) || count($outcomes) === 0) {
      return $response->withJson(['message' => 'Selecione ao menos um desfecho para reciclar'], 422);
    }
    $createdBy = $this->authUserId($request); // helper do Controller base; null se não disponível

    $conn = DB::connection('default');
    $result = $conn->transaction(function () use ($conn, $id, $outcomes, $createdBy) {
      // lock na campanha: serializa operações de reciclagem concorrentes.
      $conn->table('dialer_campaigns')->where('id', $id)->lockForUpdate()->first();

      // 1) cria o registro da operação (rodada).
      $recycle = DialerCampaignRecycle::create([
        'campaign_id' => $id,
        'criteria'    => $outcomes,
        'leads_count' => 0,
        'created_by'  => $createdBy,
      ]);

      // 2) ids dos leads elegíveis nos buckets selecionados.
      $leadIds = $this->eligibleQuery($id)
        ->whereIn(DB::raw("CASE WHEN d.id IS NOT NULL THEN CONCAT('disp:', d.id) ELSE a.status END"), $outcomes)
        ->distinct()->pluck('l.id')->all();

      if (count($leadIds) === 0) {
        return ['recycle_id' => (int) $recycle->id, 'leads_count' => 0];
      }

      // 3) re-ativa lead + telefone(s) elegíveis + dial_queue. NOW(3) no banco.
      $conn->table('dialer_campaign_leads')->whereIn('id', $leadIds)->update([
        'status'             => 'READY',
        'current_recycle_id' => $recycle->id,
        'next_attempt_at'    => null,
        'updated_at'         => $conn->raw('NOW(3)'),
      ]);
      // telefones recicláveis (válidos, não bloqueados) → AVAILABLE
      $conn->table('dialer_campaign_lead_phones')
        ->whereIn('lead_id', $leadIds)->where('is_valid', 1)->where('is_blocked', 0)
        ->update(['status' => 'AVAILABLE', 'updated_at' => $conn->raw('NOW(3)')]);
      // dial_queue desses leads → PENDING, budget de rodada zerado, reserva limpa
      $conn->table('dialer_campaign_dial_queue')
        ->whereIn('lead_id', $leadIds)
        ->update([
          'status' => 'PENDING', 'attempts_count' => 0, 'available_at' => $conn->raw('NOW(3)'),
          'reserved_by' => null, 'reserved_at' => null, 'reservation_expires_at' => null,
          'updated_at' => $conn->raw('NOW(3)'),
        ]);

      $recycle->update(['leads_count' => count($leadIds)]);
      return ['recycle_id' => (int) $recycle->id, 'leads_count' => count($leadIds)];
    });

    $this->deleteCache(['DialerCampaign:index:*', 'DialerCampaign:show:' . $id]);
    return $response->withJson(array_merge(['success' => true], $result));
  }

  /** GET /dialer/campaigns/{id}/recycles — histórico + métricas por rodada. */
  public function index($request, $response, $args)
  {
    $id = $args['id'] ?? false;
    if (!DialerCampaign::find($id)) {
      return $response->withJson(['message' => 'Campanha não encontrada'], 404);
    }
    $recycles = DialerCampaignRecycle::where('campaign_id', $id)
      ->orderBy('id', 'desc')->get();

    $data = $recycles->map(function ($r) {
      // métricas derivadas dos attempts carimbados (vivas).
      $m = DB::connection('default')->table('dialer_campaign_call_attempts')
        ->where('recycle_id', $r->id)
        ->selectRaw("
          COUNT(*) AS attempts,
          COUNT(DISTINCT phone_id) AS phones,
          COUNT(DISTINCT CASE WHEN answered_at IS NOT NULL THEN lead_id END) AS contacted,
          SUM(status='NO_ANSWER') AS no_answer,
          SUM(status='BUSY') AS busy,
          SUM(status='ANSWERED' OR status='FINISHED') AS answered,
          SUM(status='FAILED' OR status='CONGESTION') AS failed
        ")->first();
      $reactivated = (int) $r->leads_count;
      $contacted   = (int) ($m->contacted ?? 0);
      return [
        'id'             => (int) $r->id,
        'criteria'       => $r->criteria,
        'leads'          => $reactivated,
        'created_at'     => (string) $r->created_at,
        'phones'         => (int) ($m->phones ?? 0),
        'attempts'       => (int) ($m->attempts ?? 0),
        'by_status'      => [
          'answered'  => (int) ($m->answered ?? 0),
          'no_answer' => (int) ($m->no_answer ?? 0),
          'busy'      => (int) ($m->busy ?? 0),
          'failed'    => (int) ($m->failed ?? 0),
        ],
        'contacted'      => $contacted,
        'contact_rate'   => $reactivated > 0 ? round($contacted / $reactivated, 4) : 0,
      ];
    });
    return $response->withJson($data->all());
  }

  /** Query base de elegibilidade (join leads + último attempt + disposition + lista). */
  private function eligibleQuery($campaignId)
  {
    $last = $this->lastAttemptSql();
    $autoCsv = "'" . implode("','", $this->autoOutcomes) . "'";
    return DB::connection('default')->table('dialer_campaign_leads as l')
      ->join('dialer_campaign_lists as li', 'li.id', '=', 'l.list_id')
      ->join('dialer_campaign_call_attempts as a', 'a.id', '=', DB::raw($last))
      ->leftJoin('dialer_campaign_dispositions as d', function ($j) {
        $j->on('d.id', '=', 'a.disposition_id')->where('d.is_recyclable', '=', 1);
      })
      ->where('l.campaign_id', $campaignId)
      ->where('l.status', 'INVALID')
      ->whereNull('li.archived_at')
      ->where(function ($q) use ($autoCsv) {
        // desfecho reciclável: automático (sem disposition) OU disposition reciclável
        $q->whereRaw("(a.disposition_id IS NULL AND a.status IN ($autoCsv))")
          ->orWhereNotNull('d.id');
      });
  }
}
```
> **Nota p/ o implementador:** `authUserId($request)` — usar o helper existente do `Controller` base p/ obter o id do admin autenticado; se não houver um, gravar `null` (a coluna é nullable). Validar a `eligibleQuery` contra o schema real (nomes de coluna conferidos: `l.status`, `li.archived_at`, `a.status`, `a.disposition_id`, `d.is_recyclable`).

- [ ] **Step 3: rotas**

Em `App/Config/routes.php`, dentro do grupo `/campaigns` (perto das rotas `/{id}/...`, ANTES do wildcard `/{id}` se houver conflito — aqui não há), adicionar:
```php
    $campaignGroup->get('/{id}/recycle/preview', [\App\Controller\DialerRecycleController::class, 'preview']);
    $campaignGroup->post('/{id}/recycle', [\App\Controller\DialerRecycleController::class, 'recycle']);
    $campaignGroup->get('/{id}/recycles', [\App\Controller\DialerRecycleController::class, 'index']);
```
(E garantir o `use App\Controller\DialerRecycleController;` no topo, ou usar o FQN como acima.)

- [ ] **Step 4: lint + smoke**

Run: `docker exec ez-call-api php -l App/Controller/DialerRecycleController.php && docker exec ez-call-api php -l App/Model/Dialer/DialerCampaignRecycle.php && docker exec ez-call-api php -l App/Config/routes.php`
Smoke (token admin):
```bash
TOKEN=$(curl -s -X POST "http://localhost:88/ezcall/api/auth/login/" -H "Content-Type: application/json" -d '{"username":"admin","password":"123123","remember":false}' | node -e 'let s="";process.stdin.on("data",c=>s+=c);process.stdin.on("end",()=>console.log(JSON.parse(s).token))')
curl -s -w "\nHTTP %{http_code}\n" "http://localhost:88/ezcall/api/dialer/campaigns/9/recycle/preview" -H "Authorization: Bearer $TOKEN"
curl -s -w "\nHTTP %{http_code}\n" "http://localhost:88/ezcall/api/dialer/campaigns/9/recycles" -H "Authorization: Bearer $TOKEN"
```
Expected: 200 com `{buckets:[...], total_eligible:N}` e `[]` (ou rodadas). Campanha inexistente → 404.

- [ ] **Step 5: Commit** (marcador)

---

## Task 5: Frontend — botão "Reciclar" + aba "Reciclagens" + flag na disposition

**Files:** ver File Structure (types, api, hook, recycle-dialog, tab-recycles, DiscadorCampanhaDetalhe, disposition-form)

- [ ] **Step 1: tipos** (`src/types/dialer.ts`)
```ts
export interface RecycleBucket { outcome: string; label: string; leads: number; }
export interface RecyclePreview { buckets: RecycleBucket[]; total_eligible: number; }
export interface RecycleRow {
  id: number; criteria: string[] | null; leads: number; created_at: string;
  phones: number; attempts: number;
  by_status: { answered: number; no_answer: number; busy: number; failed: number };
  contacted: number; contact_rate: number;
}
```
E adicionar `is_recyclable?: boolean;` à interface `Disposition` (ou equivalente) existente.

- [ ] **Step 2: api client** (`src/lib/api/dialer.ts`) — seguindo o padrão `withPresentation`:
```ts
  async recyclePreview(id: string | number) {
    return withPresentation<RecyclePreview>(
      () => this.get<RecyclePreview>(`/dialer/campaigns/${id}/recycle/preview`),
      `/dialer/campaigns/${id}/recycle/preview`, "get",
    );
  }
  async recycle(id: string | number, outcomes: string[]) {
    return withPresentation<{ recycle_id: number; leads_count: number }>(
      () => this.post(`/dialer/campaigns/${id}/recycle`, { outcomes }),
      `/dialer/campaigns/${id}/recycle`, "post", { outcomes },
    );
  }
  async listRecycles(id: string | number) {
    return withPresentation<RecycleRow[]>(
      () => this.get<RecycleRow[]>(`/dialer/campaigns/${id}/recycles`),
      `/dialer/campaigns/${id}/recycles`, "get",
    );
  }
```
(importar os tipos de `@/types/dialer`.)

- [ ] **Step 3: hook** (`src/hooks/use-dialer-recycles.ts`) — SWR para preview/histórico + ação:
```ts
"use client";
import useSWR from "swr";
import { swrFetcher } from "@/lib/swr";
import { dialerApi } from "@/lib/api/dialer";
import { invalidateAllForPrefix, refetchKey } from "./use-generic-cache";
import type { RecyclePreview, RecycleRow } from "@/types/dialer";

export function useDialerRecycles(campaignId: string | number | null) {
  const previewKey = campaignId ? `/dialer/campaigns/${campaignId}/recycle/preview` : null;
  const listKey = campaignId ? `/dialer/campaigns/${campaignId}/recycles` : null;
  const preview = useSWR<RecyclePreview>(previewKey, swrFetcher);
  const list = useSWR<RecycleRow[]>(listKey, swrFetcher);

  const recycleAction = async (outcomes: string[]) => {
    const r = await dialerApi.recycle(campaignId as number, outcomes);
    if (r.error) throw new Error(r.error);
    await refetchKey(previewKey);
    await refetchKey(listKey);
    await refetchKey(`/dialer/campaigns/${campaignId}`);
    await invalidateAllForPrefix("dialer-campaigns");
    return r.data;
  };
  return { preview, list, recycleAction };
}
```

- [ ] **Step 4: modal de reciclar** (`src/modules/dialer/campaign-detail/recycle-dialog.tsx`)

Dialog catalogado com: lista de buckets (checkbox + label + contagem) do `preview`, botão "Reciclar selecionados" (desabilitado se nada marcado), toast com `leads_count`, e `EmptyState` quando `total_eligible===0`. Usa `useDialerRecycles`. Componentes do barrel (`@/components`: `Dialog`, `Button`, `Checkbox`, `EmptyState`, `Loading`). Ao confirmar: `recycleAction(selectedOutcomes)` → toast `"N lead(s) reciclados (rodada #X)."` → fecha. Estrutura mínima:
```tsx
"use client";
import { useState } from "react";
import { Dialog, Button, Checkbox, EmptyState, Loading } from "@/components";
import { useDialerRecycles } from "@/hooks/use-dialer-recycles";
import { toast } from "@/lib/toast";
import { Recycle } from "lucide-react";

export function RecycleDialog({ open, campaignId, onOpenChange }: {
  open: boolean; campaignId: string | number; onOpenChange: (o: boolean) => void;
}) {
  const { preview, recycleAction } = useDialerRecycles(open ? campaignId : null);
  const [sel, setSel] = useState<string[]>([]);
  const buckets = preview.data?.buckets ?? [];
  const toggle = (o: string) => setSel((s) => (s.includes(o) ? s.filter((x) => x !== o) : [...s, o]));
  const submit = async () => {
    try {
      const r = await recycleAction(sel);
      toast(`${r?.leads_count ?? 0} lead(s) reciclados (rodada #${r?.recycle_id}).`, "success");
      setSel([]); onOpenChange(false);
    } catch (e) { toast(e instanceof Error ? e.message : "Erro ao reciclar.", "error"); }
  };
  return (
    <Dialog open={open} onOpenChange={onOpenChange} title="Reciclar leads sem-sucesso"
      description="Re-ativa leads de no-contato (não toca chamadas vivas, listas arquivadas ou bloqueados).">
      {preview.isLoading ? <Loading /> : buckets.length === 0 ? (
        <EmptyState icon={Recycle} title="Nada para reciclar" description="Não há leads elegíveis no momento." />
      ) : (
        <div className="flex flex-col gap-2">
          {buckets.map((b) => (
            <label key={b.outcome} className="flex items-center justify-between gap-3 rounded border px-3 py-2">
              <span className="flex items-center gap-2">
                <Checkbox checked={sel.includes(b.outcome)} onCheckedChange={() => toggle(b.outcome)} />
                {b.label}
              </span>
              <strong>{b.leads}</strong>
            </label>
          ))}
          <Button variant="primary" disabled={sel.length === 0} onClick={submit}>Reciclar selecionados</Button>
        </div>
      )}
    </Dialog>
  );
}
```
(Ajustar props de `Dialog`/`Checkbox` ao catálogo real — conferir via MCP `get_component` se necessário.)

- [ ] **Step 5: aba/histórico** (`src/modules/dialer/campaign-detail/tab-recycles.tsx`)

`DataTable` catalogado listando `useDialerRecycles().list.data` (RecycleRow[]): colunas Rodada (#id), Critério (criteria.join), Leads, Telefones, Tentativas, Contatados, Taxa de contato (`(contact_rate*100).toFixed(1)+'%'`), Data. `EmptyState` quando vazio, `SkeletonBar` no loading. Segue o padrão de `lead-table.tsx`.

- [ ] **Step 6: ligar no detalhe** (`src/views/DiscadorCampanhaDetalhe.tsx`)

- Importar `RecycleDialog` + `TabRecycles`; estado `recycleOpen`.
- No `renderHeaderActions`, adicionar `<Button variant="secondary" onClick={() => setRecycleOpen(true)}>Reciclar</Button>` (ao lado de renderStatusButton).
- Adicionar `"recycles"` ao `VALID_TABS` + um `<Tabs.Trigger>`/`<Tabs.Content value="recycles">` com `<TabRecycles campaignId={campaignId} />`.
- Renderizar `<RecycleDialog open={recycleOpen} campaignId={campaignId} onOpenChange={setRecycleOpen} />`.

- [ ] **Step 7: flag na disposition** (`disposition-form.tsx`)

Adicionar um `<Switch name="is_recyclable" label="Reciclável" infoText="Leads tabulados assim podem ser reciclados (rediscados) numa nova rodada." />` (componente catalogado de `@/components/Form`), junto das outras flags (is_success/is_final/...). Incluir `is_recyclable` no schema/defaults do form.

- [ ] **Step 8: tsc**

Run: `cd ez-call-frontend && npx tsc --noEmit`
Expected: sem erro.

- [ ] **Step 9: Commit** (front é git — só se autorizado)

---

## Task 6: Gates finais + E2E

- [ ] **Step 1:** `cd ez-call-dialer && node --test` + `node --check` nos arquivos tocados; `docker exec ez-call-api php -l` nos 3 PHP novos/alterados; `cd ez-call-frontend && npx tsc --noEmit`.
- [ ] **Step 2:** smokes da Task 4 (preview 200 + buckets; recycles 200; 404 em campanha inexistente).
- [ ] **Step 3: E2E (`localhost:88`):**
  1. Marcar uma disposition como **Reciclável** (aba Tabulações).
  2. Deixar leads `INVALID` por no-contato (NO_ANSWER) em **lista não-arquivada** → abrir "Reciclar" → o preview mostra o bucket "Não atende" com a contagem → selecionar → confirmar → toast "N reciclados (rodada #X)".
  3. Os leads voltam a discar; os attempts novos saem com `recycle_id` setado (conferir no banco).
  4. A aba **Reciclagens** mostra a rodada com leads/telefones/tentativas/contatados/taxa.
  5. **Negativos:** lead em lista **arquivada** NÃO aparece no preview; lead `BLOCKED`/`COMPLETED` NÃO aparece; desfecho não-reciclável (ex.: número inválido) NÃO aparece.

---

## Self-Review

**Spec coverage:**
- Migração (tabela + 3 colunas) → Task 1 ✓
- `recycle_id` carimbado (lead→attempt) → Task 2 ✓
- `is_recyclable` (política) → Task 3 + Task 5 Step 7 ✓
- Preview por desfecho + recycle (re-ativa, lock, atômico) + index (métricas) → Task 4 ✓
- Elegibilidade (terminal/INVALID, lista não-arquivada, recyclable, não-bloqueado/inválido) → `eligibleQuery` (Task 4) ✓
- Métricas por rodada (leads/telefones/breakdown/contatados/taxa) → Task 4 `index` ✓
- "Contatado = atendeu" → `answered_at IS NOT NULL` ✓
- Concorrência (lock campanha + terminal-only) → Task 4 `recycle` (`lockForUpdate`) + elegibilidade `status='INVALID'` ✓
- UI (modal + histórico + flag) → Task 5 ✓
- Sem cap, sem lista nova, sem duplicar → modelo (re-ativa o lead in-place) ✓

**Placeholder scan:** sem TBD; código concreto. Notas explícitas onde o implementador valida contra o catálogo/schema (Dialog/Checkbox props; `authUserId`).

**Type/consistency:** `recycle_id`/`current_recycle_id` (migração ↔ models ↔ createAttempt ↔ eligibleQuery). `criteria` JSON (cast array) ↔ `outcomes[]` no body ↔ `recycle(outcomes)` no front. `outcome` key (`disp:<id>` | status) consistente entre preview (gera) e recycle (`whereIn` no mesmo CASE). Métricas: `contacted`/`contact_rate` ↔ `RecycleRow`. Rotas casam os métodos do controller.

**Ordem TDD:** Task 2 tem teste→falha→impl→passa. Task 1/3/4/5 validadas por migração/lint/smoke/tsc/E2E (sem runner unit no PHP/front).
