# Discador — Reciclagem (rediscagem) de leads sem-sucesso — Design

> **Status:** aprovado no brainstorming (2026-06-04). Próximo passo: `writing-plans`.
> **Escopo:** `ez-call-dialer` (schema/migration + carimbo no `createAttempt`) + `ez-call-api` (operação de reciclar + preview + auditoria/métricas) + `ez-call-frontend` (UI de reciclar + histórico). **Tem migração** (1 tabela + 3 colunas).

## Problema / motivação

Numa campanha, a taxa de **contato efetivo numa 1ª passada é baixa** (muita gente não atende). Hoje o discador retenta DENTRO da execução (`max_attempts` por telefone + `retry_interval` + `PhonePromotion` entre telefones → esgota → lead `INVALID`). Mas, terminada a passada, sobram muitos leads **sem-sucesso por não-contato** (não-atende, ocupado, caixa-postal, chamada-muda). É prática padrão de call center **reciclar** esses no-contacts numa nova rodada (outra janela/horário) para elevar o contato efetivo, sem importar mailing novo.

## Conceito

**Reciclagem = re-ativar leads terminais de no-contato para uma nova rodada de discagem.** É a camada ACIMA do retry intra-execução.

- **NÃO cria lista/mailing novo. NÃO duplica leads.** O lead é canônico e reaproveitado; o histórico de tentativas já é separado e append-only (`dialer_campaign_call_attempts`, 1 linha por ligação). Reciclar = re-ativar o lead + carimbar a nova rodada nas ligações que vierem.
- **"Reciclagem #N" = uma OPERAÇÃO/rodada** (registro de auditoria), não uma lista física. O lead permanece na sua lista original (`list_id` imutável).
- **Seletiva:** o operador escolhe QUAIS desfechos reciclar em cada operação (ex.: só "caixa-postal" agora; "não-atende" depois). Cada operação é uma rodada nova.
- **Sem cap automático:** quantas vezes reciclar fica a critério do operador (decisão tomada — sem limite forçado).

### Distinção do retry intra-execução (que JÁ existe)
| Camada | O quê | Já existe? |
|---|---|---|
| Retry intra-execução | `max_attempts`/telefone + `retry_interval` + `PhonePromotion` → esgota → `INVALID` | Sim |
| **Reciclagem** | re-ativar leads **terminais** no-contato para **nova rodada**, seletiva, auditada | **Não (esta feature)** |

## Decisões consolidadas (do brainstorming)

1. **Modelo:** reusar o lead (sem duplicar, sem lista nova); "Reciclado #N" é rodada/operação.
2. **Gatilho:** operação **manual e seletiva** (operador escolhe e dispara). Automático/agendado = não-objetivo (futuro).
3. **Seleção:** por **desfecho** (buckets: não-atende / caixa-postal / muda / ocupado…). Filtros livres (DDD, mailing) = futuro.
4. **Elegibilidade (todas obrigatórias)** — um lead entra numa reciclagem se:
   - desfecho **reciclável** E **selecionado** na operação. "Reciclável" = disposition de agente com `is_recyclable=true` **OU** desfecho automático de no-contato (`NO_ANSWER`/`BUSY`/`CONGESTION`). `FAILED` e número inválido **não** reciclam.
   - lead em **estado terminal** (NÃO em-voo: não `READY`/`PENDING`/`DIALING`/`RESERVED`/`ANSWERED`/`IN_ATTENDANCE`).
   - lista **não arquivada** (`dialer_campaign_lists.archived_at IS NULL`).
   - **não bloqueado/DNC** (lead não `BLOCKED`; disposition não `is_final`/`blocks_lead`) e o telefone não-inválido/não-bloqueado.
5. **Auditoria + métricas por rodada:** SIM (decisão revista). Tabela leve de operações + carimbo `recycle_id` nos attempts → resumo "Reciclagem #1: caixa-postal, 110 leads → 38 contatados" + métricas.
6. **"Contatado" = atendeu** (`ANSWERED`/canal Up) — universal p/ URA e agente. "Taxa de sucesso" (tabulação `is_success`) só no fluxo de agente.
7. **Concorrência:** elegibilidade só-terminal (impede reciclar quem está em-voo) + lock por campanha contra duas operações simultâneas.

## Componentes

### 1. Modelo de dados (migração — `ez-call-dialer/migrations/0010-dialer-recycling.sql`, próximo número livre após `0009`)
- **Tabela nova `dialer_campaign_recycles`** (registro de cada operação):
  - `id`, `campaign_id` (FK), `criteria` JSON (desfechos/dispositions selecionados), `leads_count` INT (re-ativados, estático), `created_by` INT (admin), `created_at`.
  - Índice (`campaign_id`, `created_at`).
- **`dialer_campaign_dispositions.is_recyclable`** TINYINT(1) NOT NULL DEFAULT 0 — política: a disposition de agente é reciclável.
- **`dialer_campaign_leads.current_recycle_id`** BIGINT UNSIGNED NULL (FK → `dialer_campaign_recycles.id`) — a operação que re-ativou o ciclo atual do lead (mutável; sobrescrita a cada reciclagem).
- **`dialer_campaign_call_attempts.recycle_id`** BIGINT UNSIGNED NULL (FK → `dialer_campaign_recycles.id`) — carimbo **imutável**: a qual rodada a ligação pertenceu. `NULL` = 1ª passada.
- Convenção de migração: `.sql` numerado, glob, sem `.down.sql`; índices idempotentes via INFORMATION_SCHEMA (MySQL 8 sem `CREATE INDEX IF NOT EXISTS`).

### 2. Preview do pool elegível (`ez-call-api`, `GET /dialer/campaigns/{id}/recycle/preview`)
Retorna os leads elegíveis **agrupados por desfecho** (buckets), com contagem por bucket:
```
{ buckets: [ {outcome:"NO_ANSWER", label:"Não atende", leads: 320},
             {outcome:"VOICEMAIL", label:"Caixa-postal", leads: 110}, ... ],
  total_eligible: 475 }
```
O bucket deriva do **último desfecho** do lead (disposition de agente `is_recyclable` OU status automático do último attempt), aplicando todos os filtros de elegibilidade (terminal, lista não-arquivada, não-bloqueado, telefone válido). Excluídos (inválido, bloqueado, em-voo, lista arquivada) **não** aparecem.

### 3. Operação de reciclar (`ez-call-api`, `POST /dialer/campaigns/{id}/recycle`)
Body: os buckets selecionados. Um "desfecho/bucket" identifica **ou** um status automático (`NO_ANSWER`/`BUSY`/`CONGESTION`) **ou** uma disposition de agente reciclável (por `disposition_id`). Os buckets são **dinâmicos** (só aparecem os desfechos que de fato existem na campanha) — o plano fixa o shape exato do body (ex.: `{ auto_outcomes: [...], disposition_ids: [...] }`).
Em **transação, com lock na campanha** (`SELECT ... FOR UPDATE` na linha de `dialer_campaigns` → impede 2 operações simultâneas):
1. Cria a linha `dialer_campaign_recycles` (criteria, created_by, created_at) → obtém `recycle_id`.
2. Seleciona os leads elegíveis dos `outcomes` (todos os filtros do item 4 de Decisões).
3. Para cada lead selecionado:
   - `lead.status = 'READY'`, `lead.current_recycle_id = <recycle_id>`, `next_attempt_at = NULL`.
   - telefones elegíveis (desfecho reciclável, `is_valid=1`, `is_blocked=0`) → `status='AVAILABLE'`.
   - `dial_queue` desses telefones → `status='PENDING'`, `attempts_count=0`, `available_at=NOW(3)`, reserva limpa. (`attempts_count` cumulativo de lead/telefone **não** é zerado — é vitalício; o budget de rodada é o do `dial_queue`.)
4. Atualiza `dialer_campaign_recycles.leads_count` com a contagem efetiva.
5. Retorna `{ recycle_id, leads_count }`.
> A partir daí o discador disca os `READY` normalmente (refill/claim). Sem mudança no tick.

### 4. Carimbo `recycle_id` nas ligações (`ez-call-dialer`, `createAttempt`)
No `CallAttemptRepository.createAttempt` (Node), copiar `lead.current_recycle_id` → `attempt.recycle_id` no INSERT do attempt. Assim cada ligação da rodada fica marcada (imutável). Ligações da 1ª passada têm `recycle_id=NULL`. É o ÚNICO ponto que o Node muda.

### 5. Auditoria + métricas por rodada (`ez-call-api`, `GET /dialer/campaigns/{id}/recycles`)
Lista as operações (`dialer_campaign_recycles`) e, por operação, calcula **na leitura** (agregando `call_attempts WHERE recycle_id=<id>`):
- **Leads re-ativados** (`leads_count`, estático).
- **Telefones discados** = `COUNT(DISTINCT phone_id)`.
- **Tentativas (total)** + **breakdown por status** (`ANSWERED/NO_ANSWER/BUSY/CONGESTION/FAILED`).
- **Leads contatados** = `COUNT(DISTINCT lead_id)` com attempt `ANSWERED`.
- **Taxa de contato** = contatados / leads_re-ativados (métrica-rainha).
- **(fluxo de agente) Leads com sucesso + taxa de sucesso** = distinct leads com tabulação `is_success` na rodada / re-ativados. (URA: não se aplica — só contato.)
> "Contatados"/taxas são **vivos/derivados** (crescem conforme a rodada é discada). Critério, contagem e data são estáticos.

### 6. Frontend (`ez-call-frontend`)
- **Botão/ação "Reciclar"** no detalhe da campanha → modal com o preview por bucket (checkboxes + contagem) → confirma → chama o `POST .../recycle` → toast (`"N leads reciclados (rodada #X)"`) → refetch.
- **Aba/seção "Reciclagens"** (histórico): lista as operações com as métricas por rodada (item 5).
- **`is_recyclable`** no form de disposition (aba Tabulações) — checkbox "Reciclável".

## Propriedade / fluxo de dados

Segue o padrão do projeto (PHP = cadastro/intenção; Node = runtime, sem hop HTTP):
- **PHP** faz a **re-ativação** (intenção, análoga à ativação de import) + a auditoria/métricas (lê o banco).
- **Node** apenas disca os `READY` (como sempre) e **carimba** `recycle_id` no attempt (1 linha no `createAttempt`).
- Integração via **MySQL** (colunas/tabela). Sem chamada HTTP PHP→dialer.

## Tratamento de erros / edge cases

- **Concorrência:** lock na campanha durante a operação (2 cliques/2 admins → o 2º espera/no-op). Elegibilidade **só-terminal** garante que lead em-voo nunca é reciclado nem duplicado.
- **Reciclar 2x o mesmo lead:** `current_recycle_id` é sobrescrito (aponta pro ciclo atual); o histórico por rodada fica preservado nos `attempt.recycle_id` (imutável). "Quantas vezes o lead foi reciclado" = `COUNT(DISTINCT recycle_id)` nos attempts dele.
- **Lista arquivada / bloqueio / inválido:** excluídos da elegibilidade (não entram no preview nem na operação).
- **Idempotência:** reciclar sem elegíveis = no-op (cria registro com `leads_count=0` ou recusa — a decidir no plano; preferência: não criar registro vazio).
- **Sem cap:** não há limite — risco de rediscar eternamente quem nunca atende é aceito (decisão do operador); mitigado na prática pela seleção por desfecho.

## Não-objetivos (YAGNI / futuro)

- **Cap automático** de rodadas (decidido: critério do usuário).
- **Gatilho automático/agendado** (só manual nesta versão).
- **Filtros livres** na seleção (DDD, mailing, faixa de data) — só por desfecho agora.
- **URA com agente/tabulação** (cenário 4) — feature separada; **o design de reciclagem já é genérico** (recicla por disposition reciclável OU desfecho automático), então absorve isso no futuro sem mudança.
- **Detecção automática de caixa-postal/chamada-muda (AMD)** — esses desfechos dependem de tabulação de agente; sem AMR/AMD, numa URA só existem os automáticos (não-atende/ocupado).
- Reciclagem como **lista/mailing físico** (descartado: lead é reusado).

## Testes / gates

- **Migração:** aplica (tabela + 3 colunas + índices idempotentes); `php -l` nos controllers; `node --check`/`node --test` no dialer.
- **Backend:** preview agrupa por desfecho e respeita TODOS os filtros (terminal, lista não-arquivada, bloqueio, inválido); `recycle` re-ativa só os selecionados, cria o registro, é atômico, e o lock impede concorrência; auditoria/métricas conferem (contatados/taxa derivados dos attempts carimbados).
- **Dialer:** `createAttempt` carimba `recycle_id` a partir de `lead.current_recycle_id` (e `NULL` quando não reciclado). Unit.
- **Frontend:** `npx tsc --noEmit`; o modal de reciclar e o histórico renderizam.
- **E2E (`localhost:88`):** criar leads, deixar alguns `NO_ANSWER` terminais (lista não-arquivada), reciclar "não-atende" → viram `READY`, discam de novo, e o attempt novo sai com `recycle_id` setado; o histórico mostra a rodada com leads/telefones/breakdown/contatados; lead em lista arquivada **não** entra; lead `BLOCKED`/inválido **não** entra.

## Arquivos afetados (alto nível — detalhe no plano)

- **Migração (`ez-call-dialer/migrations/`):** nova `.sql` (tabela `dialer_campaign_recycles` + `is_recyclable` + `current_recycle_id` + `recycle_id`).
- **`ez-call-api`:** `DialerCampaignController` (ou novo `DialerRecycleController`) — `recyclePreview`, `recycle`, `recyclesIndex` + rotas; `is_recyclable` no `DialerCampaignDispositionController` (CRUD) + model `DialerCampaignDisposition` ($fillable/$casts); models novos (`DialerCampaignRecycle`).
- **`ez-call-dialer`:** `src/repositories/CallAttemptRepository.js` (`createAttempt` carimba `recycle_id`).
- **`ez-call-frontend`:** ação/modal "Reciclar" + aba "Reciclagens" + `is_recyclable` no form de disposition + tipos/hooks/api client.
