# ez-call-dialer — Overview do Discador Preditivo

> Documento didático: explica **o que é**, **como as tabelas se relacionam**, **como o serviço é montado e executado**, e **o que esperar de cada execução**. Para detalhes de operação (rodar, monitorar, AMI, Redis) veja o [`CLAUDE.md`](../CLAUDE.md). Para o roadmap de fases veja a seção final.

---

## 1. O que o serviço faz (em uma frase)

O `ez-call-dialer` lê uma **fila de discagem** (`dialer_campaign_dial_queue`), decide **quantas** chamadas disparar agora (sem abandonar cliente) e **quais** números discar (reservando-os de forma segura), origina as chamadas no Asterisk via AMI, acompanha cada tentativa do "ORIGINOU" ao "FINALIZOU", e registra o resultado da **tabulação** do agente.

Pense nele como um **motor que conecta dois mundos**:

```
   CAMPANHA (dados: quem ligar)          AGENTES (capacidade: quem atende)
            │                                      │
            └──────────────►  DISCADOR  ◄──────────┘
                                │
                         Asterisk (AMI)
                                │
                          chamada real
```

A regra de ouro: **só discar quando há agente livre para atender**. Discar a mais = cliente atende e ouve silêncio (abandono). Discar a menos = agente ocioso. O discador equilibra isso a cada 5 segundos.

---

## 2. As tabelas e como se relacionam

São **18 tabelas** com prefixo `dialer_campaign_*`. Elas se organizam em 6 grupos. O diagrama abaixo mostra as relações (→ = "aponta para / pertence a"):

```
                          ┌─────────────────┐
                          │ dialer_campaigns │  (a campanha: projeto, fila, status)
                          └────────┬─────────┘
        ┌──────────────────┬───────┼────────────┬──────────────────┐
        ▼                  ▼       ▼            ▼                  ▼
 ┌──────────────┐  ┌──────────┐ ┌──────────┐ ┌─────────────┐ ┌──────────────┐
 │   settings   │  │  agents  │ │  lists   │ │ dispositions│ │    fields    │
 │  (1:1 config │  │ (quem    │ │ (mailing)│ │ (tabulações │ │  (campos     │
 │   discador)  │  │  atende) │ │          │ │  possíveis) │ │  dinâmicos)  │
 └──────────────┘  └──────────┘ └────┬─────┘ └─────────────┘ └──────────────┘
                                     │
                          ┌──────────▼──────────┐
                          │       imports        │  (rastreio da importação CSV)
                          │  + import_columns    │
                          │  + import_errors     │
                          └──────────┬───────────┘
                                     ▼
                          ┌──────────────────┐
                          │      leads        │  (o CONTATO operacional da campanha)
                          └────────┬──────────┘
                                   │ 1:N
                          ┌────────▼──────────┐
                          │   lead_phones      │  (N telefones por lead, com prioridade)
                          └────────┬──────────┘
                                   │
        ┌──────────────────────────┼───────────────────────────┐
        ▼                          ▼                            ▼
 ┌──────────────┐        ┌──────────────────┐        ┌──────────────────┐
 │  dial_queue  │───────►│  call_attempts    │───────►│   attendances     │
 │ (a FILA que o│        │ (cada tentativa   │        │ (entrega ao agente│
 │  motor lê)   │        │  de discagem)     │        │  + tabulação)     │
 └──────┬───────┘        └────────┬──────────┘        └────────┬─────────┘
        │                         │                            │
        ▼                         ▼                            ▼
 ┌──────────────┐        ┌──────────────────┐        ┌────────────────────────┐
 │  callbacks   │        │disposition_history│        │attendance_field_values │
 │ (rechamadas) │        │  (auditoria)      │        │ (respostas do agente)  │
 └──────────────┘        └──────────────────┘        └────────────────────────┘
```

### Tabela por tabela (o essencial)

| Grupo | Tabela | Para que serve | Status na Fase 1 |
|---|---|---|---|
| **Campanha** | `dialer_campaigns` | Cadastro da campanha: `project_id`, `queue_name`, `status` (DRAFT/ACTIVE/PAUSED/...) | ✅ model + uso |
| | `dialer_campaign_settings` | Config 1:1 do discador: `dialer_type`, `aggressiveness_level`, `max_attempts_per_phone`, `wrapup_time_seconds`, prioridades | ✅ model + uso |
| **Atendentes** | `dialer_campaign_agents` | Quais agentes (`agent_id` → `agents.id`) operam a campanha + `extension` | ✅ model |
| **Mailing** | `dialer_campaign_lists` | Listas/mailings da campanha. Pode existir **sem import**: o modal "Novo lead" cria a lista na hora (só informando o nome) sem precisar de upload CSV. Quando há importação, o fluxo é 1 import = 1 lista (nada persiste até o fim — upload temporário + finalize atômico). `archived_at DATETIME(3)` = soft-delete: mailing arquivado some da listagem mas preserva dados e auditoria; hard-delete só quando nunca discou | ⏳ tabela só (fase importação) |
| | `dialer_campaign_imports` | Rastreio de cada importação CSV (mapeamento, contadores) | ⏳ tabela só |
| | `dialer_campaign_import_columns` | Mapa coluna-do-CSV → campo (NAME/PHONE/CUSTOM via `mapped_field_id` → `fields.field_id`) | ⏳ tabela só |
| | `dialer_campaign_import_errors` | Linhas rejeitadas na importação (telefone inválido, etc.) | ⏳ tabela só |
| **Leads** | `dialer_campaign_leads` | O **contato operacional** (NÃO é CRM global). Tem ponteiros de sucesso e contadores. Pode ser criado **manualmente** (`POST /dialer/campaigns/{id}/leads`) — nasce com `status='READY'` e `import_id` NULL — além da importação CSV via worker. | ✅ model + uso |
| | `dialer_campaign_lead_phones` | **N telefones por lead**, com `priority_order` e `status`. Um lead nunca disca 2 ao mesmo tempo. | ✅ model + uso |
| **Campos dinâmicos** | `dialer_campaign_fields` | Campos exibidos/editáveis pelo agente (Cidade, Observação...). Identidade = `field_id` (PK); não há mais `field_key` | ⏳ tabela só |
| | `dialer_campaign_field_values` | Valor de cada campo por lead — referencia por `field_id`. Coluna `source`: `IMPORT` (importação CSV) ou `MANUAL` (criação avulsa de lead) | ⏳ tabela só |
| **Tabulação** | `dialer_campaign_dispositions` | Qualificações possíveis (Sucesso/Callback/Não atende...). O comportamento é regido pelas flags `is_success`, `blocks_lead`, etc.; `slug` (kebab sem acento, derivado do `name`, invisível ao usuário) é só a chave de agrupamento | ✅ model + uso |
| | `dialer_campaign_disposition_history` | Auditoria: cada tabulação aplicada (quem/quando) — nunca deletada | ✅ model + uso |
| **Execução** | `dialer_campaign_dial_queue` | **A FILA que o motor consome.** 1 linha por (lead, telefone). Estados PENDING→RESERVED→DIALING→... | ✅ model + uso |
| | `dialer_campaign_call_attempts` | **Cada tentativa de discagem.** Guarda action_id/uniqueid/linkedid + timestamps + resultado | ✅ model + uso |
| **Atendimento** | `dialer_campaign_attendances` | Entrega da chamada ao agente + ciclo de atendimento/tabulação | ⏳ tabela só |
| | `dialer_campaign_attendance_field_values` | Valores que o agente preencheu na tabulação | ⏳ tabela só |
| **Retorno** | `dialer_campaign_callbacks` | Rechamadas agendadas (disposition com `requires_callback`) | ✅ model + criação; consumo ⏸️ |

> **Por que `dial_queue` é separada dos leads/telefones?** O motor consome **exclusivamente** a fila — ele nunca monta a lista de discagem a partir do mailing. Isso desacopla "quem ligar" (leads) de "o que discar agora" (fila), permite priorizar (callbacks furam a fila) e dá um ponto único de reserva transacional.

### Convenções de schema (importantes)

- **PKs** `BIGINT UNSIGNED`; mas `project_id`/`agent_id` são `INT` (casam com `projects.id`/`agents.id` do EzCall — **sem FK física**, só lógica).
- **Timestamps** geridos pelo banco (`DEFAULT CURRENT_TIMESTAMP(3)`); models usam `timestamps:false`.
- Coluna gerada `dial_queue.callback_key = COALESCE(callback_id,0)` participa do UNIQUE que impede item-regular duplicado.

---

## 3. Como o serviço é montado (boot)

Quando o dialer sobe (`DialerService.start()`), a ordem importa:

```
1. MySQL conecta (fail-fast)
2. Migrations (umzug) → garante as 18 tabelas dialer_campaign_*
3. Redis conecta (3 clients: data / streamRead / subscriber)
4. CallTracker + AgentStateService (estado em memória; hidrata do Redis)
5. AMI conecta (filtra eventos por ActionID dialer-*)
6. Listeners: StreamListener (eventos AMI) + CompletedListener + AgentEventListener
7. Repositórios reais: CampaignRepository, DialQueueRepository, CallAttemptRepository
   └─ recoverExpiredReservations() global (libera reservas órfãs de um crash anterior)
   └─ liga hooks CallTracker → persistência (uniqueid/linkedid + transições de estado)
8. Pipeline (8 steps) + Scheduler (Bull: 1 tick a cada 5s, concurrency 1)
9. HTTP API (/call/*, /attempts/:id/disposition, /health)
```

As **peças de domínio** e como conversam:

```
  CampaignRepository ──── campanhas ACTIVE (status é o gate único)
  DialQueueRepository ─── claim transacional (FOR UPDATE SKIP LOCKED) + reservas vencidas
  CallAttemptRepository ─ cria attempt + transições de estado (attempt/fila/lead)
  TabulationService ───── aplica disposition (regra de sucesso/bloqueio/callback)

  QueueService ────────── lê QueueStatus do Asterisk (contadores da fila)
  QueueRosterService ──── mapa fila→ramais (quem é membro da fila 100)
  AgentStateService ───── estado de cada ramal (IDLE/PAUSED/LOCKED) em tempo real
  AgentAvailabilityService ─ cruza roster ∩ estado → "quantos agentes disponíveis"
  PacingService ───────── fórmula: quantas chamadas disparar agora
  PendingDialsTracker ─── chamadas já disparadas mas que não chegaram à fila ainda
  CallTracker ─────────── máquina de estado de cada chamada nossa (via eventos AMI)
```

---

## 4. Como o serviço é executado (o TICK, passo a passo)

A cada **5 segundos**, o `DialerPipeline.runTick()` executa 8 steps. Para cada campanha ativa:

```
TICK #N
│
├─ step 01  fetchCampaigns         → campanhas ACTIVE (status é o gate único)
│
└─ para cada campanha:
   ├─ step 02  fetchQueueState     → QueueStatus do Asterisk (contadores da fila)
   │                                 + alimenta o roster (fila → ramais)
   ├─ step 03  calcAvailability    → quantos agentes DISPONÍVEIS (roster ∩ estado IDLE)
   ├─ step 04  calcToDial          → PACING: quantas chamadas disparar (ver fórmula abaixo)
   ├─ step 05  pickNumbers(toDial) → CLAIM: reserva até `toDial` itens da fila
   │                                 (FOR UPDATE SKIP LOCKED, 1 telefone por lead)
   ├─ step 06  markAsDialing       → (informativo; transição real ocorre no 07)
   ├─ step 07  originate           → para cada item: cria attempt + Originate no Asterisk
   └─ step 08  trackPending        → registra os disparos no PendingDialsTracker
```

### A fórmula do pacing (step 04) — o "cérebro"

```
effectiveLoad = waiting + pendingDials
deficit       = available - effectiveLoad
toDial        = max(0, ceil(deficit × aggressiveness))
```

- `available` = agentes prontos (logados na fila E sem pausa E livres)
- `waiting` = clientes já esperando na fila
- `pendingDials` = chamadas que JÁ disparamos mas ainda não chegaram à fila
- `aggressiveness` = 1.0 (power dialer 1:1). >1.0 seria preditivo (fase futura)

**Por que subtrair `pendingDials`:** se já mandamos discar 1 número no tick anterior e ele ainda não atendeu, esse número "ocupa" um slot de agente futuro. Sem contar isso, o próximo tick disparariam chamadas em excesso → abandono. Esse é o anti-abandono honesto.

### O claim (step 05) — reserva segura

O `DialQueueRepository.claim(campaign, max)`:

1. `recoverExpiredReservations()` — devolve a PENDING o que ficou preso (crash anterior).
2. `SELECT ... FOR UPDATE SKIP LOCKED` — trava as linhas elegíveis (outro worker ignora as travadas).
   Elegível = fila PENDING + `available_at <= NOW()` + `attempts_count < max_attempts` + lead READY + telefone válido/não-bloqueado + **sem outro item RESERVED/DIALING do mesmo lead**.
3. Dedup por lead (1 telefone por lead neste batch), respeitando `priority DESC, priority_order ASC`.
4. `UPDATE ... status=RESERVED` nos escolhidos, dentro da mesma transação.

### Originate (step 07) — dispara e registra

```
DRY_RUN=true  → só loga (não liga, não persiste). Para depurar a fórmula sem incomodar ninguém.
DRY_RUN=false → write-ahead:
   1. cria o attempt (status ORIGINATED) + move fila/lead/telefone para DIALING  ← grava ANTES
   2. dispara Action: Originate no Asterisk:
        Channel: Local/<number>@EZSOFT
        Context: ext-queues
        Exten:   <queueName>     (a chamada cai na fila → agente livre atende)
   3. quando a OriginateResponse chega, grava uniqueid/linkedid no attempt
```

---

## 5. O ciclo de vida de uma chamada (estados)

À medida que os eventos AMI chegam (via Redis Stream do `ez-call-ami-events`), o `CallTracker` traduz cada um em transições que são **persistidas no banco**:

```
EVENTO AMI            attempt.status    dial_queue.status   lead.status
──────────────────────────────────────────────────────────────────────
(claim)               —                 RESERVED            (DIALING via createAttempt)
Originate disparado   ORIGINATED         DIALING             DIALING
DialBegin             RINGING            DIALING             DIALING
BridgeEnter/Connect   ANSWERED           ANSWERED            IN_ATTENDANCE
Hangup (atendeu)      FINISHED           COMPLETED           IN_ATTENDANCE ¹
─── ou caminho de falha ───
DialEnd NOANSWER/BUSY NO_ANSWER/BUSY     FAILED              READY ²
```

¹ O lead vira `COMPLETED` só na **tabulação de sucesso** (não no hangup).
² `READY` libera o lead para o próximo telefone — é o que faz o **fallback multi-telefone** funcionar.

> **URA (broadcast, sem agente):** a tabela acima é o fluxo de **fila** (Preditivo/Automático). A URA não tem perna de agente → o "atendeu" vem do canal raiz ir a **`Newstate=Up`** (não há `BridgeEnter`/`AgentConnect`); atendida→`Hangup`→`FINISHED`/`COMPLETED`/lead **`COMPLETED`** (sem tabulação); sem Up→`NO_ANSWER`→`FAILED`→retry. Detalhe em `CLAUDE.md` ("URA — ciclo de vida") + spec `docs/superpowers/specs/2026-06-03-ura-call-lifecycle-design.md`.

### Os 3 tipos de "não deu certo" (distintos!)

O caminho de falha não é único — o discador distingue **três motivos** diferentes, todos resultando em fila `FAILED` + lead `READY` (retenta), mas com **semântica registrada** distinta (importante para relatórios de qualidade):

| Motivo | Como o cliente se comportou | Eventos AMI | `attempt.status` |
|---|---|---|---|
| **NO_ANSWER** | Não atendeu o telefone | DialBegin → DialEnd NOANSWER → Hangup | `NO_ANSWER` |
| **CANCELED** | Desligou **antes de entrar na fila** (durante o toque) | DialEnd CANCEL → Hangup (sem `QueueCallerJoin`) | `CANCELED` |
| **ABANDONED** | Atendeu, **entrou na fila** e desistiu antes do agente | `QueueCallerJoin` → `QueueCallerAbandon` → Hangup | `ABANDONED` (+ `failure_reason=ABANDONED_IN_QUEUE:<fila>`) |

> **O discriminador é o `QueueCallerJoin`**: se a chamada chegou a entrar na fila e caiu sem ser atendida → ABANDONED (KPI de qualidade: a fila não atendeu a tempo). Se caiu antes → CANCELED (cliente não quis). O `ABANDONED` é o que alimenta a futura **taxa de abandono** por fila.
>
> ⚠️ **Gotcha de ambiente:** discar via `Local/<num>@EZSOFT` faz o Asterisk discar o número **pelo TARIFADOR primeiro**; a chamada só entra na fila depois de atendida. Em homologação, números sem rota de saída real não completam (viram CANCELED/NO_ANSWER sem tocar). Para testar abandono real é preciso um número que complete + atender→esperar na fila→desligar.

### A tabulação (Cenário C) — fecha o lead

Quando o agente qualifica a chamada (`POST /attempts/:id/disposition`), o `TabulationService` aplica a regra conforme as flags da disposition:

| Flag da disposition | O que acontece |
|---|---|
| `is_success` | lead **COMPLETED** + `successful_phone_id/attempt_id`; telefone vencedor ANSWERED; **demais telefones SKIPPED**; itens da fila do lead SKIPPED (não disca mais) |
| `blocks_lead` | lead **BLOCKED**; telefones SKIPPED; fila CANCELED |
| `blocks_phone` | só o telefone **BLOCKED**; lead segue READY (tenta outros) |
| `requires_callback` | cria `dialer_campaign_callbacks` (PENDING) + lead **SCHEDULED** |
| `is_final` (sem sucesso) | lead **COMPLETED** (encerrado sem sucesso) |
| nenhuma | lead volta a **READY** |

Sempre grava uma linha em `disposition_history`.

---

## 6. Resultados esperados das execuções

Esta seção responde "**o que eu devo ver?**" em cada situação.

### 6.1 Boot saudável (logs)

```
[dialer] Iniciando ez-call-dialer...
[db]      MySQL conectado em 127.0.0.1:33306 (db ezcall)
[migrator] Nenhuma migration pendente.          (ou: Migrations aplicadas: 0001-...)
[redis]   Redis conectado...
[agent-state] Hidratação concluída: N ramal(is) com estado conhecido
[ami]     Conectado ao AMI em 10.4.0.23:5038
[roster]  [roster:100] inicial: 4 membro(s) [6666,9999,8888,7777]
[scheduler] DialerScheduler iniciado: tick a cada 5000ms
[dialer]  ez-call-dialer pronto. Pipeline ATIVA (tick=5000ms, dryRun=...).
```

### 6.2 Tick SEM agente disponível (não disca — correto)

```
[step 03] availability: queue=100 roster=4 → available=0 [6666=OFFLINE, ...]
[step 04] calcToDial: available=0 - effectiveLoad=0 → toDial=0
[step 05] pickNumbers: 0 (nada a discar)
```

> **Esperado, não é bug.** Sem agente livre, o discador não disca (anti-abandono).

### 6.3 Tick COM 1 agente disponível (disca 1, depois segura)

```
TICK #1:
  [step 03] available=1 [6666=IDLE]
  [step 04] deficit=1 → toDial=1
  [claim]   1 reservado: q#4 (lead 3 / 34991922846)
  [step 07] originate queue=100 number=34991922846 actionId=dialer-... attempt=8

TICK #2 (5s depois):
  [step 04] available=1 - effectiveLoad=(pending=1)=1 → toDial=0   ← NÃO disca de novo
  [step 05] pickNumbers: 0
```

> O `pendingDials=1` zera o `toDial` no tick seguinte: 1 agente, 1 chamada em voo = não disca mais.

### 6.4 Estado no banco após uma chamada atendida (Cenário A)

```sql
-- attempt: ORIGINATED → ... → FINISHED, com identificadores Asterisk
SELECT status, asterisk_uniqueid, talk_seconds FROM dialer_campaign_call_attempts WHERE id=8;
-- → FINISHED | 1779890393.35961 | 42

-- fila: o item discado → COMPLETED
SELECT status FROM dialer_campaign_dial_queue WHERE id=4;  -- → COMPLETED
```

### 6.5 Multi-telefone com falha (Cenário B)

Lead com 2 telefones, o primeiro não atende:

```
tick A: reserva telefone prioridade 1 → NOANSWER → item FAILED, lead READY
tick B: reserva telefone prioridade 2 (NUNCA o que falhou)
```

```sql
SELECT phone_id, status FROM dialer_campaign_dial_queue WHERE lead_id=3;
-- → fone 1: FAILED | fone 2: (reservado/discando)
```

> Em nenhum momento os 2 telefones do lead ficam ativos juntos.

### 6.6 Tabulação de sucesso (Cenário C)

```bash
curl -X POST http://localhost:3030/attempts/8/disposition \
  -H "Content-Type: application/json" \
  -d '{"dispositionId":6,"agentId":2,"extension":"6666","notes":"venda fechada"}'
# → {"success":true,"result":{"outcome":"SUCCESS",...}}
```

```sql
SELECT status, successful_phone_id FROM dialer_campaign_leads WHERE id=3;  -- → COMPLETED | 4
SELECT id, status FROM dialer_campaign_lead_phones WHERE lead_id=3;        -- → fone vencedor ANSWERED, outros SKIPPED
```

### 6.7 Verificações operacionais úteis

```bash
# consumer group do Stream tem o dialer?
docker exec -it ez-call-redis redis-cli -a "$REDIS_PASS" XINFO GROUPS stream:call:events

# snapshot do tick (para o monitor / debug)
docker exec -it ez-call-redis redis-cli -a "$REDIS_PASS" GET dialer:debug:snapshot | jq

# estado da campanha de teste no banco
docker exec ez-call-mysql mysql -uroot -p"$PASS" ezcall -e \
  "SELECT id,status FROM dialer_campaign_dial_queue WHERE campaign_id=2;"
```

---

## 7. Roadmap de fases

### Fase 1 — ✅ COMPLETA
Schema (18 tabelas) + migrations + 10 models + repositórios reais + pipeline (8 steps) com pacing/anti-abandono + correlação Asterisk + ciclo de estado no banco + reservas vencidas. **Cenários A, B e C validados.**

### Fases futuras (definidas pelo handoff)
1. **Cálculo preditivo real** — hoje é power dialer (1:1). Preditivo precisa de TMA medido (hoje 30s fixo), taxa de atendimento histórica, ajuste dinâmico de `aggressiveness` e teto de abandono. `PacingService.compute` já recebe `averageTalkTime` mas ignora.
2. **Importação real de mailing** — as 4 tabelas `lists/imports/import_columns/import_errors` existem sem código. Falta upload CSV → parse → validação → popular leads/telefones. Criar lista e importar são um fluxo único (1 import = 1 lista): upload temporário, nada persiste até o finalize atômico no fim.
3. **Frontend administrativo** — gestão de campanhas/dispositions/mailing + painel de atendimento do agente (campos dinâmicos). Vive no `ez-call-frontend` + `ez-call-api` PHP.

### Lacunas (sementes das fases futuras)
4. **Campos dinâmicos / atendimento** — tabelas `fields/attendances/...` sem uso. São o que mostra dados do lead ao agente.
5. **Integração com o painel do operador** — hoje tabulação é via HTTP (teste). Falta o agente tabular pela UI.
6. **Consumo de callbacks** ⏸️ — aguarda definição de produto: automático (disca sozinho) vs assistido (agente clica). Ver [`CLAUDE.md`](../CLAUDE.md) → "Pendências conhecidas".

> **Dependência de produto** que atravessa as fases futuras: como o agente interage com a chamada do dialer (softphone físico hoje; tela de atendimento é frontend novo; decisão WebRTC pendente). Por isso "frontend" e "integração painel" não são tarefas mecânicas — dependem de UX/arquitetura ainda não decididas.

---

## 8. Comportamento sob carga + roadmap de observabilidade

### O que JÁ está protegido (concorrência)
- **Mesmo lead nunca é discado 2× ao mesmo tempo:** scheduler com `concurrency:1` (ticks não se sobrepõem) + claim com `FOR UPDATE SKIP LOCKED` + `NOT EXISTS inflight` + dedup por lead.
- **Superdiscagem é evitada** pelo pacing (`available - waiting - pendingDials`).
- Quem distribui a chamada ao agente é a **fila do Asterisk**, não o dialer — ele só controla *quantas* disca.

### Fragilidades que aparecem sob escala
| Fragilidade | Efeito | Gravidade |
|---|---|---|
| `pendingDials` só sai por TTL (~60s) — não há remoção proativa ao entrar na fila/falhar | Dupla contagem transitória → pacing conservador demais por segundos (subutiliza agentes) | Média |
| **Gap de tabulação** — tabulação é pausa *manual*, sem wrap-up automático | Agente desliga e demora a pausar → fila pode entregar nova chamada antes dele tabular | **Alta** |
| `reservation_expires_at` (120s) vs chamada longa | Chamada real >120s em DIALING pode ser devolvida a PENDING e rediscada | Média |

### Instrumentação temporal — ✅ implementada (Frente A)
A tabela `dialer_campaign_call_attempts` agora captura a jornada temporal completa (migration 0002 adicionou `queue_joined_at` + `queue_wait_seconds`):

| Campo | O que mede | Quando |
|---|---|---|
| `started_at` | momento do Originate | sempre |
| `ringing_at` | começou a tocar (DialBegin) | quando toca |
| `answered_at` / `bridged_at` | atendimento (BridgeEnter) | quando atende |
| `queue_joined_at` | entrou na fila (QueueCallerJoin) | quando entra na fila |
| `ended_at` | fim da chamada (Hangup) | sempre |
| `ring_seconds` | answered − ringing (tocou até atender) | atendida |
| **`queue_wait_seconds`** | tempo na fila — **= tempo de abandono** (ABANDONED) ou espera atendida (ANSWERED) | entrou na fila |
| `talk_seconds` | answered → hangup (conversa) | atendida+desligada |
| `total_seconds` | originate → hangup (ponta a ponta) | finalizada |
| `hangup_cause` | causa do Hangup (Asterisk) | finalizada |

Métricas prontas: **TMA** (`talk_seconds`), **tempo médio de abandono** (`queue_wait_seconds` em ABANDONED), **espera atendida** (`queue_wait_seconds` em ANSWERED), tempo de toque, duração total.

**Ainda falta na Frente A:** persistir o tempo de **tabulação/wrap-up** ligado ao attempt (TMA estendido = atendimento → fim da tabulação) — depende do fluxo de tabulação real (Frente B).

### Lacunas restantes
- **Estado de agente não é historizado** — só "agora", em memória. Sem série temporal → sem relatório de disponibilidade (Frente B).

### Roadmap de observabilidade (ordem importa: medir → historizar → agregar)
1. **Frente A — Instrumentação temporal (fundação): ✅ implementada** (exceto tempo de tabulação, que depende da Frente B). Validada 9/9.
2. **Frente B — Historização de estado + wrap-up forçado:** tabela `dialer_agent_state_log` (agente, estado, timestamp) alimentada pelo `AgentStateService` → relatório de disponibilidade/ocupação. Inclui o **wrap-up forçado** (blueprint abaixo), que fecha o gap de tabulação.
3. **Frente C — Agregação + dashboards:** views/endpoints (TMA, tempo de abandono, conversão do mailing, ocupação). **Depende de A+B** — agregar dado mal-instrumentado propaga o erro.

> Detalhe completo (com arquivo:linha das fragilidades) na memória `project_dialer_observability_roadmap`. A Frente A está implementada; a Frente B está parcial (ver blueprint abaixo); a C é roadmap.

### Blueprint: wrap-up forçado (fecha o gap de tabulação) — PARCIALMENTE IMPLEMENTADO

A correção do **gap de tabulação** (a fragilidade alta) é um fluxo que **força** a tabulação por software, em vez de depender do agente lembrar de pausar. Ao atender, o agente é automaticamente pausado+DND (some do pool) e **só volta a receber chamadas após tabular**. Envolve 3 serviços.

**Status (2026-05-27):** ✅ o DIALER trava (AMI: DND + QueuePause, ambos `reason/valor = DIALER-TABULATION`) e publica `dialer-call` — validado ao vivo. ✅ o AGENT-WS consome `dialer-call` e entrega ao painel. ✅ o FRONTEND trata o subject. ⏳ **falta só o DESTRAVAR** (api PHP remove DND + QueueUnpause ao salvar a tabulação) — sem ele o agente fica preso; NÃO subir com DRY_RUN=false em produção até existir. Detalhe na memória `project_dialer_wrapup_forcado_blueprint`.

```text
1. Asterisk conecta a chamada no ramal → AMI BridgeEnter/AgentConnect
2. [DIALER]   CallTracker detecta ANSWERED →
              (a) TRAVA o agente VIA AMI: DBput DND + QueuePause(reason=DIALER-TABULATION)
              (b) PUBLICA no Redis { extension, leadId, campaignId, attemptId, dados }
3. [AGENT-WS] consome o evento → empurra ao ramal no WS os dados do lead/campanha
              (SÓ push — não tem AMI, não pausa)
4. [FRONTEND] painel exibe formulário (via API) + dados do lead
5. agente atende a pessoa, tabula, clica "Salvar"
6. [API PHP] salva formulário+tabulação → DESTRAVA via AMI (remove DND + QueueUnpause)
7. dialer vê o agente disponível de novo → manda a próxima
```

> **Regra revisada (2026-05-27):** quem trava o agente é o **dialer via AMI** (não o agent-ws), porque o agent-ws não tem conexão AMI e o dialer já tem. `DIALER-TABULATION` é uma **pausa técnica** só no Asterisk (QueuePause + DND) — **não entra nos eventos de pausa do EzCall** (não polui relatórios de jornada, não precisa ser cadastrada por projeto). As métricas de tabulação são do dialer (instrumentação no attempt).

**Por que fecha o gap:** a única forma de sair do DND/pausa é **salvar a tabulação**. Não há janela "livre mas devendo tabulação". E como o travar é AMI direto do dialer, **independe do agent-ws estar de pé** — se o agent-ws cair, o agente ainda é tirado do fluxo, só não vê o formulário.

**Responsabilidades:** dialer = *detecta + trava (AMI) + anuncia (Redis)*; agent-ws (a criar) = *push do form ao ramal* (sem AMI); api PHP = *destrava (AMI)* ao salvar a tabulação.

**A peça da tabulação já existe** — `TabulationService` + `POST /attempts/:id/disposition` (Cenário C). O blueprint liga esse salvar ao "destravar".

**Pendente de definir:** `AmiClient` precisa de `queuePause`/DND (hoje só tem `queueStatus`/`originate`); qual(is) fila(s) pausar (agente pode estar em várias); fonte da "lista de pendências de tabular" (banco × agent-ws); contrato do evento Redis (agora só p/ o push); mapa extension→socket; timeout se a tabulação nunca vier. Detalhe na memória `project_dialer_wrapup_forcado_blueprint`. **Não implementado** — `ez-call-agent-ws` ainda não existe.
