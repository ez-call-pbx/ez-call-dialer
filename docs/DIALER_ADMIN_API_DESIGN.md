# Discador Preditivo — Design da API Administrativa (ez-call-api)

> **Status: DESENHO — nada implementado.** Este documento define o contrato das APIs que administram uma campanha de discador, na ordem de construção (campanha → agentes → tabulações → campos → mailing → leads → tabulação do operador). Vive no **ez-call-api** (PHP Slim 4 + Eloquent, PHP 7.4). As tabelas `dialer_campaign_*` já existem no banco `ezcall` (criadas pelo ez-call-dialer via migrations).

## Convenções (do ez-call-api — seguir em tudo)

- **Models:** `extends EzcallModel` (conexão `default`/ezcall), `$table`, `$fillable`, `$casts`. PHP 7.4 (sem sintaxe 8.x).
- **Rotas:** grupos `$app->group(prefix, fn)->add(middleware)`. CRUD admin = **novo grupo `/dialer`** + `new PermissionMiddleware('dialer')`. Operador (etapa 7) = `/painel-agentes/dialer` + `AgentAuthMiddleware`.
- **Resposta:** `$response->withJson(...)`. Listas paginadas: `Paginate::shape($q->paginate($this->paginationParam($request),...))` → `{data, pagination:{...}}`. Erro: `$response->withJson(['message'=>...], 422)`.
- **Request:** query `snake_case` (`$request->getParam('chave')`); body JSON (`$request->getParsedBody()`). Helpers: `applyFilters`, `sortParams`, `dateRangeParams`, `paginationParam`.
- **Listas p/ combos:** endpoints `/list/` devolvem `{value:(string)id, label}`.
- **AMI** (etapa 7): controllers `extends AsteriskController`, usam `$this->delDnd($ext)`, `$this->queueUnPauseMember($ext)`.

## Permissão: área nova `dialer`

Adicionar em `App/Config/permissions.php`:
- `catalog`: `'dialer' => ['description' => 'Discador preditivo (campanhas, mailing, tabulação)']`
- `roles`: incluir `'dialer'` em `MANAGER` (ADMIN já cobre via `*`). Decidir se `COORDINATOR`/outros entram.
- Espelhar em `ez-call-frontend/src/lib/permissions.ts` (ver memória reference_permissions_system).

---

## Etapa 1 — CRUD de campanhas — ✅ IMPLEMENTADA (2026-05-27)

Tabelas: `dialer_campaigns` (1) + `dialer_campaign_settings` (1:1). Models: `DialerCampaign`, `DialerCampaignSettings`.

**Implementado:** `App/Model/Dialer/DialerCampaign.php` + `DialerCampaignSettings.php` (extends EzcallModel, casts, relação hasOne `settings`). `App/Controller/DialerCampaignController.php` (index/list/show/create/update/status/delete — espelha PauseController, settings em transação, ARCHIVE em vez de delete físico). Rotas `/dialer/campaigns/*` + `PermissionMiddleware('dialer')` (routes.php). Área `dialer` adicionada ao permissions.php (catalog + MANAGER). **Validado:** CRUD completo via PHP no container (CREATE+settings/READ/UPDATE/ARCHIVE), casts boolean OK, relação 1:1 OK; rota responde 401 sem auth (middleware ativo); sintaxe PHP 7.4 OK. **⚠️ Usuários logados antes da mudança precisam RELOGAR** (área `dialer` não está no snapshot Redis antigo) — senão 403.

| Método | Rota | Descrição |
|---|---|---|
| GET | `/dialer/campaigns/` | Lista paginada (filtros: `status`, `project_id`, `search`; sort) |
| GET | `/dialer/campaigns/list/` | Resumida `{value,label}` p/ combos |
| GET | `/dialer/campaigns/{id}` | Detalhe (campanha + settings embutido) |
| POST | `/dialer/campaigns/` | Cria campanha + settings (1 transação) |
| PUT | `/dialer/campaigns/{id}` | Atualiza campanha + settings |
| PUT | `/dialer/campaigns/{id}/status` | Muda status (DRAFT/ACTIVE/PAUSED/FINISHED/ARCHIVED) |
| DELETE | `/dialer/campaigns/{id}` | Arquiva (status=ARCHIVED — histórico nunca deletado; ver premissa do schema) |

**Body POST/PUT:** `{ project_id, name, description?, queue_name, status?, starts_at?, ends_at?, settings: { dialer_type, aggressiveness_level, max_attempts_per_phone, retry_interval_minutes, call_timeout_seconds, wrapup_time_seconds, max_parallel_calls?, min_available_agents, pause_all_queues, callbacks_priority, regular_priority } }`

Notas: `project_id` é FK lógica (INT) → `projects.id`. Validar que existe. `queue_name` é a fila Asterisk (string). Não deletar fisicamente — arquivar (o dialer/relatórios leem histórico).

---

## Etapa 2 — Vincular agentes — ✅ IMPLEMENTADA (2026-05-27)

Tabela: `dialer_campaign_agents`. Model: `DialerCampaignAgent`. `agent_id` é FK lógica (INT) → `agents.id`; `extension` espelha `agents.extension`.

**Implementado:** model `App/Model/Dialer/DialerCampaignAgent.php` (+ relação `agents()` no DialerCampaign). Controller `DialerCampaignAgentController.php` (index com nome do agente; replace bulk; create idempotente; delete; status). Rotas `/dialer/campaigns/{id}/agents/*`. Vínculo por **agent_id** (PK), extension copiada de `agents.extension`. Validação: agente deve existir + `active=1` (SoftDeletes do Agent já exclui deletados) → senão `422 invalid_agent_ids`. NÃO mexe na fila do Asterisk (vínculo lógico, transação na conexão default). **Validado:** replace (2/6666, 3/8888 com extensions corretas), idempotência, status PAUSED, delete, e rejeição de agente inativo (agente 1 estava soft-deleted → corretamente excluído). PHP 7.4.

| Método | Rota | Descrição |
|---|---|---|
| GET | `/dialer/campaigns/{id}/agents/` | Lista agentes da campanha (join com `agents` p/ nome) |
| PUT | `/dialer/campaigns/{id}/agents/` | **Bulk replace** — substitui a lista (igual ao padrão de QueueMember::replace) |
| POST | `/dialer/campaigns/{id}/agents/` | Adiciona 1 agente (idempotente — `already_member` se duplicado) |
| DELETE | `/dialer/campaigns/{id}/agents/{agent_id}` | Remove vínculo |
| PUT | `/dialer/campaigns/{id}/agents/{agent_id}/status` | ACTIVE/PAUSED/INACTIVE |

**Validação:** `agent_id` deve existir em `agents` (active). UNIQUE `(campaign_id, agent_id)` no schema previne duplicata. Ao adicionar, copiar `extension` do agente.

---

## Etapa 3 — Gerenciar tabulações (dispositions) — ✅ IMPLEMENTADA (2026-05-27)

Tabela: `dialer_campaign_dispositions`. Model: `DialerCampaignDisposition`. As flags governam a regra de domínio (ver TabulationService no dialer).

**Implementado:** model `DialerCampaignDisposition.php` (flags como boolean cast). Controller `DialerCampaignDispositionController.php` (index ordenado por display_order; create; update preserva flags ausentes; reorder via array de ids; delete=INACTIVE não físico). Rotas `/dialer/campaigns/{id}/dispositions/*` — **`/reorder` ANTES do wildcard `/{disp_id}`** (evita colisão Slim). **Validado:** create com flags, reorder (inverteu ordem), update flag, inativar — com 7 dispositions reais da campanha 2 intactas. NB: tabela tem FK FÍSICA → dialer_campaigns (não dá p/ criar de campanha inexistente — diferente das FKs lógicas project_id/agent_id). PHP 7.4.

| Método | Rota | Descrição |
|---|---|---|
| GET | `/dialer/campaigns/{id}/dispositions/` | Lista (ordenada por `display_order`) |
| POST | `/dialer/campaigns/{id}/dispositions/` | Cria |
| PUT | `/dialer/campaigns/{id}/dispositions/{disp_id}` | Atualiza |
| PUT | `/dialer/campaigns/{id}/dispositions/reorder` | Reordena (array de ids → display_order) |
| DELETE | `/dialer/campaigns/{id}/dispositions/{disp_id}` | Remove/inativa |

**Body:** `{ name, action, is_success, is_final, requires_callback, blocks_lead, blocks_phone, status, display_order }`. `action` é rótulo (o dialer decide pela flag, não pelo action — ver memória). Pré-lista de referência já existe na campanha 2 (Sucesso, Não atende, Chamada muda, Caixa postal, Nº inválido, Sem interesse, Callback).

---

## Etapa 4 — Campos dinâmicos (o que o agente preenche) — ✅ IMPLEMENTADA (2026-05-27)

Tabela: `dialer_campaign_fields`. Model: `DialerCampaignField`. Define o formulário que o agente vê/preenche na tabulação.

**Implementado:** model `DialerCampaignField.php` (cast `options=>array` p/ JSON; flags boolean). Controller `DialerCampaignFieldController.php` (index ordenado field_order; create; update — field_key IMUTÁVEL; reorder; delete=status REMOVED). Rotas `/dialer/campaigns/{id}/fields/*` (/reorder antes do wildcard). Validações: field_type (9 tipos), source (IMPORTED/CUSTOM), status; **field_key único por campanha** (422 se duplicado). `options` (JSON) p/ SELECT. Flags default no create (visível/editável=true, required=false) via buildBoolFlags. **Validado:** create TEXT/SELECT/TEXTAREA, options JSON round-trip, rejeição de field_key duplicado, reorder, update options+label, REMOVED, defaults de flags — 2 campos reais da campanha 2 intactos. PHP 7.4.

| Método | Rota | Descrição |
|---|---|---|
| GET | `/dialer/campaigns/{id}/fields/` | Lista (ordenada por `field_order`) |
| POST | `/dialer/campaigns/{id}/fields/` | Cria campo |
| PUT | `/dialer/campaigns/{id}/fields/{field_id}` | Atualiza |
| PUT | `/dialer/campaigns/{id}/fields/reorder` | Reordena |
| DELETE | `/dialer/campaigns/{id}/fields/{field_id}` | Remove (ou status=REMOVED) |

**Body:** `{ field_key, field_label, field_type (TEXT/NUMBER/DATE/DATETIME/BOOLEAN/EMAIL/DOCUMENT/SELECT/TEXTAREA), source (IMPORTED/CUSTOM), options? (JSON p/ SELECT), is_visible_to_agent, is_editable_by_agent, is_required_on_tabulation, field_order, status }`. UNIQUE `(campaign_id, field_key)`. `source=IMPORTED` = campo que vem do mailing; `CUSTOM` = preenchido pelo agente.

---

## Etapa 5 — Importar (upload do mailing) — ✅ IMPLEMENTADA (2026-05-27, Fluxo A)

Tabelas: `dialer_campaign_lists`, `dialer_campaign_imports`, `dialer_campaign_import_columns`, `dialer_campaign_import_errors`. Separar **upload+mapeamento** (etapa 5) de **processamento** (etapa 6).

**Implementado (Fluxo A — 2 passos):** 4 models (List/Import/ImportColumn/ImportError; ImportColumn e ImportError com `$timestamps=false` pois só têm created_at; Import com cast `mapping_config=>array`). Helper `App/Lib/Dialer/MailingReader.php` — leitura UNIFORME CSV (fgetcsv + detecção de delimitador ,/;/tab + BOM) e XLSX (phpspreadsheet IOFactory, já no composer). Controller `DialerMailingController.php`: listsIndex/listsCreate; upload (getUploadedFiles+moveTo, valida ext CSV/XLSX/XLS + 50MB, cria import UPLOADED, guarda em shared/files/dialer/<import_id>.<ext>, lê header+total); preview (header+N linhas); mapping (valida + grava import_columns + mapping_config, status MAPPED); show; errors. Rotas: `/dialer/campaigns/{id}/lists/*` + `/dialer/lists/{list_id}/imports/` + `/dialer/imports/{import_id}/{preview,mapping,errors}`. **Validações do mapping:** ≥1 PHONE; CUSTOM_FIELD aponta field_key existente na campanha (cruza Etapa 4); phone_priority único. **Validado:** MailingReader CSV (acentos, total), lista→upload→mapping, e as 3 rejeições. NÃO testado ao vivo: upload multipart HTTP + XLSX real (lógica segue padrão FlowAudioController/ReportStream já provados). PHP 7.4.

| Método | Rota | Descrição |
|---|---|---|
| GET | `/dialer/campaigns/{id}/lists/` | Listas/mailings da campanha |
| POST | `/dialer/campaigns/{id}/lists/` | Cria lista (container) |
| POST | `/dialer/campaigns/{id}/lists/{list_id}/imports/` | **Upload** do arquivo (CSV/XLSX) → cria `import` (status UPLOADED), faz preview das colunas |
| GET | `/dialer/imports/{import_id}/preview` | Primeiras N linhas + colunas detectadas (p/ o admin mapear) |
| PUT | `/dialer/imports/{import_id}/mapping` | Define `mapping_config` + `import_columns` (coluna CSV → NAME/PHONE/DOCUMENT/EMAIL/CUSTOM_FIELD/IGNORE; `phone_priority` p/ múltiplos telefones) |
| POST | `/dialer/imports/{import_id}/process` | **Dispara o processamento** (etapa 6) |
| GET | `/dialer/imports/{import_id}` | Status + contadores (total/processed/valid/invalid) |
| GET | `/dialer/imports/{import_id}/errors` | Linhas rejeitadas (`import_errors`) |

**Decisões pendentes (etapa 5):** formato aceito (CSV? XLSX?); onde guardar o arquivo (`file_reference` = path/storage); upload multipart no Slim. O mapeamento (coluna→campo) é o passo-chave: define quais colunas viram telefones (com prioridade), quais viram campos dinâmicos, etc.

---

## Etapa 6 — Processar leads (números no lugar certo) — ✅ IMPLEMENTADA (2026-05-27)

Lê o arquivo + `import_columns` (mapeamento) e popula: `dialer_campaign_leads` (1 por linha), `dialer_campaign_lead_phones` (N telefones por lead, com `priority_order` do mapeamento), `dialer_campaign_field_values` (valores dos campos `source=IMPORT`). Linhas inválidas → `import_errors`.

**Implementado:** 3 models (`DialerCampaignLead`/`DialerCampaignLeadPhone`/`DialerCampaignFieldValue`). Core reutilizável `App/Lib/Dialer/LeadImportProcessor.php` (`process(DialerCampaignImport)`) — lê via `MailingReader`, processa linha-a-linha em **transação curta** (lead+telefones+field_values), retorna `['valid','invalid','total']`. Worker CLI `dialer:process-imports` (`App/Console/Command/DialerProcessImportsCommand.php`) com `--once`/loop; a **"fila" é o status no banco** (sem Bull/Redis-fila): `POST /imports/{id}/process` marca `QUEUED` (202), o worker pega FIFO → `PROCESSING` → `COMPLETED`/`FAILED`.

**Regras de processamento (implementadas):**
- Cada linha → 1 lead. Colunas PHONE → N `lead_phones` (**normalização = só dígitos**, `preg_replace('/\D+/','')`; validação de tamanho 10–13; `phone_priority` → `priority_order`; dedup por `phone_normalized` na própria linha).
- Colunas CUSTOM_FIELD → `field_values` ligadas ao `field` por `field_key` (cruza Etapa 4), `source=IMPORT`.
- **Linha sem nenhum telefone válido NÃO cria lead** (lead sem telefone não disca) → vira `import_error`. Classificação: nenhuma coluna de telefone preenchida → `MISSING_PHONE`; telefone preenchido mas inválido → `INVALID_PHONE` (uma vez, sem erro genérico duplicado).
- Lead nasce `status=IMPORTED`. Promoção para `READY` + criação de itens em `dialer_campaign_dial_queue` é **passo SEPARADO** (decidir depois).

**Validado (2026-05-27, reprocesso real):** CSV de 4 linhas (2 válidas, 1 fone inválido, 1 sem fone) → 2 leads IMPORTED, 3 telefones (lead c/ 2 fones priority 1/2 normalizados), 2 field_values (cidade), 2 erros corretamente classificados (`INVALID_PHONE` único + `MISSING_PHONE`). **2 bugs corrigidos na validação:** (1) `$hadAnyPhoneColumn` contava colunas mapeadas em vez de células preenchidas → linha vazia caía em `INVALID_PHONE` em vez de `MISSING_PHONE`; (2) telefone inválido gerava erro duplicado (o específico + um genérico "linha sem telefone válido"). Fix: rastrear `$hadAnyValue` (célula preenchida) e `$loggedInvalid` (não duplicar). PHP 7.4. **Cuidado de cleanup:** FK de `field_values`/`lead_phones`/`callbacks` é `ON DELETE RESTRICT` — apagar leads exige deletar filhos primeiro.

| Método | Rota | Descrição |
|---|---|---|
| POST | `/dialer/imports/{import_id}/process` | Marca import `QUEUED` (202). Worker `dialer:process-imports` processa. |
| GET | `/dialer/imports/{import_id}` | Status + contadores (total/processed/valid/invalid). |
| GET | `/dialer/imports/{import_id}/errors` | Linhas rejeitadas (`import_errors`). |

**Como rodar o worker:** `docker exec ez-call-api php /var/www/html/index.php dialer:process-imports --once` (cron/teste) ou sem `--once` (daemon, `--interval` segundos).

**Decisões pendentes (etapa 6):** ~~quando os leads `IMPORTED` viram `READY` + entram na `dialer_campaign_dial_queue`~~ **resolvido na Etapa 6.5 (2026-05-28)**. Regra fina de normalização (9º dígito/DDI) — hoje é só dígitos + tamanho 10–13.

---

## Etapa 6.5 — Ativar campanha + refill streaming + phone promotion — ✅ IMPLEMENTADA (2026-05-28)

Resolve o "elo perdido" entre importação e discagem real. Lead `IMPORTED` por si só é invisível ao dialer Node — ele só consome `dialer_campaign_dial_queue`. Esta etapa cria o fluxo completo: admin clica em "Ativar" → leads viram `READY` → dialer enche a fila sob demanda → falhas promovem o próximo telefone → esgotamento vira `INVALID`.

### Decisões fechadas

| Pergunta | Escolha | Por quê |
|---|---|---|
| Quando promover IMPORTED → READY? | **Botão "Ativar" no admin (separado do processamento)** | Permite revisar erros/validações antes de mandar discar. UX espelha call-centers regulados. |
| Como entrar na fila? | **Lazy: só o phone prioritário; próximos via promotion** | Buffer enxuto na `dial_queue` (não materializa 50k linhas). Próximo phone só entra se o atual falhar. |
| Gatilho de ATIVAÇÃO (1x por import) | **PHP** | Operação CRUD pura disparada por humano. Sem latência AMI/Redis envolvida. |
| Gatilho de PROMOÇÃO (cada falha) | **Node** | Dialer já tem o evento na mão (CallTracker). Não duplicar lógica nem polling. |

### Schema additive (migration `0004-import-activation-and-lead-refill.sql`)

```sql
ALTER TABLE dialer_campaign_imports
  ADD COLUMN activated_at DATETIME(3) NULL AFTER finished_at,
  ADD COLUMN activated_by INT NULL;          -- FK lógica → users.id (admin que ativou)

ALTER TABLE dialer_campaign_leads
  ADD COLUMN priority   INT NOT NULL DEFAULT 0,    -- ordem global do refill (maior=primeiro)
  ADD COLUMN queued_at  DATETIME(3) NULL;          -- ponteiro "já entrou na fila"

CREATE INDEX idx_dialer_campaign_leads_refill
  ON dialer_campaign_leads (campaign_id, status, queued_at);
```

**Status `INVALID` (já existia no enum textual):** reusamos como "esgotado pelo sistema" (vizinho de `BLOCKED` = "supervisor bloqueou"). Sem inventar valor novo.

### PHP — Gatilho A (Ativação)

`App/Lib/Dialer/LeadActivationService.php` + endpoint `POST /dialer/imports/{import_id}/activate`. **Não toca em `dial_queue`** — só UPDATE em batch:

```text
TRANSAÇÃO:
  UPDATE leads SET status='READY' WHERE import_id=X AND status='IMPORTED'
  UPDATE imports SET activated_at=NOW(), activated_by=user_id WHERE id=X
```

Pré-condições rígidas (422 com mensagem específica):
- `import.status='COMPLETED'` (worker terminou)
- `import.valid_rows > 0` (há leads para discar)
- `import.activated_at IS NULL` (não re-ativa)

**Response:** `{success, import_id, activated_at, activated_leads, message}`. Operação instantânea independente do volume (50k leads = 1 UPDATE batch).

**Frontend lê:** `GET /dialer/imports/{id}` agora retorna campo derivado `can_activate = (status==='COMPLETED' && valid_rows>0 && activated_at===null)` para renderizar o botão.

**Validado (2026-05-28) via CLI:** 4 cenários — status PROCESSING → 422, valid_rows=0 → 422, ativação válida → 2 leads `IMPORTED→READY` + import marcado, re-ativar → 422 com data anterior.

### Node — Refill streaming (step 04b)

`src/services/QueueRefillService.js` + `src/pipeline/steps/04b-refill-dial-queue.js`. Roda entre 03-calc-availability e 05-pick-numbers (precisa do `available` real para dimensionar watermarks).

**Watermarks:**

```text
LOW  = max(2, ceil(available × aggressiveness × 2))
HIGH = max(LOW, ceil(available × aggressiveness × 5), 5)

A cada tick:
  pending = COUNT(*) FROM dial_queue WHERE campaign_id=? AND status='PENDING'
  if pending >= LOW: no-op (skipped=true)
  else:
    fetch = HIGH - pending leads WHERE status='READY' AND queued_at IS NULL
            ORDER BY priority DESC, id ASC
            FOR UPDATE SKIP LOCKED
    para cada lead:
      phone = primeiro AVAILABLE+not_blocked+valid, ORDER BY priority_order ASC
      se phone: INSERT dial_queue PENDING + UPDATE leads.queued_at=NOW
      senão: UPDATE leads.status='INVALID', queued_at=NULL (esgotamento)
```

**Telemetria no snapshot Redis** (visível no monitor blessed): `campaigns[].refill = {pendingBefore, refilled, exhausted, low, high, skipped}`.

**Validado (2026-05-28) com 3 leads (A: 2 phones, B: 1 phone, C: 0 phones elegíveis):**
- A + B entram na fila (1 phone prioritário cada, `queued_at` populado).
- C vira `INVALID + queued_at=NULL`.
- Refill 2x idempotente (refilled=0 no segundo).
- Esvaziar `dial_queue` manualmente NÃO re-enfileira leads já com `queued_at != NULL` — comportamento esperado: lead "já passou pela porta" não retorna.

### Node — Phone promotion (gatilho B)

`src/services/PhonePromotionService.js` + hook `CallTracker.onAttemptFailed`. Disparado quando o `_stateToPatch` retorna `dialQueueStatus='FAILED'` (cobre `NO_ANSWER`, `BUSY`, `CONGESTION`, `CANCEL`, `FAILED`).

```text
promoteNextPhone({attemptId, leadId, phoneId(falhou), campaignId}):
  TRANSAÇÃO:
    next_phone = SELECT FROM lead_phones
                 WHERE lead_id=? AND status='AVAILABLE' AND is_blocked=0 AND is_valid=1
                       AND id != phoneId_que_falhou
                 ORDER BY priority_order ASC LIMIT 1 FOR UPDATE

    se next_phone:
      INSERT dial_queue (campaign_id, lead_id, next_phone.id, priority=lead.priority, PENDING)
        ON DUPLICATE KEY UPDATE updated_at=VALUES(updated_at)   -- idempotente
      UPDATE leads SET status='READY' WHERE id=? AND status NOT IN (COMPLETED,BLOCKED,SCHEDULED,INVALID)

    senão (esgotou):
      UPDATE leads SET status='INVALID', queued_at=NULL, completed_at=NOW
```

**Detalhe sutil:** `phoneId` é tracked desde o step 07-originate (passei pelo `callTracker.register({...phoneId})`) — sem isso, o tracker não saberia qual phone falhou para excluir do `next_phone`.

**Reset de `queued_at` no esgotamento:** lead esgotado tem `queued_at=NULL`. Se telefones forem reimportados/desbloqueados depois e o lead voltar a `READY`, o refill streaming volta a considerá-lo. Senão, ficaria invisível para sempre.

**Validado (2026-05-28) com lead+3 phones:**
- Falha phone#1 → promove phone#2 (priority_order=2).
- Falha phone#2 → promove phone#3.
- Falha phone#3 (último) → `exhausted=true`, lead → `INVALID + queued_at=NULL + completed_at`.
- 2 chamadas consecutivas para o mesmo phoneId não duplicam linhas (`ON DUPLICATE KEY UPDATE` + UNIQUE composta).

### Mapa rápido "quem faz o que"

```text
[admin clica "Ativar"]
   │
   ▼
PHP POST /dialer/imports/{id}/activate
   └─ LeadActivationService
       UPDATE leads SET status='READY' WHERE import_id=X

[a partir daqui, Node assume]

DialerPipeline (tick 5s)
   ├─ step 02-fetch-queue-state    (já existia)
   ├─ step 03-calc-availability    (já existia)
   ├─ step 04-calc-to-dial         (já existia)
   ├─ step 04b-refill-dial-queue   ← NOVO (Plano B streaming)
   │      └─ QueueRefillService
   │          - se pending < LOW: enche até HIGH
   │          - leads sem phone elegível → INVALID
   ├─ step 05-pick-numbers          (DialQueueRepository.claim — FOR UPDATE SKIP LOCKED)
   ├─ step 06-mark-as-dialing
   └─ step 07-originate             ← agora passa phoneId ao CallTracker
            │
            ▼ ... chamada acontece ...
            │
            ▼ AMI Hangup com NO_ANSWER/BUSY/...
            │
   CallTracker._persistTransition
      ├─ onStateChange   → CallAttemptRepository (já existia)
      └─ onAttemptFailed → PhonePromotionService   ← NOVO
                              - próximo phone elegível → INSERT dial_queue
                              - sem mais → lead INVALID
```

### Decisões pendentes nesta etapa

- **`activated_by`** fica `NULL` por enquanto — o `PermissionMiddleware('dialer')` ainda não injeta `user_id` no controller. Quando expusermos a sessão admin no `Controller` base, plugar.
- **Reativação de lead `INVALID`** (cenário "telefones foram reimportados"): hoje exige UPDATE manual no SQL voltando status para `READY`. Frontend admin pode ter botão "reativar lead" futuramente — usa o ponteiro `queued_at=NULL` que já fica correto.

### Gotchas operacionais

1. **Refill SEM available (campanha sem agentes disponíveis):** ainda mantém LOW=2/HIGH=5 mínimo. Razão: agentes podem chegar entre ticks; ter buffer mínimo evita perder os primeiros 5s.
2. **UNIQUE `(campaign_id, lead_id, phone_id, callback_key)`** na dial_queue protege contra race entre refill e PhonePromotion concorrentes. `ON DUPLICATE KEY UPDATE updated_at` torna o INSERT silenciosamente idempotente.
3. **FOR UPDATE SKIP LOCKED** no SELECT de leads do refill garante que 2 workers (futuro multi-instance) não pegam o mesmo lead.
4. **`PhonePromotion` NÃO dispara para HUNG_UP nem ABANDONED** — apenas para falhas de telefone. Sucesso/desistência têm caminho próprio (tabulação Etapa 7).
5. **Refill ignora leads `READY + queued_at != NULL`** — significa "lead já passou pela porta". Phones desse lead são promovidos via PhonePromotion conforme falhas; refill não traz o lead "de volta" mesmo se a fila esvaziar (comportamento desejado: 1 lead por vez na fila).

---

## Etapa 7 — Tabulação (operador) — ✅ IMPLEMENTADA (2026-05-28)

Grupo `/painel-agentes/dialer/*` com `AgentAuthMiddleware`. Agente identificado SEMPRE pela sessão (`data.id` + `data.extension`) — nunca por param. Fecha o ciclo "dialer trava → operador tabula → API destrava" iniciado pelo dialer Node (que manda DND + QueuePause + WS dialer-call).

**Implementado:** 6 models (`DialerCampaignAttendance`, `DialerCampaignAttendanceFieldValue`, `DialerCampaignDispositionHistory`, `DialerCampaignCallback`, `DialerCampaignCallAttempt`, `DialerCampaignDialQueue`). `DialerTabulationController` extende `AsteriskController` (para `delDnd` + `queueUnPauseMember` via trait). **Regra de domínio portada FIELMENTE do `TabulationService.js` do dialer Node** — toda em Eloquent, sem hop HTTP. Decisão: regra duplicada em PHP+Node é o trade-off escolhido (1 chamada simples vs hop HTTP + acoplamento + risco de dialer down).

**Field values DIGITADOS pelo operador vão para `dialer_campaign_attendance_field_values`** (vinculados à atendência), preservando o IMPORTADO em `dialer_campaign_field_values` separado. Cria 1 `attendance` por tabulação (UNIQUE `attempt_id` no banco = idempotência natural; 2ª chamada = 422).

| Método | Rota | Descrição |
|---|---|---|
| GET | `/painel-agentes/dialer/attempts/{attempt_id}/tabulation` | Monta tela: attempt + campanha + lead + fields (merged IMPORT+CUSTOM com `value` pré-preenchido) + dispositions ACTIVE. |
| POST | `/painel-agentes/dialer/attempts/{attempt_id}/tabulation` | Salva + destrava. Body: `{disposition_id, field_values:{key:value}, notes?, callback_at?}`. Aplica regra (SUCCESS/BLOCKED_LEAD/CALLBACK/BLOCKED_PHONE/FINAL/RETRY) em transação. Fora da transação: `delDnd(ext) + queueUnPauseMember(ext, null)`. |
| GET | `/painel-agentes/dialer/pending-tabulations` | Attempts do agente logado em `ANSWERED`/`FINISHED` sem `disposition_id`. Painel usa p/ forçar tabulação ao reabrir. |
| GET | `/painel-agentes/dialer/campaigns/{campaign_id}/dispositions` | Só a lista (cache do front; o `show()` já devolve junto). |

**Mapa de outcomes (igual ao TabulationService.js):**

- `is_success=1` → SUCCESS: lead `COMPLETED` + ponteiros de sucesso, phone vencedor `ANSWERED`, demais elegíveis do lead `SKIPPED`, fila `SKIPPED`.
- `blocks_lead=1` → BLOCKED_LEAD: lead `BLOCKED`, phones eligíveis `SKIPPED`, fila `CANCELED`.
- `requires_callback=1` → CALLBACK: cria `dialer_campaign_callbacks` (PENDING), lead `SCHEDULED` + `next_attempt_at = callback_at` (ou +1h default).
- `blocks_phone=1` → BLOCKED_PHONE: só o phone vira `BLOCKED + is_blocked=1`; lead segue `READY` p/ outros telefones.
- `is_final=1` (e nada acima) → FINAL: lead `COMPLETED` sem ponteiros de sucesso (encerrado sem fechar negócio).
- Nenhum dos flags → RETRY: lead volta a `READY` (libera para próxima tentativa/telefone).

**Sempre grava `dialer_campaign_disposition_history`** (auditoria imutável, append-only, sem `updated_at` no schema). Apenas `disposition_id` é gravado no `dialer_campaign_call_attempts` pelo PHP — restante do attempt é dono do dialer Node.

**Validado (2026-05-28) via PHP CLI** (controller invocado direto com FakeRequest/FakeResponse + override dos métodos AMI para não ligar pra ninguém): 9 cenários — show() → save(SUCCESS) → re-tabular (422 idempotência) → save(CALLBACK) → save(BLOCKED_PHONE) → show() outro agente (403) → pending → dispositions. Em cada save, AMI `delDnd(<ext>) + queueUnPause(member=<ext>,queue=null,reason=dialer-tabulation-done)` registrados como esperado. Estado de banco bate item-a-item com o que `TabulationService.js` produz.

**Gotchas implementados:**

- **AMI fora da transação** — `delDnd`+`queueUnPause` rodam DEPOIS do COMMIT; falha não derruba a tabulação (já persistida). Resumo `{dnd_removed, queue_unpaused, errors}` volta na response para o frontend decidir o que mostrar.
- **`queue=null` em `queueUnPauseMember`** = despausa em todas as filas (padrão do PAMI).
- **UNIQUE(attempt_id)** detectado via `\Illuminate\Database\QueryException` code `23000` → traduz para 422 humano. Antes, o controller já checa `$attempt->disposition_id` explicitamente (caminho feliz) — o catch é defesa contra race.
- **Validação de `field_values`**: chave desconhecida na campanha = 422; `is_required_on_tabulation` ausente/vazio = 422 antes de qualquer escrita.
- **Schema discovery**: a tabela `dialer_campaign_fields` usa `field_label` (não `label`) e `is_required_on_tabulation` (não `is_required`). Idem `is_visible_to_agent` / `is_editable_by_agent`.

**Pendências relacionadas (fora desta etapa):**

- Frontend (painel do agente) precisa consumir esses 4 endpoints. WS `dialer-call` já entrega o `attempt_id` para abrir a tela.
- Promoção `IMPORTED → READY` + criação inicial de `dialer_campaign_dial_queue` ainda não feita (decisão pendente: no processar do import vs num "ativar campanha" separado).
- Consumo de callbacks pelo dialer Node continua aguardando decisão de produto (automático preditivo vs assistido) — callbacks ficam acumulando como `PENDING` sem efeito colateral.

---

## Models Eloquent a criar (ez-call-api, todos `extends EzcallModel`)

`DialerCampaign`, `DialerCampaignSettings`, `DialerCampaignAgent`, `DialerCampaignDisposition`, `DialerCampaignField`, `DialerCampaignFieldValue`, `DialerCampaignList`, `DialerCampaignImport`, `DialerCampaignImportColumn`, `DialerCampaignImportError`, `DialerCampaignLead`, `DialerCampaignLeadPhone`, `DialerCampaignAttempt`, `DialerCampaignDispositionHistory`, `DialerCampaignAttendance`.

> Convenção de nome no banco: tabelas `dialer_campaign_*`. Os models no dialer (Node/Sequelize) e no api (PHP/Eloquent) leem as MESMAS tabelas — schema é dono das migrations do dialer; o api NÃO altera schema (só lê/escreve dados).

## Ordem de implementação (decidida)
1→2→3→4→5→6→7. Cada etapa depende das anteriores existirem. Etapas 1-6 = admin (`/dialer` + PermissionMiddleware('dialer')); etapa 7 = operador (`/painel-agentes/dialer` + AgentAuthMiddleware).
