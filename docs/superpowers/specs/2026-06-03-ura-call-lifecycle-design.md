# Discador — Ciclo de vida da chamada URA (broadcast) + `trunk_prefix` obrigatório — Design

> **Status:** aprovado (2026-06-03). Próximo passo: `writing-plans`.
> **Escopo:** `ez-call-dialer` (CallTracker + StreamListener + ura/originate) — núcleo; `ez-call-api` (PHP) + `ez-call-frontend` apenas para o item B (prefixo obrigatório). **Sem migração de schema.** Não mexe no dialplan do Asterisk.

## Problema

Numa chamada de URA o dialer origina `SIP/TARIFADOR/<prefixo><número>` e, ao atender, o canal cai no contexto da URA (`ivr-N,s`). **Não há perna de agente.** O `CallTracker` só reconhece "atendida" via `AgentConnect` (fila) ou `BridgeEnter` (Automático/discagem direta) — nenhum dos dois ocorre na URA. Consequência (bug observado ao vivo, campanha 9, attempt 57):

1. O attempt nasce `ORIGINATED` e **nunca transiciona** — no `Hangup` sem `answered_at`, o ramo "hangup sem atendimento" deixa `attempt.state` em `"ORIGINATED"` (que é truthy), e `_stateToPatch("ORIGINATED")` **não tem case** → retorna `null` → nada é gravado no banco.
2. A `dialer_campaign_dial_queue` nunca recebe status terminal do tracker; volta a `PENDING` pela expiração de reserva → **a lead fica "discando" eternamente**, sem disposição e sem erro visível.

Vale para **toda** chamada URA, não só para a do "atendimento falso" que disparou a investigação.

## Decisões (tomadas no brainstorming)

- **"Atendida" numa URA = canal ir a `Up`** (`Newstate=Up` no canal raiz). Qualquer `Up` conta como atendida (não há agente; a URA tocou). Decisão consciente de simplicidade, viabilizada por B (prefixo obrigatório reduz atendimento-falso).
- **Desfecho espelha Preditivo/Automático:** atendida → ao desligar, `FINISHED` + `dial_queue COMPLETED` + lead `COMPLETED` (não disca de novo). Não-atendida (BUSY/NOANSWER/CONGESTION) → `dial_queue FAILED` → `PhonePromotion` (próximo telefone do lead) + reagenda até `max_attempts` → esgotou → lead `INVALID`.
- **`trunk_prefix` obrigatório em campanha URA** (item B): validação no save (backend + frontend) + gate em runtime ("sem prefixo não disca"). Aceita-se a limitação multi-DDD por ora (um prefixo por campanha só serve a números de 1 DDD/tipo). A solução "boa" (contexto de dialplan `[dialer-ura-out]` que deriva o prefixo por número) fica documentada como **evolução futura**, fora deste escopo.
- **Cenário "URA transfere para fila/agente" está FORA de escopo** — confirmado que as URAs do produto são só informativas/voice-broadcast. Mantém-se apenas uma **guarda defensiva** (log) caso aconteça.
- **DTMF não é rastreado** pelo dialer (é lógica de dialplan). O dialer registra "atendeu e terminou", não "o que a pessoa digitou".

## Componentes

### A — Ciclo de vida URA (núcleo, no `ez-call-dialer`)

**A.1 — Marcação do attempt como URA (`src/pipeline/steps/ura/originate.js`).**
No `callTracker.register({...})`, passar uma marca de tipo, ex.: `kind: "URA"` (ou `noAgentLeg: true`). É o discriminador que liga o ramo URA no tracker. Os outros `register` (07-originate, automatic, CallOriginatorService) **não mudam**.

**A.2 — `StreamListener` passa a repassar `Newstate` (`src/listeners/StreamListener.js`).**
Hoje o whitelist (`isInteresting`) não inclui `Newstate`. Adicionar `eventName === "Newstate"`. Justificativa: nos eventos publicados deste Asterisk, `DialBegin`/`DialEnd` saem **sem `linkedid`** (são descartados em `handleAmiEvent` por `if (!linkedid) return`), enquanto `Newchannel`/`Newstate`/`Hangup` trazem `linkedid`. Logo, o sinal confiável de "atendeu" na URA é o `Newstate=Up`. O `handleAmiEvent` descarta `Newstate` de `linkedid` desconhecido (custo desprezível).

**A.3 — Ramo URA no `CallTracker.handleAmiEvent` (`src/state/CallTracker.js`).**
Guardado por `attempt.kind === "URA"`:

| Evento (no `linkedid` do attempt) | Condição | Transição |
|---|---|---|
| `Newstate` | `ChannelStateDesc==="Up"` (ou `ChannelState===6`), canal raiz, e `!attempt.answered_at` | `answered_at = now`; `state = "ANSWERED"`. **Não** chama `onAnswered` (sem agente). |
| `Hangup` | `uniqueid===linkedid` **e** `answered_at` setado | `hangup_at=now`; `talk_time_sec = hangup−answered`; `state="HUNG_UP"`. **Não** chama `onCallEnded` (sem `agentExtension`). |
| `DialEnd` | `dialstatus ∈ {BUSY,NOANSWER,CONGESTION,CANCEL}` e `!answered_at` | `state = <dialstatus normalizado>` (reusa o handler atual). |
| `Hangup` | `uniqueid===linkedid` **e sem** `answered_at` | se estado ainda é `ORIGINATED/REGISTERED` (nenhum DialEnd capturou motivo) → **`state="NO_ANSWER"`** (correção do bug: hoje fica `ORIGINATED`). |

**A.4 — `_stateToPatch` ciente de URA (`src/state/CallTracker.js`).**
O mapa estado→colunas precisa de um tratamento URA para não herdar semântica de agente:
- `ANSWERED` (URA): `attempt.status="ANSWERED"`, `answered_at`; `dialQueueStatus="ANSWERED"` (só para **sair do conjunto reclamável** por expiração de reserva durante a URA); `leadStatus=null` (sem `IN_ATTENDANCE` — não há atendimento de agente).
- `HUNG_UP` (URA): `attempt.status="FINISHED"`, `ended_at`, `talk_seconds`; `dialQueueStatus="COMPLETED"`; `leadStatus="COMPLETED"` (broadcast concluído; difere do Preditivo que deixa `null` p/ tabulação).
- `NO_ANSWER/BUSY/CONGESTION/CANCEL` (URA): igual ao fluxo atual — `dialQueueStatus="FAILED"`, `leadStatus="READY"` → dispara `onAttemptFailed` (PhonePromotion).

A discriminação URA pode ser por um campo no `attempt` (`kind`) lido dentro de `_stateToPatch`/`_persistTransition`, ou por um pequeno mapa paralelo; o plano escolhe a forma mais limpa preservando os outros tipos intactos.

**A.5 — Guarda defensiva do cenário 4.**
Se um attempt `kind:"URA"` receber `QueueCallerJoin` ou `AgentConnect`, logar `warn("[tracker] URA transferida p/ fila — fluxo não suportado neste design")` e **não** forçar fechamento no `Up`. Sem desenhar o handoff (fora de escopo); só evita corromper estado e deixa rastro.

### B — `trunk_prefix` obrigatório em campanha URA

- **Backend (`ez-call-api`, `DialerCampaignController` create/update):** se `dialer_type==="URA"` e `type_config.trunk_prefix` ausente/vazio → **422** (`"Campanha URA exige prefixo de operadora (trunk_prefix)."`). PHP 7.4.
- **Backend — ativação (`DialerCampaignController::status`):** transição **→ ACTIVE** de campanha URA sem `trunk_prefix` → **422** (`"Configure o prefixo de operadora (trunk_prefix) antes de ativar esta campanha URA"`). Fecha o gap do toggle de status (que NÃO passa por `validate()`), evitando "campanha ativa que não disca". Pausar/Restaurar/etc. não são afetados (só o alvo `ACTIVE`). O front já exibe o erro via toast (`changeStatusAction` lança em erro). Adicionado em 2026-06-03 após o brainstorming.
- **Frontend (`ez-call-frontend`, aba URA do modal de campanha):** campo `trunk_prefix` **obrigatório** (Zod `discriminatedUnion` do ramo URA + UI `required`). Mensagem clara.
- **Runtime (`ez-call-dialer`, gate no `DialerPipeline.runTick`, junto do gate de janela):** campanha URA sem `trunk_prefix` → não disca; `pacing.formula="URA sem trunk_prefix (obrigatório)"`, `toDial=0`. Protege campanhas criadas antes da regra. Lê o `trunk_prefix` do `type_config` que o `CampaignRepository` já expõe.

## Fluxo de dados

`AMI → ez-call-ami-events → stream:call:events → StreamListener (whitelist + Newstate) → CallTracker.handleAmiEvent (ramo URA) → _persistTransition → onStateChange → CallAttemptRepository.applyTransition → UPDATE dialer_campaign_call_attempts + dialer_campaign_dial_queue + dialer_campaign_leads`. Mesmo trilho de hoje; ganha eventos `Newstate` e o ramo URA. Retry/exhaust reusam `onAttemptFailed → PhonePromotionService` (já existente).

## Tratamento de erros / edge cases

- **Atendimento falso** (raro com prefixo correto): registrado como atendida curta — visível por `talk_seconds`≈0–2s nos relatórios (responde "como saber se deu erro"). **Sem** heurística de duração mínima neste escopo (YAGNI; evolução possível).
- **Volume de `Newstate`:** `handleAmiEvent` descarta por `linkedid` desconhecido — sem impacto.
- **Reserva expira durante URA longa:** `dialQueueStatus="ANSWERED"` no `Up` tira a linha do conjunto reclamável (`status IN ('RESERVED','DIALING')`) → não re-disca no meio da chamada.
- **`countActive` (pacing URA):** já conta só estados em-voo (`ORIGINATED/REGISTERED/RINGING/ANSWERED`); chamada URA atendida que nunca chega a `CLOSED` é purgada pelos `PURGEABLE_TERMINAL_STATES` (inclui `HUNG_UP`). Inalterado.
- **Campanha URA antiga sem `trunk_prefix`:** o gate de runtime impede discagem (não quebra; só não disca, com motivo no pacing).

## Não-objetivos (YAGNI)

- Handoff **URA → fila → agente** (cenário 4): lock de agente, push de tabulação, dupla noção de "atendido". Fora de escopo (confirmado que não se usa).
- Captura de **DTMF** / o que a pessoa digitou na URA.
- **AMD** (detecção de secretária eletrônica).
- Prefixo automático via **contexto de dialplan `[dialer-ura-out]`** (solução "boa" do problema B) — documentado como evolução; exige edição no Asterisk + validação de nº de CDRs.
- Heurística de **duração mínima** para classificar atendimento-falso.

## Testes / gates

- **Unit (`ez-call-dialer`, espelha `test/CallTracker.*`):**
  - URA: `Newstate Up` → `ANSWERED` (sem `onAnswered`).
  - URA: `Hangup` após `Up` → `FINISHED`/`dial_queue COMPLETED`/`lead COMPLETED` (sem `onCallEnded`).
  - URA: `Hangup` sem `Up` (e sem DialEnd) → `NO_ANSWER`/`dial_queue FAILED` → `onAttemptFailed` chamado.
  - URA: `DialEnd BUSY/NOANSWER/CONGESTION` → estado correspondente → `FAILED`.
  - Guarda: attempt URA recebe `AgentConnect`/`QueueCallerJoin` → loga warn, não fecha no `Up`.
  - Regressão: attempt de **fila/Automático** não é afetado pelo `Newstate` nem pelo ramo URA.
- **Backend:** campanha URA sem `trunk_prefix` → 422 (create e update); **ativar (→ ACTIVE) URA sem `trunk_prefix` → 422** (pausar/restaurar não bloqueiam). Smokes validados ao vivo em 2026-06-03.
- **Lint/typecheck:** `node --check` nos arquivos do dialer; `php -l` no controller; `npx tsc --noEmit` no front.
- **E2E (`localhost:88` + número real com prefixo):** cria URA → disca → atende → desliga → lead **Concluído** (sai de "discando"); número que não atende → retry → `INVALID` após `max_attempts`; salvar campanha URA sem prefixo → bloqueado.

## Arquivos afetados

**Modificar (`ez-call-dialer`):** `src/pipeline/steps/ura/originate.js` (marca `kind:"URA"`), `src/listeners/StreamListener.js` (whitelist `Newstate`), `src/state/CallTracker.js` (ramo URA: `Newstate Up`→ANSWERED, hangup-sem-answer→NO_ANSWER, `_stateToPatch` URA, guarda cenário 4), `src/pipeline/DialerPipeline.js` (gate runtime `trunk_prefix`). Testes em `test/`.
**Modificar (`ez-call-api`):** `App/Controller/DialerCampaignController.php` (`validate()` exige `trunk_prefix` em URA no create/update; `status()` bloqueia ativação → ACTIVE de URA sem `trunk_prefix`).
**Modificar (`ez-call-frontend`):** form de campanha (campo `trunk_prefix` required no ramo URA do Zod + UI).
