# Discador — Deep reaper (hardening dos residuais de "preso") — Design

> **Status:** implementado + **lógica validada ao vivo** (2026-06-03): `reconcileAll` e `reapStaleInFlight` executados (código real) contra o MySQL — 3 sub-casos do backstop PASS (ANSWERED velho→COMPLETED+marcador; DIALING velho→FAILED+marcador; recente→INTOCADO) + `reconcileAll` derivando COMPLETED por precedência. `node --test` 89/89.
> **Escopo:** `ez-call-dialer` apenas (sem api/front). **Sem migração de schema.** Evolui o Plano B (`2026-06-03-dialer-stuck-reaper-design.md`) fechando os 3 residuais que o automático por-tick (só-ACTIVE) não cobria.

## Problema (os 3 residuais do Plano B)

O reaper automático do Plano B (cap no reclaim + `LeadStatusReconciler`) roda **dentro do tick**, que só processa campanhas `status='ACTIVE'`. Restaram 3 casos raros de "preso":

1. **Campanha não-ACTIVE** (pausada/draft/finished/archived): o tick não a processa → reclaim e reconciler não rodam; itens/leads presos ficam congelados até reativar.
2. **`ANSWERED` preso**: a chamada atendeu mas o evento de término (`Hangup`) se perdeu → `dial_queue` fica `ANSWERED`, lead `IN_ATTENDANCE`. O reclaim só mexe em `RESERVED/DIALING`; o reconciler trata `ANSWERED` como em-voo → ninguém move.
3. **`DIALING` com `reservation_expires_at = NULL`** (anomalia): o reclaim filtra `reservation_expires_at < NOW` → `NULL` nunca casa → nunca recuperado.

## Decisões (tomadas no brainstorming)

- **Estrutura: um job periódico único ("deep reaper")**, separado do tick de 5s, rodando **all-campaigns**. Orquestra 3 passos idempotentes.
- **Teto de duração** do backstop: **1h** (configurável; acima disso um item parado em `ANSWERED`/`DIALING` é considerado morto — nenhuma chamada real dura tanto).
- **Ação ao reapear:** `DIALING` morto → `FAILED` (sem contato → re-disca/exhaust pelo fluxo normal); `ANSWERED` morto → encerra **sem re-discar** (contato provavelmente feito), marcado `failure_reason='REAPED_STUCK_ANSWERED'` (rastreável, ≠ COMPLETED limpo).
- **Relógio:** `dial_queue.updated_at` (marca quando o item entrou no estado atual).

## Arquitetura

Job periódico no `ez-call-dialer`, **fora do tick** (setInterval no `DialerService`, espelhando a calibração de roster). Cadência via env (default 5 min; `0` desliga). Cada ciclo (`StuckReaper.runOnce()`) roda 3 passos **nesta ordem** (idempotentes, all-campaigns):

```
DEEP REAPER (a cada DIALER_REAPER_INTERVAL_MS, default 5min)
├── 1. reclaim(null)          → DialQueueRepository.recoverExpiredReservations(null)  (já all-campaigns)
├── 2. reapStaleInFlight(N)   → backstop de duração (NOVO)                            ← núcleo
└── 3. reconcileAll()         → LeadStatusReconciler em todas as campanhas
```

A ordem importa: o passo 3 (reconcile) lê a `dial_queue` **depois** de o passo 2 ter terminalizado os itens velhos.

## Componentes

### Passo 1 — `reclaim(null)` (cobre caso 1 da fila)
Reusa `DialQueueRepository.recoverExpiredReservations(null)` — que **já varre todas as campanhas** (hoje só chamado com `campaignId` dentro do `claim`, por isso campanha não-ACTIVE escapava). **Sem mudança de lógica**; o reaper passa a chamá-lo periodicamente sem `campaignId`.

### Passo 2 — `DialQueueRepository.reapStaleInFlight(maxAgeMs)` (NOVO; cobre casos 2 e 3)
Itens com `status IN ('DIALING','ANSWERED')` e `updated_at < NOW(3) − INTERVAL :ageSec SECOND`:
- **`DIALING` velho → `FAILED`** (sem contato). Pega de brinde o **caso 3** (`DIALING` com `reservation_expires_at NULL` que o reclaim ignora — aqui cai pelo `updated_at`). Limpa campos de reserva.
- **`ANSWERED` velho → `COMPLETED`** (não re-disca; o contato provavelmente ocorreu).
- **Fecha o attempt vinculado** (`dial_queue.last_attempt_id`): grava `ended_at = NOW(3)` + `failure_reason` marcador — `'REAPED_STUCK_ANSWERED'` (no caso ANSWERED) / `'REAPED_STUCK_DIALING'` (no caso DIALING); `attempt.status` → `FINISHED` (ANSWERED reaped) / `NO_ANSWER` (DIALING reaped). Isso mantém a auditoria distinguível de um desfecho limpo.
- Retorna `{ reapedDialing, reapedAnswered }` para log. Guardado por `> maxAge` → **nunca toca chamada viva** (< N).

### Passo 3 — `LeadStatusReconciler.reconcileAll()` (cobre caso 1 dos leads + assenta os reaped)
Variante all-campaigns do `reconcile(campaignId)`. **Abordagem escolhida (DRY, reusa a lógica já testada):** `reconcileAll()` faz 1 query barata para listar os `campaign_id` **distintos** que têm lead candidato a preso (`status IN ('DIALING','IN_ATTENDANCE')` + `updated_at < NOW(3) − grace`) e então chama o `reconcile(campaignId)` existente para cada um (acumulando os contadores). Mesma derivação por precedência (PENDING→READY; COMPLETED→COMPLETED; tem-item→INVALID; sem-item→READY; em-voo = `RESERVED/DIALING/ANSWERED`). Cobre o **caso 1** (leads presos em campanhas não-ACTIVE) e assenta os leads dos itens que o Passo 2 acabou de terminalizar (DIALING→FAILED → lead READY/INVALID; ANSWERED→COMPLETED → lead COMPLETED).

### Orquestrador — `StuckReaper` (serviço novo)
`src/services/StuckReaper.js`: deps `{ dialQueueRepository, leadStatusReconciler, log, intervalMs, maxCallAgeMs }`. Métodos: `runOnce()` (os 3 passos, com try/catch por passo — um erro não aborta os outros nem derruba o serviço) e `start()/stop()` (setInterval, `unref()`). Instanciado e iniciado no `DialerService` (junto dos demais serviços). `intervalMs=0` → não inicia (desligado).

## Config (envs novas em `src/config.js`)

| Variável | Default | Para que |
|---|---|---|
| `DIALER_REAPER_INTERVAL_MS` | `300000` (5 min) | Cadência do deep reaper. `0` = desligado. |
| `DIALER_MAX_CALL_AGE_MS` | `3600000` (1h) | Teto do backstop: item `DIALING`/`ANSWERED` parado mais que isso é considerado morto. |

## Tratamento de erros / edge cases

- **Nunca mata chamada viva:** backstop só age em `updated_at` mais velho que `maxCallAgeMs`; reclaim só em reserva vencida; `ANSWERED`/`DIALING` recentes (< N) intocados. Único risco: chamada real > N → ajustar `DIALER_MAX_CALL_AGE_MS`.
- **Idempotência:** os 3 passos são no-op se nada está preso/velho; rodar repetido é seguro.
- **Ordem:** reclaim → backstop → reconcile (o reconcile depende da `dial_queue` já terminalizada).
- **Isolamento de falha:** cada passo em try/catch; erro loga warn e segue. O reaper nunca derruba o dialer.
- **Concorrência com o tick:** o tick (concurrency 1) e o reaper rodam no mesmo processo mas em timers distintos; ambos idempotentes sobre reserva vencida / estado terminal. O backstop só toca itens parados > 1h, que o tick já teria resolvido se vivos — sem corrida real.
- **`updated_at` como relógio:** para `ANSWERED`, `updated_at` = hora do atendimento (a transição ANSWERED foi a última a tocar o item); para `DIALING`, = hora do `createAttempt`. Nada mexe nesses itens enquanto presos (o reconciler toca `lead`, não `dial_queue`).

## Não-objetivos (YAGNI)

- Detecção de "chamada muda"/AMD.
- Alarme/dashboard proativo de presos (além de log/contadores).
- Mudar o tick (segue só-ACTIVE, rápido) ou a semântica do reaper por-tick do Plano B.
- Persistência/distribuição via Bull para o reaper (setInterval idempotente basta; Bull é alternativa futura se precisar coordenar múltiplas instâncias).
- Reprocessar/replay de eventos AMI perdidos.

## Testes / gates

- **Unit (`ez-call-dialer`, `node --test`):**
  - `reapStaleInFlight`: `DIALING` `updated_at>N` → `FAILED` + attempt `NO_ANSWER`/`REAPED_STUCK_DIALING`; `ANSWERED` `updated_at>N` → `COMPLETED` + attempt `FINISHED`/`REAPED_STUCK_ANSWERED`; `< N` **intocado**; `DIALING` com `reservation_expires_at NULL` e `updated_at>N` → `FAILED` (caso 3).
  - `reconcileAll`: roda sem filtro de campanha (mock `sequelize.query`); deriva o status por precedência igual ao `reconcile`.
  - `StuckReaper.runOnce`: chama os 3 passos na ordem; um passo que lança não impede os outros (try/catch).
- **Lint:** `node --check` nos arquivos novos/alterados.
- **E2E (`localhost:88` / MySQL):** numa campanha **PAUSADA**, forçar `dial_queue` `ANSWERED` com `updated_at` de 2h atrás (+ lead `IN_ATTENDANCE`) → após um ciclo do reaper: item `COMPLETED`, attempt com `REAPED_STUCK_ANSWERED`, lead `COMPLETED`. Idem `DIALING` 2h → `FAILED` → lead `READY`/`INVALID`. Item `ANSWERED` recente (< 1h) → **intocado**.

## Arquivos afetados

**Modificar (`ez-call-dialer`):**
- `src/repositories/DialQueueRepository.js` — novo `reapStaleInFlight(maxAgeMs)` (UPDATE dial_queue por idade + UPDATE attempt vinculado com marcador).
- `src/services/LeadStatusReconciler.js` — novo `reconcileAll()` (variante sem filtro de campanha).
- `src/config.js` — envs `DIALER_REAPER_INTERVAL_MS`, `DIALER_MAX_CALL_AGE_MS`.
- `src/DialerService.js` — instanciar + `start()` o `StuckReaper` (e `stop()` no shutdown).

**Criar (`ez-call-dialer`):**
- `src/services/StuckReaper.js` — orquestrador (3 passos + setInterval).
- `test/StuckReaper.test.js`, `test/DialQueueRepository.reapStaleInFlight.test.js`, `test/LeadStatusReconciler.reconcileAll.test.js` (ou casos somados aos arquivos de teste existentes).
