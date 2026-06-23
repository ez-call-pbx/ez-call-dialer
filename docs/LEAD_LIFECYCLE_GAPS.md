# Gaps de coerência no ciclo de vida do lead (discador)

> **Status:** **Gaps A, B e C CORRIGIDOS (2026-06-08)** via TDD — Gap A em `CallTracker.attachOriginateResponse`; Gap B em `LeadStatusReconciler` (escopa só `DIALING`); Gap C em `PhonePromotionService` (não esgota lead se o fone que falhou ainda tem retentativas). Suíte do dialer **119/119** (`CallTracker.originateFailure` + `LeadStatusReconciler{,.reconcileAll}` + `PhonePromotionService.retries`). Diagnóstico fechado com evidência real (banco + Redis Stream + simulação/homologação ao vivo, ramal 6666). O painel do operador (relação por `agent_id`) dá vazão ao backlog de tabulações.

Contexto de investigação: campanha **1 ("Teste auto", AUTOMATIC, ACTIVE)**, leads #6 e #7 (simulação). Discagem real (`DIALER_DRY_RUN=false`), reaper com defaults (idade máx 1h, intervalo 5min), reserva TTL 120s, tick 5s.

---

## Resumo

| Gap | Sintoma | Causa-raiz | Tipos afetados | Severidade |
|---|---|---|---|---|
| **A** | Attempt fica preso em `ORIGINATED` quando o originate falha (agente/número não atende); fila só se recupera pelo TTL de 120s; linha-lixo permanente | `attachOriginateResponse` **não transiciona** o attempt em `response=Failure` (só grava `lastError`); `uniqueid=<unknown>`→null impede o Stream de correlacionar o Hangup | AUTOMATIC (comum), URA (comum), PREDICTIVE (raro) | ✅ CORRIGIDO (2026-06-08) |
| **B** | Lead atendido fica `IN_ATTENDANCE` e o reconciler o reconcilia aos 2 min **durante a tabulação** → fecha cedo demais (1 fone) ou **reabre e re-disca** (multi-fone, latente) | O `LeadStatusReconciler` protege a fase de CONVERSA (`ANSWERED` excluído) mas **não** a fase de TABULAÇÃO (pós-hangup: `dial_queue=COMPLETED` + `lead=IN_ATTENDANCE`); `_derive` tem precedência `pend>0 → READY` | AUTOMATIC/PREDICTIVE (com agente) | ✅ CORRIGIDO (2026-06-08) |
| **C** | Lead de **1 telefone** vira `INVALID` na **1ª** falha (NO_ANSWER), ignorando `max_attempts_per_phone` (fila fica `PENDING 1/3`, mas o lead morre → item órfão) | `promoteNextPhone` marca `INVALID` quando não há OUTRO telefone — ignorando que o fone que falhou ainda tem retentativas (reagendadas pelo `_failOrReschedule`); as 2 rotinas se contradizem | Todos (lead 1 fone); exposto p/ AUTOMATIC pelo fix do Gap A | ✅ CORRIGIDO (2026-06-08) |
| **D** | No Preditivo, chamada **abandonada na fila** gravava `extension` do "último ramal que a fila tocou" → relaciona um **agente a uma chamada que ninguém atendeu** (engana a auditoria/timeline) | O patch de `RINGING` persistia `extension=agentExtension` (capturado no `DialBegin`) **antes** de saber se atende; no Preditivo a fila toca vários ramais | PREDICTIVE (e URA por simetria); AUTOMATIC é correto (ramal-alvo direto) | ✅ CORRIGIDO (2026-06-08) |

A trava do agente durante a tabulação (DND + QueuePause `DIALER-TABULATION`) está **correta e independente** do `lead.status` — não é a fonte do problema do Gap B.

---

## Gap A — attempt órfão em `ORIGINATED` no originate que falha

### Como reproduz (simulação ao vivo, ramal 6666)

Dois originates do Automático, mesma campanha/ramal, ~2min de intervalo:

| | att-1 (#8) — agente NÃO atendeu | att-2 (#9) — agente atendeu |
|---|---|---|
| originate | 12:24:10 `[auto:originate] ext=6666 attempt=8` | 12:26:20 `attempt=9` |
| OriginateResponse | 12:24:40 (**+30s**) `originateResponse att-1 uniqueid=null response=Failure` | 12:26:22 `uniqueid=1780672845.38751 response=Success` |
| transição terminal | **NENHUMA** → fica `ORIGINATED` | `ANSWERED` → `HUNG_UP talk=4s` |
| recuperação da fila | só 12:26:15 `reservas vencidas: 1 → PENDING` (TTL 120s) | — |
| estado final no banco | **`ORIGINATED`, `uniqueid=NULL`, `ended_at=NULL`** (permanente) | `FINISHED` |

Custo: **~2min10s de tempo morto** entre o 1º disque e o re-disque, e uma linha de attempt que **nunca** será fechada.

### Causa-raiz (código)

- O Automático/URA originam com `fireAndForget: true` ([originate-extension.js](../src/pipeline/steps/automatic/originate-extension.js), [ura/originate.js](../src/pipeline/steps/ura/originate.js)) e **não esperam** a `OriginateResponse`.
- A `OriginateResponse` chega depois pelo AmiClient próprio → [`CallTracker.attachOriginateResponse`](../src/state/CallTracker.js) (linha ~172). Nela:
  - `uniqueid === "<unknown>"` (valor do Asterisk em originate que falhou) é tratado como `null` → o canal **nunca entra no índice `byLinkedId`** → o `Hangup` do Stream daquele canal **não casa** com nenhum attempt e é ignorado.
  - Em `response !== "Success"` ela **só grava `attempt.lastError`** — **não chama `_persistTransition`**. Todas as transições terminais (NO_ANSWER/FAILED) vivem no handler de eventos do **Stream**, que depende da correlação que nunca aconteceu.
- Resultado: attempt preso em `ORIGINATED`; a `dial_queue` só se recupera via `recoverExpiredReservations` (reserva vencida, 120s). O **deep reaper** (`reapStaleInFlight`) **não** limpa o attempt órfão porque faz JOIN por `dial_queue.last_attempt_id`, que passa a apontar para o attempt seguinte.

### Análogo entre os 3 tipos
- **AUTOMATIC** (`SIP/<ramal>`): comum — agente não atende → Failure/uid `<unknown>`. **Confirmado ao vivo.**
- **URA** (`SIP/TARIFADOR/<num>`): comum — número não atende; o branch URA→NO_ANSWER ([CallTracker:548](../src/state/CallTracker.js)) **nunca dispara** sem correlação.
- **PREDICTIVE** (`Local/<num>@EZSOFT`): raro — canal Local atende na hora (Success+uid real); no-answer do externo vem pelo Stream e é tratado. Só órfão em falha de criação do Local.

### Fix — ✅ APLICADO (2026-06-08)

Em `attachOriginateResponse`, quando `response !== "Success"` **e** `!attempt.uniqueid` (o caso órfão — Asterisk devolve `<unknown>`; o caso COM uniqueid real é deixado p/ o Stream terminalizar com desfecho preciso) **e** o attempt ainda está `ORIGINATED`/`REGISTERED`/`RINGING` e não-atendido → `attempt.state = "NO_ANSWER"` + `_persistTransition` → `dial_queue=FAILED` (reagenda/esgota) + `onAttemptFailed` (promove o próximo telefone), **na hora** (sem os ~2min do TTL de reserva). Decisão: desfecho fixo `NO_ANSWER` (não decodifica `reason`→BUSY/CONGESTION — todos caem em `dial_queue=FAILED`, mesmo efeito downstream; refino por reason é frágil e dispensável). Dedup por `_persistedState` evita dupla-transição se o Stream ainda correlacionar. Ponto único, type-agnostic → cobre os 3 tipos. Teste `test/CallTracker.originateFailure.test.js` (falha-sem-uniqueid→NO_ANSWER; sucesso não-transiciona; falha-tardia em ANSWERED não rebaixa). Suíte 114/114.

---

## Gap B — reconciler reabre/fecha o lead durante a TABULAÇÃO

### O ciclo correto da trava do agente (não é o problema)
- **Atende** → o dialer trava o agente: **DND (DBPut) + QueuePause `DIALER-TABULATION`** (todas as filas por padrão) — [DialerService.js:444-450](../src/DialerService.js).
- Durante a tabulação o agente fica `PAUSED` + DND **fail-closed** → `isAvailable=false`. O `ez-call-agent-events` **não tem auto-unpause** (só reage a `agent-unpause`).
- **Fim da tabulação** → **só** o PHP destrava (`delDnd` + `QueueUnpause`) — `DialerTabulationController` (ez-call-api). A tabulação também **cancela os telefones irmãos** PENDING/RESERVED/DIALING ([TabulationService.js:169](../src/services/TabulationService.js) / PHP `DialerTabulationController`).
- O `LeadStatusReconciler` **só faz `UPDATE lead.status`** — não toca DND/pausa. Logo, **não** é ele que "deixa chegar outra chamada" pela trava do agente.

### O problema
O `LeadStatusReconciler` ([src/services/LeadStatusReconciler.js](../src/services/LeadStatusReconciler.js)) protege a fase de CONVERSA mas deixa exposta a fase de TABULAÇÃO:

- **Falando:** `dial_queue=ANSWERED` → lead **excluído** do reconciler (exclui `RESERVED/DIALING/ANSWERED`).
- **Desligou (em tabulação):** `dial_queue=COMPLETED` (não-ANSWERED) + `lead=IN_ATTENDANCE` → **deixa de estar protegido**; aos 2 min (grace) vira candidato a "preso". O `_derive` então decide com precedência **`pend>0 → READY` ANTES de `comp>0 → COMPLETED`**:
  - **Lead 1-telefone (dado atual):** sem PENDING → `comp>0` → **COMPLETED**. Lead vira "concluído" enquanto o agente ainda tabula. Se a disposition depois for "callback/bloquear", houve estado transitório errado. *(Acontece hoje — lead #7: atendido 12:26:27, seria reconciliado ~12:28:27.)*
  - **Lead multi-telefone (latente):** o telefone irmão segue **PENDING** (irmãos só são cancelados **na tabulação**, não no atendimento) → `pend>0` → lead volta a **READY** → o irmão fica discável (o claim só barra irmão `RESERVED/DIALING`, não `COMPLETED`) → **segunda chamada ao mesmo lead, por outro agente, no meio da tabulação.**

> **Ressalva:** hoje todos os leads são 1-telefone (sem dado multi-fone), então o duplo-disque está **latente** (não reproduz com o dado atual), mas o caminho de código é real.

### Causa-raiz unificada
O reconciler trata `IN_ATTENDANCE` (fase de tabulação) como "preso", quando deveria deixá-lo **preso de propósito** — tabulação é dona desse lead. O lead deve ficar preso enquanto o agente está preso tabulando.

### Fix — ✅ APLICADO (2026-06-08)

O `LeadStatusReconciler` **deixou de reconciliar leads `IN_ATTENDANCE`** — agora escopa só `DIALING` (a classe do Gap A: nunca atendeu, travou antes da tabulação) nos 3 pontos: o SELECT de presos do `reconcile`, o `WHERE` do UPDATE (guarda contra corrida — nunca rebaixa um atendido) e o SELECT do `reconcileAll`. Quem fecha lead atendido é **só a tabulação** (Node `TabulationService` + PHP, que já cancelam os telefones irmãos). Testes: `test/LeadStatusReconciler{,.reconcileAll}.test.js` (escopo DIALING no SELECT/UPDATE/reconcileAll). **Teto de segurança (opção 2 — auto-fechar `IN_ATTENDANCE` abandonado após timeout longo): NÃO implementado** — escolhida a opção (1, mais simples): lead atendido-abandonado fica para a tabulação / ação de supervisor. Reabrir se aparecer demanda.

---

## Gap C — lead de 1 telefone esgotado na 1ª falha (`promoteNextPhone` × `_failOrReschedule`)

Achado na **homologação do Gap A** (2026-06-08): uma chamada não-atendida virou `NO_ANSWER` na hora (Gap A ✅), mas o **lead foi a `INVALID`** com `attempts_count=1` de `max_attempts_per_phone=3` — não respeitou as 3 tentativas.

Num `NO_ANSWER`, o `_persistTransition` dispara DUAS rotinas que se **contradizem**:
- **`_failOrReschedule`** (via `onStateChange`/`applyTransition`): `attempts_count < max` → `dial_queue` volta a **PENDING +retry_interval** (retenta o MESMO número). ✅ respeita `max_attempts_per_phone`.
- **`promoteNextPhone`** (via `onAttemptFailed`): procura OUTRO telefone do lead; se não há → marca o lead **`INVALID`**. ✗ ignora que o fone que falhou ainda tem retentativas.

Lead de **1 telefone**: a fila fica `PENDING 1/3` mas o lead vira `INVALID` → o item PENDING fica **órfão** (o claim exige `lead=READY`) → 2ª/3ª tentativas nunca acontecem. **Pré-existente** (afeta Preditivo também); o fix do Gap A **expôs** no Automático (agente-não-atende agora chega ao `promoteNextPhone`).

### Fix — ✅ APLICADO (2026-06-08)

`promoteNextPhone` passou a checar PRIMEIRO o `attempts_count` do telefone que falhou (lido do `dial_queue`; incrementado no `createAttempt`, **não-racy** vs o `_failOrReschedule` paralelo). Se `< max_attempts` → **no-op**: garante o lead em `READY` (estado p/ o claim pegar a retentativa) e retorna `{exhausted:false}` — não promove nem esgota. Só quando o fone está esgotado (`>= max`) é que promove o próximo / marca `INVALID`. Teste `test/PhonePromotionService.retries.test.js` (3 casos: tem-retentativa→READY; esgotado-sem-outro→INVALID; esgotado-com-outro→promove). Suíte 119/119.

**Limitação conhecida ("fix 2") — ⏸️ DEFERIDA (2026-06-08):** no AUTOMATIC, o agente não atender consome 1 tentativa do telefone (que nunca foi discado). Ideal seria não penalizar o telefone. **Decisão: deferir** — com roster multi-agente a re-discagem cai naturalmente em OUTRO agente (distribuição emergente do pacing); o "loop no mesmo agente" é artefato do teste de 1 ramal. fix2 + auto-pausar-agente-ausente = refinamento futuro CONJUNTO, só se o caso degenerado (todos ausentes derrubando leads sem discar) aparecer em prod.

## Gap D — `extension` relacionado a chamada NÃO atendida (Preditivo)

### O problema
No Preditivo a fila distribui para VÁRIOS ramais em sequência. O attempt persistia `extension` já no `RINGING` (= o membro que a fila estava tocando, capturado no `DialBegin`). Se a chamada abandonava sem atendimento, esse `extension` ficava gravado — **relacionando um agente a uma chamada que ninguém atendeu**. O `agent_id` já era `NULL` corretamente (carimbo de agente só no atendimento); o `extension` é que mentia.

**Prova (dedutível do dado, sem log):** lead 13 → att#19 abandonada `ext=6666 agent_id=NULL` vs att#20 atendida `ext=6666 agent_id=2`. Ou seja: `extension`="tocou", `agent_id`="atendeu".

### Causa-raiz (código)
`CallTracker._stateToPatch`, case `RINGING`: `extension: attempt.agentExtension || null` — persistia o `agentExtension` (vindo do `DialBegin`) antes de qualquer atendimento.

### Análogo entre os 3 tipos
- **AUTOMATIC** (`directExtension=true`): disca 1 ramal específico → `extension` no RINGING é o ramal-alvo, **legítimo mesmo sem atender** (vira o "ramal X · agente não atendeu" do `AGENT_NO_ANSWER`). **Mantém.**
- **PREDICTIVE/URA** (`directExtension=false`): a fila toca vários / não há agente → `extension` no RINGING é arbitrário. **Não gravar.**

### Fix — ✅ APLICADO (2026-06-08)
No case `RINGING`, `extension` só é gravado quando `attempt.directExtension`; no Preditivo/URA fica `NULL` no RINGING e só é gravado no **`ANSWERED` (AgentConnect = quem conectou)**. TDD `test/CallTracker.agentExtension.test.js` (+3 casos: Preditivo-não-no-RINGING / Preditivo-no-ANSWERED / Automático-preserva). Backfill dos dados antigos: `UPDATE dialer_campaign_call_attempts SET extension=NULL WHERE campaign_id=<preditiva> AND answered_at IS NULL` (não tocar campanha Automática). Suíte **124/124**.

## Validação cross-tipo AO VIVO (2026-06-08)
Gaps A/C + Gap D + carimbo `AGENT_NO_ANSWER` homologados ao vivo. URA: ciclo já fechado antes (via `Newstate=Up`); Gap A/C são compartilhados.

- **Automático** — lead 11: 3× agente-não-atende (`AGENT_NO_ANSWER`) → `INVALID` (3/3). Gap A dispara (originate do ramal falha sem uniqueid).
- **Preditivo** — lead 13: abandono na fila → retry → agente atendeu → `COMPLETED`. lead 14: 3× `ABANDONED_IN_QUEUE` → `INVALID` (3/3). **lead 16 (2 ramais): att abandonada `extension=NULL` (Gap D vivo) + att atendida `extension=8888 agent_id=3` → `COMPLETED`.** **Gap A NÃO dispara** no Preditivo (originate do `Local` tem sucesso; a falha vem pelo Stream — confirma que Gap A é o caminho raro lá).

**Conclusão:** Gap A é type-agnostic mas raro fora do Automático; Gap C + o modelo lead/`dial_queue` são compartilhados (esgotamento/retry coerentes nos 3 tipos); carimbo `AGENT_NO_ANSWER` e fix 2 são **exclusivos do Automático** por topologia (agente-primeiro). **Pendência de display (a decidir):** unificar status `CANCELED`→"Abandonada" quando `failure_reason` começa com `ABANDONED_IN_QUEUE` (abandono de fila vem ora ABANDONED ora CANCELED — depende de quem desliga primeiro).

## Relação com a próxima linha de trabalho
A feature do **painel do operador** (listar chamadas sem tabulação + tabular pelo painel) + a **timeline de auditoria do lead** (admin, clicar no lead → tentativas por data/status/agente/desfecho) tornam estes cenários **visíveis** — foi nela que o Gap D foi achado (ramal aparecendo em chamada abandonada). Spec/plano da timeline: `ez-call-frontend/docs/superpowers/{specs,plans}/2026-06-08-lead-audit-timeline*`.
