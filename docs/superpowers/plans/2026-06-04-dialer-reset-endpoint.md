# Endpoint de reset total do discador — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Um endpoint admin `POST /dialer/reset` que apaga TODOS os dados do discador (MySQL + Redis de dados + arquivos de mailing), preservando schema e `dialer_migrations`, recusando se houver campanha ACTIVE.

**Architecture:** Um novo controller `DialerResetController` (PHP Slim 4 + Eloquent Capsule) com um método `reset()`. Truncamento contorna FKs circulares via `SET FOREIGN_KEY_CHECKS=0` + `TRUNCATE` por tabela (descoberta dinâmica). Redis limpo via Predis client direto (sem prefixo `app:`, como o `DialerDashboardController`). Arquivos via `unlink`. Rota num grupo `/dialer` próprio com `PermissionMiddleware('admin')`.

**Tech Stack:** PHP 7.4 (container; sem sintaxe 8.x), Slim 4, Eloquent Capsule (`Illuminate\Database\Capsule\Manager`), Predis ^2.2, MySQL 8.

**Spec:** [`../specs/2026-06-04-dialer-reset-endpoint-design.md`](../specs/2026-06-04-dialer-reset-endpoint-design.md)

---

## Notas de execução (LEIA antes de começar)

- **`ez-call-api` NÃO é repositório git** → **não há `git commit`**. Onde o template falaria em "commit", apenas conclua a task.
- **`ez-call-api` roda PHP 7.4 com `php -S`** (built-in server). Ao **criar um arquivo novo** (controller) ou editar rotas, o OPcache não revalida com confiança → **reinicie o container** (`docker restart ez-call-api`) antes do smoke. (Ver `ez-call-api/CLAUDE.md`.)
- **Não há suíte de testes automatizada** na api. A verificação de cada task é **smoke contra o container vivo** (asserções via `mysql`/`redis-cli`/filesystem). Os "testes" abaixo são comandos de smoke com saída esperada.
- **PHP 7.4:** proibido `?->`, `match`, enum, `readonly`, named args, constructor promotion, union types.
- Base URL da api: `http://localhost:88/ezcall/api`. Credenciais admin: `admin` / `123123`. Senha MySQL/Redis: `t4p7qAoynGBWuB4EGc9Bpphnl`.
- **Atenção, irreversível:** o smoke vai zerar os dados do discador no ambiente. É homologação, então OK — mas saiba que não há undo.
- **🔴 PERIGO — dialer ao vivo:** o `ez-call-dialer` pode estar rodando com `DIALER_DRY_RUN=false` (faz **chamadas REAIS** no Asterisk, tickando a cada 5s). **NUNCA** coloque uma campanha que tenha leads discáveis (status READY / itens PENDING em `dialer_campaign_dial_queue`) em `status='ACTIVE'` durante o smoke — em segundos o dialer origina uma ligação de verdade. Para testar o guard 409 use uma campanha **sem `dialer_campaign_settings`** (o `findActive` do dialer faz INNER JOIN com settings → campanha sem settings é invisível ao dialer, mas o guard 409 — que só conta `status='ACTIVE'` em `dialer_campaigns` — ainda a vê). Ver Task 1 Step 5. (Incidente real em 2026-06-04: um smoke ativou uma campanha real e o dialer discou.)

### Helper de smoke: obter token admin

Usado em todas as tasks. O login devolve `{ token }`.

```bash
TOKEN=$(curl -s -X POST http://localhost:88/ezcall/api/auth/login/ \
  -H "Content-Type: application/json" \
  -d '{"username":"admin","password":"123123","remember":false}' \
  | sed -n 's/.*"token":"\([^"]*\)".*/\1/p')
echo "TOKEN=${TOKEN:0:24}..."   # deve imprimir um prefixo não-vazio
```

---

## File Structure

| Arquivo | Responsabilidade |
|---|---|
| `ez-call-api/App/Controller/DialerResetController.php` (criar) | Método `reset()` + 3 helpers privados (`truncateDialerTables`, `clearDialerRedis`, `clearDialerFiles`). |
| `ez-call-api/App/Config/routes.php` (modificar) | `use` do controller + grupo `/dialer` com `POST /reset` sob `PermissionMiddleware('admin')`. |

---

## Task 1: Controller + rota + reset do MySQL (end-to-end mínimo)

Cria o controller com a guarda de ACTIVE e o truncamento dinâmico, e registra a rota. Ao fim desta task o endpoint já zera o MySQL de verdade.

**Files:**
- Create: `ez-call-api/App/Controller/DialerResetController.php`
- Modify: `ez-call-api/App/Config/routes.php`

- [ ] **Step 1: Criar o controller com guarda de ACTIVE + truncate (sem Redis/arquivos ainda)**

Crie `ez-call-api/App/Controller/DialerResetController.php` com EXATAMENTE este conteúdo:

```php
<?php

namespace App\Controller;

use App\Model\Dialer\DialerCampaign;
use Illuminate\Database\Capsule\Manager as DB;

/**
 * DialerResetController — reset TOTAL e IRREVERSÍVEL dos dados do discador (admin).
 *
 * POST /dialer/reset (PermissionMiddleware('admin')). Apaga TODOS os dados do discador:
 *   - MySQL: TRUNCATE de todas as tabelas dialer_* exceto dialer_migrations (FK checks off);
 *   - Redis: chaves de DADOS do dialer (dialer:debug:snapshot, dialstate:ringing:*) — NÃO toca bull:dialer:*;
 *   - Disco: arquivos de mailing em shared/files/dialer/.
 * Recusa com 409 se houver campanha ACTIVE. Preserva schema e dialer_migrations.
 * Ferramenta de manutenção/homologação — sem confirmação e sem bloqueio de ambiente (decisão de produto).
 * PHP 7.4 (sem sintaxe 8.x).
 */
class DialerResetController extends Controller
{
  public function reset($request, $response, $args)
  {
    // 1) Guarda: recusa se houver campanha ACTIVE (evita órfãos de chamada viva).
    $active = DialerCampaign::where('status', 'ACTIVE')->get(['id', 'name']);
    if ($active->count() > 0) {
      return $response->withJson([
        'message'          => 'Existem campanhas ativas. Pause-as antes de zerar o discador.',
        'active_campaigns' => $active->map(function ($c) {
          return ['id' => (int) $c->id, 'name' => $c->name];
        })->values(),
      ], 409);
    }

    // 2) MySQL: TRUNCATE de todas as tabelas dialer_* (exceto dialer_migrations).
    $truncated = $this->truncateDialerTables();

    return $response->withJson([
      'success'          => true,
      'truncated_tables' => $truncated,
    ]);
  }

  /**
   * TRUNCATE de todas as tabelas dialer_* exceto dialer_migrations.
   * Descoberta dinâmica (cobre tabelas futuras). FK checks off p/ contornar FKs circulares.
   * Retorna a lista de nomes truncados.
   */
  private function truncateDialerTables()
  {
    $conn = DB::connection('default');

    // LIKE 'dialer%' + filtro em PHP (strpos com '_' literal) — evita o pitfall do '_' wildcard do LIKE.
    $rows = $conn->select(
      "SELECT table_name AS t FROM information_schema.tables
       WHERE table_schema = DATABASE() AND table_name LIKE 'dialer%'
       ORDER BY table_name"
    );
    $tables = [];
    foreach ($rows as $r) {
      $name = $r->t;
      if (strpos($name, 'dialer_') === 0 && $name !== 'dialer_migrations') {
        $tables[] = $name;
      }
    }

    $conn->statement('SET FOREIGN_KEY_CHECKS=0');
    try {
      foreach ($tables as $t) {
        // $t vem do information_schema e é filtrado a 'dialer_*' — sem risco de injeção; backtick por garantia.
        $conn->statement('TRUNCATE TABLE `' . $t . '`');
      }
    } finally {
      $conn->statement('SET FOREIGN_KEY_CHECKS=1');
    }

    return $tables;
  }
}
```

- [ ] **Step 2: Registrar a rota com permissão admin**

Em `ez-call-api/App/Config/routes.php`, adicione o `use` junto dos outros controllers Dialer (perto da linha `use App\Controller\DialerCampaignController;`):

```php
use App\Controller\DialerResetController;
```

E adicione um grupo `/dialer` próprio (admin) logo após o fechamento do grupo `/dialer` existente — a linha `})->add(new PermissionMiddleware('dialer'));`. Cole este bloco imediatamente abaixo dela:

```php
/**
 *
 * **************** DIALER RESET (admin-only, destrutivo) ****************
 *
 */
$app->group('/dialer', function ($group) {
  $group->post('/reset', [DialerResetController::class, 'reset']);
})->add(new PermissionMiddleware('admin'));
```

(Slim 4 aceita múltiplos grupos com o mesmo prefixo `/dialer`; cada rota carrega o middleware do SEU grupo. `POST /dialer/reset` fica sob `admin`, separado das rotas `dialer`.)

- [ ] **Step 3: Reiniciar a api e validar sintaxe**

```bash
docker exec ez-call-api php -l App/Controller/DialerResetController.php
docker exec ez-call-api php -l App/Config/routes.php
docker restart ez-call-api && sleep 4
```
Expected: ambos `No syntax errors detected`; container reiniciado.

- [ ] **Step 4: Smoke — semear dado mínimo e confirmar que existe ANTES do reset**

```bash
docker exec ez-call-mysql mysql -uroot -p"t4p7qAoynGBWuB4EGc9Bpphnl" ezcall -N -e \
  "SELECT (SELECT COUNT(*) FROM dialer_campaigns) AS campaigns,
          (SELECT COUNT(*) FROM dialer_campaign_call_attempts) AS attempts,
          (SELECT COUNT(*) FROM dialer_migrations) AS migrations;"
```
Expected: `campaigns` ≥ 0 (há dados de homolog), `migrations` = 8 (ou o número atual). Anote os valores.

- [ ] **Step 5: Smoke — guarda 409 quando há campanha ACTIVE (SEGURO: campanha sem settings, invisível ao dialer)**

```bash
# Campanha ACTIVE DESCARTÁVEL e SEM settings → o guard 409 a vê (conta status='ACTIVE'),
# mas o dialer NÃO (findActive faz INNER JOIN settings required:true) → ZERO chamada real.
# project_id NÃO tem FK (verificado) → qualquer int serve. Nome reconhecível p/ limpeza.
docker exec ez-call-mysql mysql -uroot -p"t4p7qAoynGBWuB4EGc9Bpphnl" ezcall -e \
  "INSERT INTO dialer_campaigns (project_id, name, status) VALUES (1, '__SMOKE_409__', 'ACTIVE');"
TOKEN=$(curl -s -X POST http://localhost:88/ezcall/api/auth/login/ -H "Content-Type: application/json" -d '{"username":"admin","password":"123123","remember":false}' | sed -n 's/.*"token":"\([^"]*\)".*/\1/p')
curl -s -o /dev/null -w "%{http_code}\n" -X POST http://localhost:88/ezcall/api/dialer/reset -H "Authorization: Bearer $TOKEN"
```
Expected: **409** (há campanha ACTIVE → nada apagado). Confirme banco intacto e **limpe a campanha de teste** antes de prosseguir:
```bash
docker exec ez-call-mysql mysql -uroot -p"t4p7qAoynGBWuB4EGc9Bpphnl" ezcall -N -e "SELECT COUNT(*) FROM dialer_campaigns;"   # ≥1 (intacto)
docker exec ez-call-mysql mysql -uroot -p"t4p7qAoynGBWuB4EGc9Bpphnl" ezcall -e "DELETE FROM dialer_campaigns WHERE name='__SMOKE_409__';"
```
Expected: a contagem é o valor do Step 4 + 1 (a `__SMOKE_409__`); após o DELETE, volta ao valor do Step 4.

> **Por quê seguro:** a `__SMOKE_409__` não tem linha em `dialer_campaign_settings`, e `CampaignRepository.findActive` inclui settings com `required:true` (INNER JOIN) → o dialer nunca a seleciona, logo nunca disca. O guard 409 lê só `dialer_campaigns.status` → enxerga normalmente.

- [ ] **Step 6: Smoke — reset feliz (pausa a campanha, zera, confirma vazio)**

```bash
docker exec ez-call-mysql mysql -uroot -p"t4p7qAoynGBWuB4EGc9Bpphnl" ezcall -e "UPDATE dialer_campaigns SET status='PAUSED' WHERE status='ACTIVE';"
TOKEN=$(curl -s -X POST http://localhost:88/ezcall/api/auth/login/ -H "Content-Type: application/json" -d '{"username":"admin","password":"123123","remember":false}' | sed -n 's/.*"token":"\([^"]*\)".*/\1/p')
curl -s -X POST http://localhost:88/ezcall/api/dialer/reset -H "Authorization: Bearer $TOKEN"
echo
docker exec ez-call-mysql mysql -uroot -p"t4p7qAoynGBWuB4EGc9Bpphnl" ezcall -N -e \
  "SELECT (SELECT COUNT(*) FROM dialer_campaigns) AS campaigns,
          (SELECT COUNT(*) FROM dialer_campaign_call_attempts) AS attempts,
          (SELECT COUNT(*) FROM dialer_campaign_leads) AS leads,
          (SELECT COUNT(*) FROM dialer_migrations) AS migrations;"
```
Expected: resposta JSON `{"success":true,"truncated_tables":[... 19 nomes ...]}`; e a query mostra `campaigns=0 attempts=0 leads=0` mas **`migrations` = 8** (PRESERVADA). `truncated_tables` deve listar 19 nomes e **não** conter `dialer_migrations`.

- [ ] **Step 7: Smoke — AUTO_INCREMENT resetado + idempotência**

```bash
docker exec ez-call-mysql mysql -uroot -p"t4p7qAoynGBWuB4EGc9Bpphnl" ezcall -N -e \
  "SELECT AUTO_INCREMENT FROM information_schema.tables WHERE table_schema='ezcall' AND table_name='dialer_campaigns';"
# segundo reset numa base já vazia → ainda 200 (idempotente)
TOKEN=$(curl -s -X POST http://localhost:88/ezcall/api/auth/login/ -H "Content-Type: application/json" -d '{"username":"admin","password":"123123","remember":false}' | sed -n 's/.*"token":"\([^"]*\)".*/\1/p')
curl -s -o /dev/null -w "%{http_code}\n" -X POST http://localhost:88/ezcall/api/dialer/reset -H "Authorization: Bearer $TOKEN"
```
Expected: `AUTO_INCREMENT` = 1 (zerado pelo TRUNCATE); segundo reset = **200**.

---

## Task 2: Limpeza do Redis (snapshot + dialstate)

Adiciona a limpeza das chaves de dados do dialer no Redis, best-effort. **Não** toca `bull:dialer:*`.

**Files:**
- Modify: `ez-call-api/App/Controller/DialerResetController.php`

- [ ] **Step 1: Adicionar o helper `clearDialerRedis()` e chamá-lo no `reset()`**

No `DialerResetController.php`, dentro da classe, adicione o método abaixo (após `truncateDialerTables()`):

```php
  /**
   * Limpa as chaves de DADOS do dialer no Redis (best-effort; falha não aborta o reset).
   * Predis direto, SEM prefixo `app:` (o dialer Node grava chaves cruas) — espelha
   * DialerDashboardController.readDialerSnapshot(). NÃO toca bull:dialer:* (infra do tick).
   * Retorna quantas chaves foram removidas.
   */
  private function clearDialerRedis()
  {
    $count = 0;
    try {
      $client = new \Predis\Client([
        'scheme'   => env('REDIS_SCHEME', 'tcp'),
        'host'     => env('REDIS_HOST'),
        'port'     => (int) env('REDIS_PORT', 6379),
        'password' => env('REDIS_PASS'),
      ]);

      // snapshot (chave única)
      $count += (int) $client->del('dialer:debug:snapshot');

      // dialstate:ringing:* via SCAN (não-bloqueante; KEYS é proibido em servidores grandes)
      $cursor = 0;
      do {
        $res    = $client->scan($cursor, ['match' => 'dialstate:ringing:*', 'count' => 200]);
        $cursor = $res[0];
        $keys   = isset($res[1]) ? $res[1] : [];
        if (!empty($keys)) {
          $count += (int) $client->del($keys);
        }
      } while ((int) $cursor !== 0);

      $client->disconnect();
    } catch (\Throwable $e) {
      $this->logger->warning('[dialer:reset] falha ao limpar Redis: ' . $e->getMessage());
    }
    return $count;
  }
```

Em `reset()`, entre o truncate e o `withJson`, adicione a chamada e inclua o contador na resposta:

```php
    // 2) MySQL: TRUNCATE de todas as tabelas dialer_* (exceto dialer_migrations).
    $truncated = $this->truncateDialerTables();

    // 3) Redis: chaves de dados do dialer (best-effort).
    $redisCleared = $this->clearDialerRedis();

    return $response->withJson([
      'success'            => true,
      'truncated_tables'   => $truncated,
      'redis_keys_cleared' => $redisCleared,
    ]);
```

- [ ] **Step 2: Validar sintaxe + reiniciar**

```bash
docker exec ez-call-api php -l App/Controller/DialerResetController.php
docker restart ez-call-api && sleep 4
```
Expected: `No syntax errors detected`.

- [ ] **Step 3: Smoke — snapshot é removido**

```bash
# garante a chave existindo (o dialer Node a recria a cada tick; força um valor caso esteja entre ticks)
docker exec ez-call-redis redis-cli -a "t4p7qAoynGBWuB4EGc9Bpphnl" SET dialer:debug:snapshot '{"meta":{"x":1}}' >/dev/null 2>&1
docker exec ez-call-redis redis-cli -a "t4p7qAoynGBWuB4EGc9Bpphnl" EXISTS dialer:debug:snapshot 2>/dev/null   # → 1
TOKEN=$(curl -s -X POST http://localhost:88/ezcall/api/auth/login/ -H "Content-Type: application/json" -d '{"username":"admin","password":"123123","remember":false}' | sed -n 's/.*"token":"\([^"]*\)".*/\1/p')
curl -s -X POST http://localhost:88/ezcall/api/dialer/reset -H "Authorization: Bearer $TOKEN"; echo
docker exec ez-call-redis redis-cli -a "t4p7qAoynGBWuB4EGc9Bpphnl" EXISTS dialer:debug:snapshot 2>/dev/null   # → 0 (logo após; pode voltar a 1 no próximo tick do dialer — esperado)
```
Expected: resposta inclui `"redis_keys_cleared":N` (≥1); `EXISTS` = 0 logo após o reset.

- [ ] **Step 4: Smoke — bull:dialer:* PRESERVADO (o dialer continua tickando)**

```bash
docker exec ez-call-redis redis-cli -a "t4p7qAoynGBWuB4EGc9Bpphnl" --scan --pattern 'bull:dialer*' 2>/dev/null | head
```
Expected: as chaves `bull:dialer:*` continuam existindo (o reset não as toca).

---

## Task 3: Limpeza dos arquivos de mailing + relatório final

Adiciona a remoção dos arquivos em `shared/files/dialer/` e o contador final na resposta.

**Files:**
- Modify: `ez-call-api/App/Controller/DialerResetController.php`

- [ ] **Step 1: Adicionar o helper `clearDialerFiles()` e finalizar o `reset()`**

No `DialerResetController.php`, adicione o método (após `clearDialerRedis()`):

```php
  /**
   * Esvazia o diretório de arquivos de mailing do discador (shared/files/dialer/),
   * mantendo o diretório. Best-effort (falha por arquivo loga e segue).
   * Mesmo diretório do DialerMailingController::storageDir(). Retorna quantos arquivos foram apagados.
   */
  private function clearDialerFiles()
  {
    $count = 0;
    $dir   = __DIR__ . '/../../shared/files/dialer';
    if (!is_dir($dir)) {
      return 0;
    }
    $entries = @scandir($dir);
    if ($entries === false) {
      return 0;
    }
    foreach ($entries as $entry) {
      if ($entry === '.' || $entry === '..') {
        continue;
      }
      $path = $dir . '/' . $entry;
      if (is_file($path)) {
        if (@unlink($path)) {
          $count++;
        } else {
          $this->logger->warning('[dialer:reset] falha ao apagar arquivo: ' . $path);
        }
      }
    }
    return $count;
  }
```

Finalize o `reset()` (substitua o bloco de resposta da Task 2 por este, que adiciona arquivos):

```php
    // 2) MySQL: TRUNCATE de todas as tabelas dialer_* (exceto dialer_migrations).
    $truncated = $this->truncateDialerTables();

    // 3) Redis: chaves de dados do dialer (best-effort).
    $redisCleared = $this->clearDialerRedis();

    // 4) Disco: arquivos de mailing (best-effort).
    $filesDeleted = $this->clearDialerFiles();

    return $response->withJson([
      'success'            => true,
      'truncated_tables'   => $truncated,
      'redis_keys_cleared' => $redisCleared,
      'files_deleted'      => $filesDeleted,
    ]);
```

- [ ] **Step 2: Validar sintaxe + reiniciar**

```bash
docker exec ez-call-api php -l App/Controller/DialerResetController.php
docker restart ez-call-api && sleep 4
```
Expected: `No syntax errors detected`.

- [ ] **Step 3: Smoke — arquivos são apagados (mantendo o diretório)**

```bash
# cria um arquivo-fantasma no storageDir p/ provar a limpeza
docker exec ez-call-api sh -lc 'mkdir -p shared/files/dialer && echo teste > shared/files/dialer/_smoke_reset.csv && ls shared/files/dialer'
TOKEN=$(curl -s -X POST http://localhost:88/ezcall/api/auth/login/ -H "Content-Type: application/json" -d '{"username":"admin","password":"123123","remember":false}' | sed -n 's/.*"token":"\([^"]*\)".*/\1/p')
curl -s -X POST http://localhost:88/ezcall/api/dialer/reset -H "Authorization: Bearer $TOKEN"; echo
docker exec ez-call-api sh -lc 'ls -la shared/files/dialer; echo "exit=$?"'
```
Expected: resposta com `"files_deleted":N` (≥1); o diretório `shared/files/dialer` **existe** mas está vazio (sem `_smoke_reset.csv`).

- [ ] **Step 4: Smoke — relatório completo do 200**

```bash
TOKEN=$(curl -s -X POST http://localhost:88/ezcall/api/auth/login/ -H "Content-Type: application/json" -d '{"username":"admin","password":"123123","remember":false}' | sed -n 's/.*"token":"\([^"]*\)".*/\1/p')
curl -s -X POST http://localhost:88/ezcall/api/dialer/reset -H "Authorization: Bearer $TOKEN" | python3 -m json.tool
```
Expected: JSON com as 4 chaves — `success:true`, `truncated_tables:[...19...]`, `redis_keys_cleared:int`, `files_deleted:int`.

---

## Verificação final (após as 3 tasks)

- [ ] **Auth gating:** chamar `POST /dialer/reset` SEM token → 401/403 (PermissionMiddleware('admin')).
  ```bash
  curl -s -o /dev/null -w "%{http_code}\n" -X POST http://localhost:88/ezcall/api/dialer/reset
  ```
  Expected: 401 ou 403 (não 200).
- [ ] **Schema intacto:** as 19 tabelas + `dialer_migrations` continuam existindo (TRUNCATE não dropa).
  ```bash
  docker exec ez-call-mysql mysql -uroot -p"t4p7qAoynGBWuB4EGc9Bpphnl" ezcall -N -e \
    "SELECT COUNT(*) FROM information_schema.tables WHERE table_schema='ezcall' AND table_name LIKE 'dialer%';"
  ```
  Expected: 20 (19 dialer_campaign* /campaigns + dialer_migrations).
- [ ] **`dialer_migrations` preservada:** `SELECT COUNT(*) FROM dialer_migrations;` = 8 (inalterado).
- [ ] **`FOREIGN_KEY_CHECKS` religado:** após o reset, criar uma campanha pela UI/endpoint funciona normalmente (FK ativa). Smoke rápido: o `finally` do truncate garante isso; basta confirmar que um INSERT subsequente respeita FKs (ex.: criar campanha via `POST /dialer/campaigns/`).

---

## Sync pós-implementação (fora do escopo das tasks de código, fazer ao final)

- Atualizar `ez-call-api/CLAUDE.md`: adicionar `DialerResetController` (10º controller dialer) + a linha do endpoint `POST /dialer/reset` na tabela.
- Atualizar a memória (`project_dialer_lead_recycling` é de outra feature; criar/!anexar nota curta sobre o reset, se desejado).
