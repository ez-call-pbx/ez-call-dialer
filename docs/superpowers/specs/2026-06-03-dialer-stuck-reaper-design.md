# Discador — Plano B de confiabilidade: reaper/reconciliador de itens presos — Design

> **Status:** aprovado (2026-06-03). Próximo passo: `writing-plans`.
> **Escopo:** `ez-call-dialer` (cap no reclaim + reconciliador de lead.status — núcleo automático) + `ez-call-api` (endpoint manual) + `ez-call-frontend` (botão por-campanha). **Sem migração de schema.** Não mexe no Asterisk.

## Problema

Um lead/item pode ficar **preso** mesmo com o ciclo de vida corrigido:

1. **Loop de re-discagem por evento perdido.** O `DialQueueRepository.recoverExpiredReservations` (roda a cada `claim`, TTL `reservationTtlMs`=2min) devolve todo item `RESERVED/DIALING` com reserva vencida para `PENDING` — **sem olhar `attempts_count`**. Se os eventos AMI de uma chamada se perdem de vez (queda do AMI, lag do stream, `linkedid` que não casa), o ciclo de vida (que marcaria `FAILED` ao esgotar `max_attempts`) nunca dispara, e o item re-disca a cada ~2min **indefinidamente** (cada ciclo = uma ligação real / custo).
2. **`lead.status` desacoplado da `dial_queue`.** O `createAttempt` seta `lead.status='DIALING'`; só o ciclo de vida o corrige (ANSWERED/HUNG_UP/NO_ANSWER). O reclaim conserta a `dial_queue` mas **não** mexe no `lead.status`. Resultado: lead aparece "Discando" eternamente mesmo com a fila já curada/terminal — engana o operador (não bloqueia a discagem em si: a URA pagina por `countActive` em memória; o Preditivo/Automático veem `RESERVED/DIALING` da fila, que o reclaim cura em 2min).
3. **Sem botão de recuperação manual** — hoje o operador dependeria de SQL.

## Decisões (tomadas no brainstorming)

- **Escopo: as 3 tratativas.** (1) cap no reclaim + (2) reconciliador de `lead.status` no dialer (automático); (3) ação manual por-campanha (api + front).
- **Reconciliador = `lead.status` SEGUE a `dial_queue`** (reconciliação pura; não toma decisão de discagem).
- **Ação manual = unstick GROSSEIRO no PHP** (acorda os presos em MySQL, respeitando a guarda de reserva vencida) + deixa a camada automática do dialer assentar o estado fino. **Sem hop HTTP PHP→dialer**, sem duplicar a lógica de derivação.
- **Nunca tocar chamada ativa:** cap e unstick só agem em reserva **vencida** (`reservation_expires_at < NOW`).

## Componentes

### Tratativa 1 — cap no reclaim (`ez-call-dialer`, `DialQueueRepository.recoverExpiredReservations`)

Hoje: `WHERE status IN ('RESERVED','DIALING') AND reservation_expires_at < NOW` → `UPDATE ... status='PENDING', reserved_*=null`.

Mudança: dividir o conjunto vencido por `attempts_count` vs `max_attempts`:
- `attempts_count < max_attempts` → `PENDING` (re-disca; comportamento atual).
- `attempts_count >= max_attempts` → **`FAILED`** (terminal; mata o loop). Limpa os campos de reserva.

Implementação: ou dois `UPDATE` (um por ramo) ou um `UPDATE ... SET status = IF(attempts_count >= max_attempts, 'FAILED', 'PENDING'), ...` na mesma cláusula `WHERE` vencida. Logar contagem por ramo (`recuperados→PENDING`, `esgotados→FAILED`). O cap é **por-item/telefone**; o lead vira terminal só quando todos os telefones esgotam (Tratativa 2 cuida do lead).

### Tratativa 2 — reconciliador de `lead.status` (`ez-call-dialer`, serviço novo `LeadStatusReconciler`)

Unidade nova `src/services/LeadStatusReconciler.js`, método `reconcile(campaignId)` → `{ reconciled, byStatus }`. Chamado pelo `DialerPipeline.runTick` no loop por-campanha (cadência do tick; query indexada barata por `campaign_id`+`status`).

Regra (lead **preso** = `status IN ('DIALING','IN_ATTENDANCE')` **E** sem item de fila **em-voo** (`RESERVED`/`DIALING`/**`ANSWERED`**) **E** `updated_at < NOW - grace`, `grace = reservationTtlMs` ~2min). **`ANSWERED` conta como em-voo** (chamada atendida em curso, ex.: URA tocando / conversa) — sem isso, um lead numa chamada viva > grace seria remapeado p/ INVALID, matando a chamada. Para cada preso, deriva pela `dial_queue` do lead por **precedência** (resolve casos mistos sem ambiguidade):
1. algum item `PENDING` → `READY`
2. senão, algum item `COMPLETED` → `COMPLETED` (contato feito vence sobre falha)
3. senão, todos os itens terminais e ao menos um `FAILED` → `INVALID`
4. senão (nenhum item de fila) → `READY`

O grace evita corrida com attempt recém-criado (que acabou de setar `DIALING`). Idempotente (lead já coerente não entra no filtro).

### Tratativa 3 — "Destravar presos" (`ez-call-api` + `ez-call-frontend`)

**Backend — `DialerCampaignController::unstick` + rota `POST /dialer/campaigns/{id}/unstick`** (admin, registrada junto das demais `/dialer/campaigns/{id}/*`):
- 404 se a campanha não existe.
- Transação: (a) `UPDATE dialer_campaign_dial_queue SET status='PENDING', reserved_by=NULL, reserved_at=NULL, reservation_expires_at=NULL WHERE campaign_id=:id AND status IN ('RESERVED','DIALING') AND reservation_expires_at < NOW(3)` (mesma guarda do reclaim — **só reserva vencida de RESERVED/DIALING; NUNCA toca item `ANSWERED`**, que é chamada viva). (b) `UPDATE dialer_campaign_leads SET status='READY', updated_at=NOW(3) WHERE campaign_id=:id AND status IN ('DIALING','IN_ATTENDANCE') AND id NOT IN (SELECT lead_id FROM dialer_campaign_dial_queue WHERE campaign_id=:id AND status IN ('RESERVED','DIALING','ANSWERED'))` — a exclusão de em-voo inclui `ANSWERED` (não reseta lead com chamada atendida em curso).
- Retorna `{ unstuck_items, unstuck_leads }` (ROW_COUNT de cada). `deleteCache` das chaves de campanha. **200**.
- Unstick é **grosseiro de propósito**: leads voltam a `READY`; a camada automática (Tratativa 2) refina para `COMPLETED`/`INVALID` nos ticks seguintes conforme a `dial_queue`. PHP 7.4.

**Frontend — botão "Destravar presos" no detalhe da campanha:** implementado e depois **REMOVIDO da UI do operador** (decisão de produto, 2026-06-03): expor "destravar presos" ao operador vaza encanamento (sugere que o sistema trava) e o automático (Tratativas 1+2) cobre o dia a dia. O **endpoint permanece** como break-glass de ops/admin (via API ou tela admin futura), e o `dialerApi.unstickCampaign` + `useDialerCampaigns().unstickAction` ficam prontos no front (sem consumidor visível) para essa tela admin futura. Por isso a `DiscadorCampanhaDetalhe` NÃO tem botão de destravar.

## Fluxo de dados / propriedade

Dialer é dono da lógica precisa (cap no `recoverExpiredReservations` + `LeadStatusReconciler` no tick). PHP faz só o "acordar" grosseiro em MySQL (guardado por reserva vencida), e a camada automática assenta o estado fino. Mesmo padrão de "regra simples co-escrita" do projeto (ex.: tabulação), sem hop HTTP entre as apps.

## Tratamento de erros / edge cases

- **Nunca toca chamada ativa:** cap (Tratativa 1) e unstick (Tratativa 3) só agem em `reservation_expires_at < NOW` → reserva válida (chamada em curso) é intocada. O reconciliador (Tratativa 2) exige ausência de item `RESERVED/DIALING` em-voo.
- **Grace** no reconciliador evita corrida com attempt recém-criado.
- **Idempotência:** cap/reconcile/unstick repetidos são no-op se nada está preso.
- **Backstop, não substituto:** o ciclo de vida (fix da URA) segue como caminho normal; o Plano B só pega o que escapou (evento perdido, crash do dialer entre reservar e concluir).
- **Concorrência:** o reconciliador roda no tick (concurrency 1 no Bull); o unstick manual usa transação + a guarda de reserva vencida — não conflita com o reclaim do tick (ambos idempotentes sobre reserva vencida).

## Não-objetivos (YAGNI)

- Dashboard/alarme proativo de presos (além de log/contadores).
- Reaper de inconsistências fora de "preso em `DIALING`/`IN_ATTENDANCE`".
- Retry/replay de eventos AMI perdidos (outra frente).
- Ação manual por-lead (decidido: só por-campanha).

## Backlog de hardening (residuais NÃO cobertos — decidido adiar em 2026-06-03)

O automático (Tratativas 1+2) cobre os casos **comuns** em campanhas **ACTIVE**. Restam 3 residuais **raros** não cobertos (nem pelo automático nem pelo unstick atual), anotados para priorizar depois:

1. **Campanha não-ACTIVE (pausada/draft/finished):** o tick só processa `ACTIVE` → reclaim/reconciler não rodam; um lead preso fica "Discando" até **reativar** (aí o automático limpa). Hardening: **sweep periódico em TODAS as campanhas** (não só ACTIVE).
2. **`ANSWERED` preso** (chamada atendeu e o evento de término se perdeu): o reclaim só mexe em `RESERVED/DIALING`; o reconciler trata `ANSWERED` como vivo → fica preso (o unstick atual também NÃO cobre). Hardening: **backstop de duração máxima** (item `ANSWERED` parado há > N horas = morto → FAILED/reconcile).
3. **Anomalia `DIALING` com `reservation_expires_at = NULL`:** o fluxo normal não gera; se ocorrer, nada (automático nem unstick) pega (ambos filtram `reservation < NOW`). Hardening: tratar `NULL` como vencida no reclaim (ou um backstop por `updated_at`).

## Testes / gates

- **Unit (`ez-call-dialer`, `node --test`):**
  - Cap: item vencido `attempts_count >= max` → `FAILED`; `< max` → `PENDING`; reserva **válida** (não vencida) → intocada.
  - `LeadStatusReconciler`: cada mapeamento (PENDING→READY, todos COMPLETED→COMPLETED, todos FAILED→INVALID, sem item→READY); grace respeitado (lead recém-`DIALING` não é tocado); lead com item `RESERVED/DIALING` em-voo não é tocado.
- **Backend:** `unstick` retorna contadores; não toca itens de reserva válida; admin-only; 404 em campanha inexistente. `php -l`.
- **Frontend:** `npx tsc --noEmit`; botão chama o endpoint e dá toast/refetch.
- **E2E (`localhost:88`):** forçar um preso (ex.: deixar um lead `DIALING` sem item em-voo) → botão "Destravar presos" → lead volta a estado coerente; um item com `attempts>=max` e reserva vencida → vira `FAILED` (não re-disca).

## Arquivos afetados

**Modificar (`ez-call-dialer`):** `src/repositories/DialQueueRepository.js` (cap no `recoverExpiredReservations`); `src/pipeline/DialerPipeline.js` (chamar o reconciliador no loop por-campanha). **Criar:** `src/services/LeadStatusReconciler.js` + testes em `test/`.
**Modificar (`ez-call-api`):** `App/Controller/DialerCampaignController.php` (método `unstick`) + arquivo de rotas do dialer (registrar `POST /dialer/campaigns/{id}/unstick`).
**Modificar (`ez-call-frontend`):** `src/hooks/use-dialer-campaigns.ts` (`unstickAction`), `src/lib/api/dialer.ts` (`unstickCampaign`), `src/views/DiscadorCampanhaDetalhe.tsx` (botão + Confirm + toast).
