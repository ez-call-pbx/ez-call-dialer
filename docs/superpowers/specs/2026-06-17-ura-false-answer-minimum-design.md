# URA — Regra de "answer mínimo" (descarte de answer falso) — Design

**Data:** 2026-06-17
**Serviços:** ez-call-dialer (núcleo), ez-call-api (seed do setting). Frontend: ZERO código — a tela Configurações→Discador é data-driven (renderiza por `type`), então o setting `type='Number'` aparece sozinho.
**Status:** design aprovado; não implementado. Workspace não é git → não commitado.

## Contexto / Motivação

Operadoras móveis frequentemente devolvem *answer supervision* falso: sinalizam "atendido" (`cdr.billsec ≈ 1`) quando o celular **não foi atendido de verdade** (caixa postal, indisponível, número que atende e cai). Diagnosticado ao vivo na campanha 5 (2026-06-16): o mesmo número deu `billsec=1` (3×, não atendido) e depois `billsec=16` quando atendido de fato. Ver [[project_dialer_retry_interval_frozen]].

No discador, o impacto depende do tipo:
- **URA:** o atendimento é detectado pelo `Newstate=Up` do canal raiz. Um answer falso vira `HUNG_UP` → `_stateToPatch` marca o lead **`COMPLETED`** ([CallTracker `_stateToPatch` case HUNG_UP]) → **o lead é dado como contatado e nunca mais é discado**. É o dano mais grave e silencioso.
- **Automático:** answer falso poderia contar como atendimento, mas o agente já foi travado (DND + tabulação) no atendimento — reclassificar exigiria desfazer isso. **Fora de escopo** (decisão).
- **Preditivo:** o answer falso vira `ABANDONED_IN_QUEUE` (não passa pelo caminho `ANSWERED → HUNG_UP`), então a regra de duração não o alcança. **Fora de escopo** — já é falha→retry, e a reciclagem de `ABANDONED` (trilha separada, já implementada) cobre.

**Escopo desta feature:** somente **URA sem atendimento de agente**.

## Decisões

| Tema | Decisão |
|---|---|
| Escopo | Só URA, e somente quando **não** houve atendimento de agente (`!_uraAgentAnswered`) |
| Configuração | Setting **global** `settings(prefix='dialer', name='ura_min_answer_seconds')`, ajustável pelo admin (coerente com `trunk_prefix`/`did`, que também são globais e do tronco) |
| Valor padrão | **2 segundos** |
| Desligar | Limiar `0` → regra inerte (nenhuma chamada dura < 0) |

## Comportamento

Quando uma chamada de URA atendida termina (`HUNG_UP`) tendo durado **menos que o limiar** e **não foi atendida por agente**, é reclassificada como *answer falso*:

- `status` do attempt: `NO_ANSWER`
- `failure_reason`: `'FALSE_ANSWER'` (distingue nos relatórios / contagens)
- `answered_at`: **limpo (NULL)** — não houve contato real; senão contaria como "contatado" (a reciclagem usa `answered_at IS NOT NULL` como definição de contato)
- `talk_seconds`: mantido (evidência da duração curta)
- fila (`dial_queue`): `FAILED` → cai no `CallAttemptRepository._failOrReschedule` (retry se houver tentativa, senão esgota), idêntico a um `NO_ANSWER` comum
- lead: `READY`

**Efeito:** o lead não vira `COMPLETED` (não some), continua sendo discado, e — como `NO_ANSWER` está na whitelist de reciclagem (`DialerRecycleController::$autoOutcomes`) — fica elegível à reciclagem. As trilhas se encaixam.

Fora desse caso, o comportamento atual do `HUNG_UP` (FINISHED / lead `COMPLETED` para URA) permanece **intacto**.

## Onde no código

### ez-call-dialer

- **`CallTracker._stateToPatch`, `case "HUNG_UP"`** — guarda no topo do case:
  ```
  if (attempt.kind === "URA" && !attempt._uraAgentAnswered && this._isUraFalseAnswer(attempt)) {
    return <patch NO_ANSWER puro> (ver abaixo);
  }
  ```
  `_isUraFalseAnswer(attempt)` = `attempt.talk_time_sec != null && this.uraMinAnswerSec > 0 && attempt.talk_time_sec < this.uraMinAnswerSec`.

  **Patch = espelhar o desfecho `NO_ANSWER`, não o `HUNG_UP`.** Como `answered_at` será limpo, o patch **não** pode incluir `ring_seconds`/`queue_wait_seconds`/`bridged_at` (que `_timingFields` deriva de `answered_at`) — senão o registro fica com `answered_at=null` mas `bridged_at` preenchido (contradição). O patch carrega: `status='NO_ANSWER'`, `failure_reason='FALSE_ANSWER'`, `answered_at=null`, `ended_at=hangup_at`, `total_seconds`/`hangup_cause` (campos de não-atendida) e `talk_seconds=talk_time_sec` **preservado como evidência** da duração curta (única assimetria intencional vs. um NO_ANSWER comum). `dialQueueStatus='FAILED'`, `leadStatus='READY'`. A forma exata (zerar `attempt.answered_at` em memória antes de `_timingFields`, ou montar os timing fields à mão) fica para o plano de implementação. Nenhum outro caminho do CallTracker muda.
- **`CallTracker`** ganha o campo `uraMinAnswerSec` (default 2), com setter usado pelo DialerService.
- **`SettingsRepository.getDialerConfig()`** — além de `trunkPrefix`/`did`, lê `ura_min_answer_seconds` (mesmo `prefix='dialer'`) → retorna `uraMinAnswerSec` (Number, fallback 2 se ausente/NaN).
- **`DialerService` / `DialerPipeline.runTick`** — após ler `tick.deps.dialerConfig`, propaga `dialerConfig.uraMinAnswerSec` ao `callTracker` (setter). Relido por tick → mudança no setting reflete sem restart (mesma cadência do `trunk_prefix`).

### ez-call-api

- **Seed:** linha `settings(prefix='dialer', name='ura_min_answer_seconds', value='2')` em `ez-call-mysql/init-db/01-init-db.sql` (instalação nova) **+** INSERT idempotente `WHERE NOT EXISTS` para base existente (mesmo padrão do `trunk_prefix`/`did`).
- **Leitura/escrita** via o `SettingController` genérico já existente (`/system/settings/`), igual a `trunk_prefix`/`did`.

### ez-call-frontend

**Nenhuma alteração de código.** A tela Configurações → Discador é data-driven (`src/views/Settings.tsx` → `modules/settings/settings-section-card.tsx` → `modules/settings/setting-field.tsx`, que escolhe o input por `setting.type` num `switch`; `type='Number'` → `<NumberInput>`). Um setting `prefix='dialer'`, `type='Number'` renderiza sozinho, com label=`title` e tooltip=`description`. Basta o seed (abaixo) com os metadados corretos.

## Bordas / segurança

- `talk_time_sec` nulo → **não** reclassifica (fail-safe: só age com evidência de duração).
- Limiar `0` (ou ausente/inválido → default 2) → regra inerte.
- Agente atendeu na URA→fila (`_uraAgentAnswered === true`) → **não** reclassifica; preserva o fluxo com agente (sem necessidade de destravar DND/tabulação). Na prática uma URA→fila atendida por agente dura > 2s; a guarda é defesa explícita.
- A reclassificação só ocorre no `HUNG_UP` (depois do fim da chamada) — não há corrida com o `Newstate=Up`/`onAnswered`.

## Não-objetivos

- Detecção de answer real **antes** de discar/tocar (AMD / análise de progresso no dialplan) — caminho arquitetural mais pesado, não abordado aqui.
- Automático e Preditivo (ver Contexto).
- Mudança em relatórios: `NO_ANSWER` já é tratado; `failure_reason='FALSE_ANSWER'` apenas enriquece.

## Testes

`node --test` no dialer (CallTracker), com `uraMinAnswerSec` injetado:
1. URA `HUNG_UP`, `talk_time_sec < 2`, sem agente → patch `NO_ANSWER` + `FALSE_ANSWER` + `answered_at=null` + fila `FAILED` + lead `READY`.
2. URA `HUNG_UP`, `talk_time_sec >= 2` → `FINISHED` / lead `COMPLETED` (inalterado).
3. URA `HUNG_UP`, `_uraAgentAnswered=true`, `talk_time_sec < 2` → inalterado (não reclassifica).
4. `uraMinAnswerSec = 0` → inalterado (regra desligada).
5. Não-URA (`kind` ausente) `HUNG_UP` curto → inalterado.
6. `talk_time_sec = null` → inalterado (fail-safe).

Validação ao vivo do usuário: URA real apontando para número que devolve answer falso (billsec≈1) → lead deve terminar `NO_ANSWER`/`FALSE_ANSWER` e seguir discável, não `COMPLETED`.

## Arquivos afetados (estimativa)

- `ez-call-dialer/src/state/CallTracker.js` (guarda + campo/setter)
- `ez-call-dialer/src/repositories/SettingsRepository.js` (lê `ura_min_answer_seconds`)
- `ez-call-dialer/src/DialerService.js` e/ou `src/pipeline/DialerPipeline.js` (propaga ao CallTracker por tick)
- `ez-call-dialer/test/CallTracker.*.test.js` (novos casos)
- `ez-call-mysql/init-db/01-init-db.sql` (seed + INSERT idempotente)
- ez-call-frontend: **nenhum** — data-driven pelo setting (`type='Number'` renderiza automaticamente)
