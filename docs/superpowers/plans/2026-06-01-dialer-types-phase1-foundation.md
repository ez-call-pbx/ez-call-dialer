# Fase 1 (Fundação) — Schema + Endpoint de URAs — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Estabelecer a fundação de dados e o endpoint de URAs que destravam o frontend (abas/URA dropdown) e o runtime (strategies) — sem alterar comportamento do discador.

**Architecture:** (1) Migration umzug no `ez-call-dialer` remapeia o enum `dialer_type` para `PREDICTIVE|AUTOMATIC|URA` e adiciona a coluna `type_config` (JSON) em `dialer_campaign_settings`. (2) Endpoint PHP `GET /dialer/ivrs/list` lê `ivr_details` do `asterisk_db` e devolve `{value,label}`, espelhando `QueueController::list`. Nenhuma lógica de pipeline muda nesta fase.

**Tech Stack:** MySQL/MariaDB (schema `ezcall`), umzug v3 (SQL cru), PHP Slim 4 + Eloquent (conexão `asterisk_db`).

**Spec/Visão:** [docs/superpowers/specs/2026-06-01-dialer-types-vision.md](../specs/2026-06-01-dialer-types-vision.md) (§4 modelo de dados, §6 backend).

> **Status (2026-06-01):** arquivos das Tasks 1-3 **criados e revisados** (spec ✅ + qualidade ✅, `php -l` limpo). **Pendente: verificação ao vivo do usuário** — aplicar a migration (boot do dialer) + `curl` no endpoint. Ver "Verificação ao vivo" abaixo.

> **Sem git neste workspace** — os passos de "commit" do fluxo padrão viram **checkpoints** (sem git). Não rode `git`.

---

## File Structure

| Arquivo | Responsabilidade | Ação |
|---|---|---|
| `ez-call-dialer/migrations/0005-dialer-types-and-type-config.sql` | Remap enum + coluna `type_config` (idempotente) | Create |
| `ez-call-api/App/Model/Asterisk/IvrDetail.php` | Model Eloquent de `ivr_details` (conexão `asterisk_db`) | Create |
| `ez-call-api/App/Controller/IvrController.php` | `list()` → `{value,label}` das URAs | Create |
| `ez-call-api/App/Config/routes.php` | Registrar `GET /dialer/ivrs/list` | Modify |

---

## Task 1: Migration — enum `dialer_type` + coluna `type_config`

**Files:**
- Create: `ez-call-dialer/migrations/0005-dialer-types-and-type-config.sql`

- [ ] **Step 1: Criar a migration (idempotente, estilo 0003)**

Criar `ez-call-dialer/migrations/0005-dialer-types-and-type-config.sql` com o conteúdo exato:

```sql
-- =============================================================================
-- EzCall v2 - Discador - Migration 0005: tipos de discador + type_config
-- =============================================================================
-- Remapeia dialer_type para PREDICTIVE|AUTOMATIC|URA e adiciona type_config (JSON)
-- em dialer_campaign_settings (config type-specific aditiva — ver visão §4).
-- Idempotente via INFORMATION_SCHEMA + PREPARE. Cada statement termina em ';'
-- (o runner umzug divide por ';'). Schema fixo 'ezcall'. MariaDB: JSON = LONGTEXT.
-- =============================================================================

SET @col_exists := (
  SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS
  WHERE TABLE_SCHEMA = 'ezcall' AND TABLE_NAME = 'dialer_campaign_settings'
    AND COLUMN_NAME = 'type_config'
);

SET @sql := IF(@col_exists = 0,
  'ALTER TABLE dialer_campaign_settings ADD COLUMN type_config JSON NULL AFTER dialer_type',
  'SELECT 1'
);

PREPARE stmt FROM @sql;

EXECUTE stmt;

DEALLOCATE PREPARE stmt;

UPDATE dialer_campaign_settings
  SET dialer_type = 'PREDICTIVE'
  WHERE dialer_type NOT IN ('PREDICTIVE', 'AUTOMATIC', 'URA');

ALTER TABLE dialer_campaign_settings
  MODIFY COLUMN dialer_type VARCHAR(30) NOT NULL DEFAULT 'PREDICTIVE'
  COMMENT 'PREDICTIVE, AUTOMATIC, URA';
```

- [ ] **Step 2: Aplicar a migration (boot do dialer roda umzug)**

Run:
```bash
cd /Users/carlos/root/ezcall/versions/producao/v2
./docker-compose-dev.sh up -d ez-call-mysql
cd ez-call-dialer && npm run dev:local
```
Expected (log de boot): linha indicando a migration `0005-dialer-types-and-type-config` aplicada (umzug registra em `dialer_migrations`). Sem erro de SQL.

> Alternativa sem subir o serviço: aplicar o arquivo direto no container e registrar manualmente não é recomendado (fura o controle do umzug). Prefira o boot.

- [ ] **Step 3: Verificar o schema resultante**

Run (cliente mysql DENTRO do container — auth plugin):
```bash
docker exec -i ez-call-mysql mysql -uroot -p"$MYSQL_ROOT_PASSWORD" ezcall -e \
  "SELECT COLUMN_NAME, COLUMN_TYPE, COLUMN_DEFAULT, COLUMN_COMMENT
   FROM INFORMATION_SCHEMA.COLUMNS
   WHERE TABLE_SCHEMA='ezcall' AND TABLE_NAME='dialer_campaign_settings'
     AND COLUMN_NAME IN ('dialer_type','type_config');"
```
Expected:
- `dialer_type` → `COLUMN_COMMENT = PREDICTIVE, AUTOMATIC, URA`, default `PREDICTIVE`.
- `type_config` → tipo `json` (ou `longtext` no MariaDB), nullable.

- [ ] **Step 4: Verificar idempotência (re-rodar não quebra)**

Run: reinicie o dialer (`Ctrl+C` e `npm run dev:local` de novo).
Expected: umzug NÃO reaplica 0005 (já em `dialer_migrations`); boot sem erro. (E mesmo se o SQL rodasse de novo, `ADD COLUMN` é gateado por INFORMATION_SCHEMA e `MODIFY`/`UPDATE` são idempotentes.)

- [ ] **Step 5: Checkpoint (sem git)**

Arquivo criado: `ez-call-dialer/migrations/0005-dialer-types-and-type-config.sql`. Confirme que `dialer_migrations` lista a 0005.

---

## Task 2: Model `IvrDetail` (PHP, asterisk_db)

**Files:**
- Create: `ez-call-api/App/Model/Asterisk/IvrDetail.php`

- [ ] **Step 1: Criar o model espelhando QueueConfig**

Criar `ez-call-api/App/Model/Asterisk/IvrDetail.php` com o conteúdo exato:

```php
<?php

namespace App\Model\Asterisk;

use App\Model\AsteriskModel;

/**
 * ivr_details — URAs/IVRs configuradas no Asterisk/FreePBX (conexão asterisk_db).
 * No FreePBX, o IVR de id N é alcançado no dialplan em `ivr-N`, exten `s`.
 * Lemos apenas id + name para alimentar o dropdown de URA da campanha.
 */
class IvrDetail extends AsteriskModel
{
    protected $table = 'ivr_details';
    protected $primaryKey = 'id';
    public $timestamps = false;
}
```

> `AsteriskModel` já define `protected $connection = 'asterisk_db'` e `$timestamps = false` — herdado.

- [ ] **Step 2: Verificar que a tabela tem as colunas esperadas (id, name)**

Run (no servidor Asterisk / asterisk_db):
```bash
# ajuste host/usuário conforme o asterisk_db do ambiente
mysql -h "$ASTERISK_SERVER_DB_HOST" -u "$ASTERISK_DB_USER" -p"$ASTERISK_DB_PASS" asterisk -e \
  "SHOW COLUMNS FROM ivr_details;"
```
Expected: colunas incluem `id` e `name` (FreePBX padrão). Se o nome da coluna de rótulo for diferente (ex.: `description`), anote — o Task 3 usa `name`; ajuste lá se necessário.

- [ ] **Step 3: Checkpoint (sem git)**

Arquivo criado: `ez-call-api/App/Model/Asterisk/IvrDetail.php`.

---

## Task 3: Endpoint `GET /dialer/ivrs/list`

**Files:**
- Create: `ez-call-api/App/Controller/IvrController.php`
- Modify: `ez-call-api/App/Config/routes.php`

- [ ] **Step 1: Criar o controller espelhando QueueController::list**

Criar `ez-call-api/App/Controller/IvrController.php` com o conteúdo exato:

```php
<?php

namespace App\Controller;

use App\Model\Asterisk\IvrDetail;

/**
 * Lista as URAs (ivr_details do asterisk_db) no formato {value,label} para
 * o dropdown de URA da campanha do discador. Espelha QueueController::list.
 */
class IvrController extends AsteriskController
{
    public function list($request, $response, $args)
    {
        $data = $this->getCache('Ivr:list');
        if ($data) {
            return $response->withJson($data);
        }

        $data = collect(IvrDetail::get(['id', 'name']))->map(function ($item) {
            return (object) [
                'value' => (string) $item['id'],
                'label' => $item['name'],
            ];
        });
        $this->setCache('Ivr:list', $data, 3600);

        return $response->withJson($data);
    }
}
```

> Espelha exatamente o `list` de `QueueController` (mesma base `AsteriskController`, mesmos helpers `getCache`/`setCache`/`withJson`, mesmo shape `{value:(string), label}` — convenção dos `/list/`).

- [ ] **Step 2: Registrar a rota dentro do grupo `/dialer`**

Em `ez-call-api/App/Config/routes.php`:

(a) Adicionar o `use` junto aos outros controllers do dialer (após a linha `use App\Controller\DialerTabulationController;`):
```php
use App\Controller\IvrController;
```

(b) Dentro do `$app->group('/dialer', function ($group) { ... })` (a partir da linha ~112), adicionar a rota como irmã de `/overview` (antes do sub-grupo `/campaigns`):
```php
  $group->get('/ivrs/list', [IvrController::class, 'list']);
```
A rota herda o middleware de permissão do grupo `/dialer` (mesma proteção das demais rotas de cadastro do discador).

- [ ] **Step 3: Verificar que os arquivos PHP carregam (sem erro de sintaxe)**

Run:
```bash
php -l ez-call-api/App/Controller/IvrController.php
php -l ez-call-api/App/Model/Asterisk/IvrDetail.php
php -l ez-call-api/App/Config/routes.php
```
Expected: `No syntax errors detected` nos três.

- [ ] **Step 4: Testar o endpoint ao vivo**

Run (com a API rodando e autenticado — use um token admin válido do ambiente):
```bash
curl -s -H "Authorization: Bearer <TOKEN_ADMIN>" \
  http://localhost:88/ezcall/api/dialer/ivrs/list | jq
```
Expected: array de `{ "value": "<id>", "label": "<nome da URA>" }` — uma entrada por linha de `ivr_details`. Ex.: `[ { "value": "1", "label": "URA-teste" } ]`.

> Se vier 401: token/rota errados (ver memória sobre roteamento de token admin). Se vier 500 com erro de coluna: a coluna de rótulo não é `name` — ajustar o `get(['id','name'])` e o `label` conforme o `SHOW COLUMNS` do Task 2 Step 2.

- [ ] **Step 5: Invalidar cache se necessário + Checkpoint (sem git)**

Se reexecutar após mudar dados de URA, limpar a chave: `Ivr:list` (TTL 1h). Arquivos: `IvrController.php`, `IvrDetail.php`, `routes.php`.

---

## Self-Review (preenchido pelo autor do plano)

**Spec coverage (vs visão §4/§6):**
- Enum `dialer_type` → PREDICTIVE|AUTOMATIC|URA + remap de valores antigos → Task 1. ✅
- Coluna `type_config` JSON aditiva → Task 1 (não toca colunas existentes). ✅
- Endpoint de URAs lendo `ivr_details` do `asterisk_db`, shape `{value,label}` → Tasks 2+3. ✅
- Nenhuma mudança de pipeline/comportamento nesta fase → confirmado (só schema + endpoint read-only). ✅
- Fora desta fase (frontend, strategies, gate) → não há tarefas, como esperado. ✅

**Placeholder scan:** sem TBD/TODO; todo passo de código tem o conteúdo completo; comandos com saída esperada. A única dependência ambiental é o nome da coluna de rótulo em `ivr_details` (mitigado: Task 2 Step 2 verifica e Task 3 Step 4 instrui o ajuste). ✅

**Type/identifier consistency:** `type_config` (mesmo nome migration↔visão), `IvrDetail`/`ivr_details` consistente entre model e query, `IvrController::list` referenciado igual no controller e na rota, shape `{value,label}` idêntico ao padrão `/list/`. ✅
