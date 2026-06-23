# Integração `ez-call-api` ↔ `ez-call-dialer`

> Mapa de como as 2 aplicações se encontram para entregar o discador preditivo.
> Este doc cobre **fronteiras e contratos**. Para implementação interna ver:
> - [`DIALER_OVERVIEW.md`](DIALER_OVERVIEW.md) — visão didática do dialer Node.
> - [`DIALER_ADMIN_API_DESIGN.md`](DIALER_ADMIN_API_DESIGN.md) — etapas da API PHP.

## 1. Modelo mental

```
        ┌─────────────────────────┐               ┌──────────────────────────┐
        │     ez-call-api (PHP)   │               │    ez-call-dialer (Node) │
        │                          │               │                          │
        │   CADASTRO + INTENÇÃO   │ ←─ MySQL ──→ │        RUNTIME           │
        │   (o quê discar,         │               │   (o que está            │
        │    quem atende,          │               │    acontecendo agora)    │
        │    como tabular)         │               │                          │
        └─────────────────────────┘               └──────────────────────────┘
                  │                                          │
                  │            Redis pub/sub                 │
                  ├──── agent-event ────────────────────────►│
                  │     (login/pausa/lock do agente)         │
                  │                                          │
                  ◄──── dialer-call ────────────────────────┤
                        (chamada atendida → tela tabulação)
                        via ez-call-agent-ws
```

**Premissa:** PHP é dono do CADASTRO (campanhas, agentes, dispositions, leads, fields).
Node é dono do RUNTIME (fila de discagem, tentativas, transições, correlação Asterisk).

**Propriedade arquitetural notável:** `ez-call-api` **NUNCA** chama `ez-call-dialer`
via HTTP em produção. Acoplamento síncrono efetivo = **ZERO**. Toda integração
passa por MySQL (estado durável) e Redis pub/sub (eventos efêmeros).

## 2. Fronteira de propriedade — tabelas `dialer_campaign_*`

São 18 tabelas (ver schema em [[project-dialer-campaign-schema-phase1]]).
Quem escreve o quê:

| Tabela | PHP escreve | Node escreve |
|---|---|---|
| `dialer_campaigns` | tudo (CRUD admin) | — |
| `dialer_campaign_settings` | tudo (CRUD admin) | — |
| `dialer_campaign_agents` | tudo (vínculo agente↔campanha) | — |
| `dialer_campaign_dispositions` | tudo (CRUD tabulações; coluna `slug` derivada do nome) | — |
| `dialer_campaign_fields` | tudo (CRUD campos dinâmicos; identidade = `field_id`, sem `field_key`) | — |
| `dialer_campaign_field_values` | valor IMPORTADO (no processar; `source='MANUAL'` no lead avulso; referencia `field_id`) — Node não faz match estrito em `source` | — |
| `dialer_campaign_lists` | tudo (CRUD listas; 1 import = 1 lista **ou** lista criada manualmente sem import p/ lead avulso); coluna `archived_at DATETIME(3) NULL` (soft-delete, migration `0009`); hard-delete topológico (`call_attempts=0`) apaga ramo inteiro em transação | — |
| `dialer_campaign_imports` | tudo + `activated_at`/`activated_by` | — |
| `dialer_campaign_import_columns` | tudo (mapeamento upload via `mapped_field_id` FK) | — |
| `dialer_campaign_import_errors` | tudo (worker `dialer:process-imports`) | — |
| `dialer_campaign_leads` | criação (IMPORTED via import) **ou criação direta como READY** (lead avulso manual — `DialerCampaignLeadController::create`, status READY, `import_id NULL`) + ativação em lote (IMPORTED→READY) | transições (DIALING, IN_ATTENDANCE, BLOCKED, INVALID, SCHEDULED, COMPLETED) |
| `dialer_campaign_lead_phones` | criação (no processar) | status ANSWERED/SKIPPED/BLOCKED |
| `dialer_campaign_dial_queue` | — | **TUDO** (criado pelo refill, status evolui no tick) |
| `dialer_campaign_call_attempts` | **só `disposition_id`** ⚠️ | **resto** (status, action_id, uniqueid, linkedid, ringing_at, answered_at, ended_at, talk_seconds, failure_reason) |
| `dialer_campaign_attendances` | tudo (tabulação) | — |
| `dialer_campaign_attendance_field_values` | tudo (tabulação) | — |
| `dialer_campaign_disposition_history` | tudo (tabulação, append-only) | — |
| `dialer_campaign_callbacks` | criação na tabulação (PENDING) | **NADA HOJE** (ver §6 pendências) |
| `dialer_migrations` | — | tudo (umzug, controle de migrations) |

**Regra de ouro:** Se a fronteira ficar em dúvida ao implementar feature nova,
o teste é "isso é cadastro/intenção ou runtime?" — cadastro vai pra PHP, runtime
vai pro Node. O único caso que escapa do split limpo é `call_attempts`: PHP
toca **apenas** `disposition_id` (linha 225 de `DialerTabulationController::save`);
qualquer outra coluna é território do Node. Não estender `$fillable` do model
`DialerCampaignCallAttempt` no PHP sem revisar.

## 3. Canais de comunicação cruzada

### 3.1 MySQL (estado durável, bidirecional)

Ambos os serviços conectam no mesmo `ez-call-mysql:3306`, base `ezcall`. Sem
FK física entre `dialer_campaign_*` e tabelas existentes (`projects`/`agents`);
só FK lógica. Detalhes do schema em [[project-dialer-campaign-schema-phase1]].

### 3.2 Redis pub/sub `agent-event` (PHP → Node)

Sentido: PHP publica, Node assina. Mantém o `AgentStateService` do Node
sincronizado em tempo real com login/pausa/lock dos agentes.

Subjects: `agent-login`, `agent-logout`, `agent-pause`, `agent-unpause`,
`agent-login-locked`, `agent-login-unlocked`, `agent-pause-locked`,
`agent-pause-unlocked`.

Quem publica no PHP: [`Controller::sendAgentEvent($subject, $content)`](../../ez-call-api/App/Controller/Controller.php) — usado em `EventController::login/logout/pause/unpause/unlock` e em outros pontos.

Quem assina no Node: [`AgentEventListener.js`](../src/listeners/AgentEventListener.js) → atualiza `AgentStateService`.

Detalhe importante: este canal é **efêmero** (pub/sub Redis não persiste). Se o
Node reiniciar, perde eventos durante o downtime. Mitigação: na partida, o Node
faz SCAN das chaves `app:Event:Agent:*` (persistentes) para reidratar o estado.

### 3.3 Redis chaves `app:Event:Agent:*` (PHP grava, Node lê no boot)

Espelham o canal acima, mas como chaves persistentes. Quem grava: `ez-call-api`
(diretamente) + `ez-call-cache-generate` (cron). Padrão: `app:Event:Agent:<tipo>:<extension>`,
onde `<tipo>` ∈ {`login`, `pause`, `login-locked`, `pause-locked`}.

Node lê via `RedisClient.scanKeys()` (SCAN, nunca KEYS) na hidratação inicial
do `AgentStateService`. Detalhe em [[reference-dialer-redis-keys]].

### 3.4 Redis pub/sub `dialer-call` (Node → operador)

Sentido reverso: **único canal onde o Node é publisher.** Disparo: quando o
`CallTracker` transita uma chamada para `ANSWERED` (agente atendeu), o
`DialerService.js:392` publica:

```json
{
  "extension": "<ramal>",
  "content": {
    "extension": "<ramal>",
    "attemptId": "<call_attempts.id>",
    "leadId": "<dialer_campaign_leads.id>",
    "campaignId": "<dialer_campaigns.id>",
    "campaignName": "<nome>",
    "phoneNumber": "<número>",
    "lead": { "id": "...", "name": "...", "externalReference": "..." }
  }
}
```

Quem consome: `ez-call-agent-ws` (Node, serviço separado). Faz passthrough do
`content` como `subject: "dialer-call"` no WS do ramal correspondente. O
frontend (`useAgentSocket`) recebe e dispara a tela de tabulação com o
`attempt_id` em mãos.

**Não confundir com o canal `agent-event`** — `dialer-call` é dedicado ao
discador, `agent-event` é genérico do call center.

Detalhe em [[operator-panel-ws]] (lista de 16 subjects do agent-ws).

### 3.5 Redis chave `dialer:debug:snapshot` (Node grava, PHP lê)

Sentido: Node escreve, PHP lê. O `SnapshotPublisher` do dialer escreve no fim
de cada tick (TTL 30s) um JSON com estado completo (campanhas, agentes,
chamadas ativas, pacing).

Consumidores:
- `bin/monitor` (CLI blessed) — desenvolvimento.
- `DialerDashboardController` + `DialerCampaignController::overview` (PHP) —
  produção, dashboard admin lê via Predis direto e mistura com KPIs SQL.

**Padrão importante para PHP:** usar Predis direto (NÃO `RedisService`), pois
`RedisService` injeta prefixo `app:` automático e a chave do dialer **não**
tem prefixo. Detalhe em [[project-dialer-escopo-b-concluido]].

Se a chave expira (dialer offline), PHP devolve `snapshotAvailable: false` —
fail honestly. KPIs SQL continuam funcionando.

### 3.6 HTTP `/call/*` no dialer Node (manual, não usado em prod)

Endpoints `/call/extension`, `/call/queue`, `/call/hangup` do dialer existem
como espelho do `AgentPanelController::makeCall/makeCallByQueue/hangupCall` do
PHP. **Em produção a API PHP não chama estes endpoints.** Servem para
disparo manual via `curl` (debug/teste) e ficam disponíveis caso uma
integração futura precise originar chamadas pelo dialer.

Doc do contrato em [[reference-call-originator-service]].

### 3.7 HTTP `POST /attempts/:id/disposition` no dialer Node (back-channel)

Existe (`src/http/routes/tabulation.js` chama `TabulationService.js`) e é o
**path original** da tabulação (decisão pré-2026-05-28). Após análise de
acoplamento, foi decidido que a API PHP **duplicaria a regra em Eloquent**
(ver [[project-dialer-tabulation-api-contract]]) para evitar hop síncrono
PHP→Node + risco de operador travado se dialer caísse.

Estado atual: o frontend chama o **PHP** (`POST /painel-agentes/dialer/attempts/{id}/tabulation`).
O endpoint Node permanece operacional como back-channel para testes e
cenários de degradação. **Regra duplicada** — qualquer mudança na lógica de
disposition precisa ser refletida nos 2 lugares:

- `ez-call-api/App/Controller/DialerTabulationController.php` (PHP, produção).
- `ez-call-dialer/src/services/TabulationService.js` (Node, back-channel).

## 4. Jornada longitudinal (do cadastro ao callback)

```
ADMIN (frontend /dialer/*, backend ez-call-api PHP)
  [1] POST /dialer/campaigns           cria campanha + settings (1:1)
  [2] PUT  /dialer/campaigns/{id}/agents/    vincula agentes
  [3] CRUD /dialer/campaigns/{id}/dispositions    cadastra tabulações
  [4] CRUD /dialer/campaigns/{id}/fields    cadastra campos do atendimento
  [5a] POST /dialer/uploads             sobe o CSV temp (sem banco)
  [5b] POST /dialer/campaigns/{id}/imports   finaliza: 1 transação cria
           lista + import + import_columns (mapped_field_id) → import QUEUED
           (1 import = 1 lista). Endpoints antigos por-lista/mapping/process REMOVIDOS.
       └─→ worker CLI `dialer:process-imports` (PHP long-running) — inalterado
           cria dialer_campaign_leads (IMPORTED) + lead_phones + field_values (por field_id)
  [5c] DELETE /dialer/campaigns/{id}/lists/{list_id}
           hard-delete topológico (só quando call_attempts=0); transação apaga:
           dial_queue → callbacks → field_values → lead_phones → leads
             → import_errors → import_columns → imports → list
  [5d] PATCH /dialer/campaigns/{id}/lists/{list_id}/archive
           soft-delete: grava archived_at=NOW(); mailing some das queries do dialer
  [5e] PATCH /dialer/campaigns/{id}/lists/{list_id}/restore
           reverte archived_at=NULL; não há re-disponibilização automática no Node
  [5f] POST /dialer/campaigns/{id}/leads      DialerCampaignLeadController::create
           cria lead MANUAL: lista existente OU lista nova criada na hora (sem import).
           Lead nasce com status=READY, import_id=NULL, field_values source='MANUAL'.
           Telefone normalizado pelo PhoneNormalizer (10-13 dígitos — mesma regra do import).
           → Discado de forma IDÊNTICA ao lead de import ativado: o refill do Node
             seleciona por `status='READY' AND queued_at IS NULL` (sem predicado em import_id).
             O Node NÃO muda com esta feature.
  [6.5] POST /dialer/imports/{id}/activate    LeadActivationService
        UPDATE leads IMPORTED→READY (batch) + marca import.activated_at
        — invisível ao dialer; sem notificação. Latência inerente até 5s.
            │
            ▼ (no próximo tick do dialer Node)

DIALER (ez-call-dialer Node, tick cada 5s)
  step 01 fetchActiveCampaigns
  step 02 fetchQueueState (AMI QueueStatus + atualiza roster)
  step 03 calcAvailability (AgentStateService + roster)
  step 04 calcToDial (pacing)
  step 04b refillDialQueue
        SE dial_queue.pending < LOW:
          enche com 1 phone prioritário por lead READY + queued_at IS NULL
          até HIGH. Lead sem phone elegível → INVALID.
  step 05 pickNumbers (claim FOR UPDATE SKIP LOCKED)
  step 06 markAsDialing (PENDING→RESERVED + lead DIALING)
  step 07 originate
        CallOriginatorService.callQueue → Asterisk Originate
        Channel: Local/<num>@EZSOFT, context: from-internal
        CallerID: "<num>" (LIMPO) + Variable: CDR(userfield)=DISC  ⚠️ regra do CDR (2026-06-17)
        + write-ahead em call_attempts + register no CallTracker
  step 08 trackPending
            │
            ▼ (ami-events publica em stream:call:events)

DIALER reage aos eventos AMI (consumer group dialer-cg)
  OriginateResponse        → uniqueid em call_attempts
  Newchannel               → linkedid
  DialBegin (perna agente) → RINGING + dial_queue DIALING
  BridgeEnter/AgentConnect → ANSWERED + lead IN_ATTENDANCE
                             + dial_queue ANSWERED + lead_phones ANSWERED
                             + PUBLISH Redis dialer-call ◄── único PUB do Node
  Hangup root              → FINISHED + talk_seconds + dial_queue COMPLETED
  Falha NO_ANSWER/BUSY/...  → dial_queue FAILED + lead READY
                             → onAttemptFailed → PhonePromotionService
                                promove próximo phone OU re-enfileira (retry)
  QueueCallerAbandon       → ABANDONED (KPI de qualidade)
            │
            ▼ (Node→agent-ws→frontend, agente vê tela)

OPERADOR (frontend /painel-agentes/dialer/*, backend ez-call-api PHP)
  WS recebe dialer-call com attempt_id
  GET /painel-agentes/dialer/attempts/{id}/tabulation
       monta tela: attempt + campaign + lead + fields (com valor importado)
       + dispositions
  Operador preenche campos + escolhe disposition
  POST /painel-agentes/dialer/attempts/{id}/tabulation
       body: { disposition_id, field_values: { <field_id>: valor } }  (keyado por field_id)
       transação Eloquent:
         attempt.disposition_id = X
         attendance + attendance_field_values (por field_id)
         disposition_history (append-only)
         Aplica regra por flag da disposition:
           is_success      → SUCCESS  → lead COMPLETED + skip phones/queue
           blocks_lead     → BLOCKED  → lead BLOCKED + cancel queue
           requires_callback → CALLBACK → callback PENDING + lead SCHEDULED
           blocks_phone    → BLOCKED_PHONE → phone BLOCKED + lead READY
           is_final        → FINAL    → lead COMPLETED (sem sucesso)
           nenhum          → RETRY    → lead READY
       FORA da transação:
         AMI delDnd(ext) + queueUnPauseMember(ext, null)  (destrava operador)
            │
            ▼ (decisão pendente — ver §6)

CALLBACK VENCIDO (scheduled_at <= NOW)
  ⏸️ Nada consome hoje. Acumula como PENDING sem efeito.
```

## 5. Invariantes da fronteira

### 5.1 `call_attempts` é co-escrita controlada
PHP toca **somente** `disposition_id`. Qualquer outra coluna é do Node. Esta
regra é frágil: depende de não estender `$fillable` do model PHP por acidente.
Se precisar mudar, abrir discussão antes.

### 5.2 Ativação é latente (até ~5s) — exceto lead avulso

PHP faz UPDATE batch `leads IMPORTED→READY` no `LeadActivationService` e **não
notifica o Node**. O dialer descobre quando o `QueueRefillService` (step 04b)
faz o próximo SELECT. Para a maioria dos casos é aceitável; para um botão
"discar agora", não.

**Exceção — lead avulso (`POST .../leads`):** o lead já nasce como READY
diretamente (sem passar por IMPORTED), então a latência de ativação não se aplica.
O Node o descobre no próximo tick igualmente (até ~5s), mas sem necessidade de um
passo de ativação separado.

### 5.3 Regra de tabulação duplicada (PHP+Node)
A lógica de outcomes (`SUCCESS/BLOCKED_LEAD/CALLBACK/...`) vive nos 2 lugares:
- PHP: `DialerTabulationController.php` (produção).
- Node: `TabulationService.js` (back-channel).

Mudanças DEVEM ser refletidas nos 2. Lista canônica de transições em
[[project-dialer-tabulation-api-contract]]. Ambos os lados decidem o outcome
pelas **flags** da disposition (`is_success`, `blocks_lead`, `requires_callback`,
`blocks_phone`, `is_final`) — a coluna `slug` (derivada do nome no PHP) é só
rótulo; o Node não a lê.

### 5.4 Wrap-up = pausa (não tem wrap-up nativo no Asterisk)
"Tabulação" no v2 é uma **pausa** que o agente inicia/encerra. Limite via
`pauses.limit + pauses.tolerance`; se esquecer, o LOCKED já acontece. Dialer
não precisa de timer próprio.

### 5.5 Marcação do dialer via `CDR(userfield)` é obrigatória em qualquer Originate de fila (ATUALIZADO 2026-06-17)

Toda chamada de fila do dialer deve sair com **CallerID limpo** (só o número) +
**`Variable: CDR(userfield)=DISC`** no Originate, para que `cdr.userfield='DISC'`
(perna-raiz) e os relatórios filtrem corretamente via `userfield='DISC'` (dual com
`src LIKE 'DISC\_%'` durante a transição, p/ histórico). **ANTES** o marcador ia no
CallerID (`"<number> <DISC_<campaignId>>"` → `cdr.src=DISC_*`), o que poluía o `src`,
aparecia no softphone e quebrava a rediscagem manual. O único lugar onde isso é montado é
`CallOriginatorService.callQueue` (centro de verdade — usado pelo step 07 da
pipeline e pelas rotas HTTP `/call/queue`). Design: `docs/superpowers/specs/2026-06-17-dialer-userfield-marker-design.md`.

**Nunca montar Originate fora desse serviço** — quebra o relatório
silenciosamente. Detalhe em [[reference-call-originator-service]] e
[[reference-dialer-cdr-convention]].

### 5.6 Dialer Node tem 1 só PUB no Redis (`dialer-call`)
É o **único canal** onde o Node publica. Todos os outros canais ele só assina
(`agent-event`, `ezcall:call:completed`). Detalhe em [[reference-dialer-redis-keys]].

### 5.7 Sem hop HTTP entre as 2 aplicações em produção
PHP NUNCA chama `http://ez-call-dialer:3030/...` em produção. Tudo passa por
MySQL + Redis. Esta é uma propriedade arquitetural valiosa — preservar.

## 6. Pendências cruzadas (atravessam as 2 aplicações)

### 6.1 🔴 Bug fantasma da chamada-muda
Agente atende ramal e cai em mudo; sistema marca FINISHED (falso atendimento).
Causa: dialplan EZSOFT entra na fila ANTES de confirmar o cliente — corrida
cliente×agente. **Sem solução viável hoje.** Decisão entre fix no dialplan
(connect-on-answer) vs paliativo no dialer aguarda. Detalhe em
[[project-dialer-phantom-call-bug]].

### 6.2 ⏸️ Consumo de callbacks (decisão de produto)
`TabulationService` cria callbacks `PENDING` em `dialer_campaign_callbacks`
quando o agente escolhe disposition com `requires_callback`. Mas **nada
consome** quando `scheduled_at` vence. Hipótese provável (não confirmada):
modelo **assistido** (callbacks aparecem em lista para o agente clicar e
ligar; sem disparo autônomo). Não implementar nada nos 2 sistemas antes da
definição — escolher errado é retrabalho.

### 6.3 ⚠️ Inconsistência `is_required` no `DialerTabulationController.php`
- GET (`show()`, linha 91) lê `is_required_on_tabulation` ✓ (flag do schema).
- POST (`save()`, linha 178) lê `is_required` ✗ (coluna não documentada).

Um dos dois está errado. Bug latente ou schema-evolution não documentado.
Verificar antes de mexer nesse fluxo.

## 7. Changelog de contrato

### 2026-06-03 — Excluir/arquivar mailing + lead avulso manual

- **Migration `0009-lists-archived-at.sql`:** `dialer_campaign_lists` ganhou `archived_at DATETIME(3) NULL` (índice `idx_dialer_lists_archived`). Soft-delete do mailing.
- **Novos endpoints PHP (proprietário — mailing):** `DELETE /dialer/campaigns/{id}/lists/{list_id}` (hard-delete topológico quando `call_attempts=0`; transação: `dial_queue→callbacks→field_values→lead_phones→leads→import_errors→import_columns→imports→list`), `PATCH .../archive` (soft-delete), `PATCH .../restore`.
- **Novo endpoint PHP — lead avulso:** `POST /dialer/campaigns/{id}/leads` (`DialerCampaignLeadController::create`). Cria lead com `status=READY, import_id=NULL`; lista pode ser existente ou nova (criada no ato, sem import). `field_values` gravados com `source='MANUAL'`. Telefone normalizado pelo `PhoneNormalizer` (10–13 dígitos). Lista sem import passa a ser um caso válido — a premissa "1 import = 1 lista" não é mais universal.
- **Dialer Node inalterado:** o refill seleciona `status='READY' AND queued_at IS NULL` sem predicado em `import_id` — lead avulso é discado de forma idêntica ao lead de import ativado. Nenhum novo canal Redis nem evento cruzado.

### 2026-06-02 — field_id, slug, criação unificada de mailing

- **Tabulação:** payload de campos dinâmicos indexado por `field_id` (migration `0008` removeu `field_key`).
- **Dispositions:** coluna `action` → `slug VARCHAR(150)` (migration `0007`). Node não lê — só consome flags.
- **Mailing:** `POST /dialer/uploads` + `POST /dialer/campaigns/{id}/imports` substituem endpoints anteriores por-lista. Node continua lendo só `dial_queue`.

## 8. Referências

### Memórias relevantes (rápidas)
- [[reference-api-dialer-integration]] — índice rápido deste doc.
- [[reference-dialer-redis-keys]] — chaves e canais Redis.
- [[reference-dialer-cdr-convention]] — marcação do dialer no CDR via `userfield='DISC'` (era `DISC_<campaign_id>` no `src`; migrado 2026-06-17).
- [[reference-call-originator-service]] — centro de verdade do Originate.
- [[reference-dialer-pipeline]] — arquitetura do dialer Node.
- [[project-dialer-campaign-schema-phase1]] — 18 tabelas + schema.
- [[project-dialer-admin-api-etapas]] — etapas 1-7 + 6.5 da API PHP.
- [[project-dialer-etapa65-activation-refill]] — ativação + refill streaming.
- [[project-dialer-tabulation-api-contract]] — contrato da tabulação.
- [[project-dialer-escopo-b-concluido]] — dashboards admin (overview ao vivo).
- [[project-dialer-phantom-call-bug]] — bug fantasma (não resolvido).
- [[operator-panel-ws]] — `ez-call-agent-ws` e os 16 subjects do painel.
- [[project-dialer-roadmap-fases]] — fases passadas e futuras.

### Docs canônicos
- [`DIALER_OVERVIEW.md`](DIALER_OVERVIEW.md) — overview didático do dialer Node.
- [`DIALER_ADMIN_API_DESIGN.md`](DIALER_ADMIN_API_DESIGN.md) — 7 etapas da API PHP, rotas e decisões.
- [`../../ez-call-api/CLAUDE.md`](../../ez-call-api/CLAUDE.md) — rotas e models da API (grupos `/dialer` e `/painel-agentes/dialer`).
- [`../CLAUDE.md`](../CLAUDE.md) — overview do dialer Node + pipeline + observador.
