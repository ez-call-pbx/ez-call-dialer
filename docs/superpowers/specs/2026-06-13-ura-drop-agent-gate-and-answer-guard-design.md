# URA — remover gate de agentes + guard de agente no atendimento (Opção A)

**Data:** 2026-06-13
**Status:** desenho aprovado, em implementação
**Serviços:** `ez-call-dialer` (Node) · `ez-call-frontend` · `ez-call-api` (PHP)

## Problema

A campanha URA expõe "Exigir agentes disponíveis" (`type_config.require_agents`) + "Mínimo de agentes disponíveis" (`min_available_agents`). O gate da URA conta o roster **`dialer_campaign_agents`** (`getActiveAgentExtensions`), que é o roster do **Automático** e fica **vazio** para URA→fila. Resultado real (campanha 3): `require_agents=true`, roster=0 → `gateClosed = (0 < 1) = true` → **`toDial=0` → a URA não disca nunca**. E quem de fato atende a URA→fila são **membros da FILA** (ex.: ramal 6666), que não estão no roster.

Causa de fundo: o gate roda **antes de originar**, mas o destino (qual fila, ou nenhuma) só se decide **depois** que o humano atende e navega o IVR — conhecimento que vive no dialplan do IVR, invisível ao dialer. Uma URA pode ramificar em N filas ou nenhuma → "contar a fila" é indefinível no pré-originate.

## Decisão (Opção A)

1. **Remover o gate de agentes da URA.** A URA é paceada **só** por `max_parallel_calls − chamadas ativas`. A proteção "não jogar gente em fila vazia" passa a viver na **fila do Asterisk** (`joinempty`/`leavewhenempty`), que sabe por-ramo em runtime.
2. **`dialer_campaign_agents` é exclusivo do Automático.** Não influencia URA nem Preditivo (que roteiam por fila; o roster efetivo é o da fila).
3. **Guard de agente no atendimento.** Ao soltar o vínculo, a fila pode tocar um **ramal não-agente** (sem painel → nunca tabula → ficaria preso em pausa/DND eternos). Então, no atendimento, só dispara card + tabulação + trava (QueuePause+DND) quando o ramal é **agente E está logado no painel**. Caso contrário, trata como chamada comum (sem trava) e marca `failure_reason='ANSWERED_NO_TABULATION'`.

## Princípio — 3 camadas desacopladas

| Camada | Pergunta | Dirigida por | Olha vínculo/fila? |
|---|---|---|---|
| 1. Discar? | "origino agora?" | `max_parallel_calls − ativas` | não |
| 2. Notificar + tabular + travar? | "um humano-agente atendeu?" | atendimento real + **guard** | não (olha `agents` + login, não vínculo) |
| 3. Agente da campanha? | métricas/roster | quem atendeu (`attempts.agent_id`) | não |

## Guard de agente (regra exata)

No **ponto único de atendimento** (`DialerService._handleAnswered`, hook `onAnswered` — cobre URA→fila, Preditivo e Automático):

```
eligible = (ramal resolve para agent_id em `agents`)  E  (agentStateService.getState(ramal) !== "OFFLINE")

eligible  → carimba {agent_id, extension}; TRAVA (DND+QueuePause DIALER-TABULATION); PUBLICA dialer-call(answered) → card+modal
!eligible → carimba {extension, failure_reason='ANSWERED_NO_TABULATION', agent_id se resolvido}; SEM trava, SEM publish
```

- O `agent_id` já é resolvido hoje nesse ponto (Redis `app:Agent:active:<ext>` → fallback `SELECT id FROM agents`). Reusar.
- "Logado no painel" = `AgentStateService.getState(ext) !== 'OFFLINE'` (login event existe). Backstop do WS: se o painel cair entre o card e a tabulação, o `GET /painel-agentes/dialer/pending-tabulations` re-exibe ao reconectar. Não-agente nunca aparece lá (é por `agent_id`) → por isso não pode travar.
- A ordem importa: **guard ANTES da trava** (travar e descobrir depois prenderia o ramal).

### Marcador `ANSWERED_NO_TABULATION`

- Vai em `dialer_campaign_call_attempts.failure_reason` (mesmo padrão dos marcadores `AGENT_NO_ANSWER`/`REAPED_STUCK_*`). **Sem migration.**
- `disposition_id` fica **NULL** (não inventa disposition sintética — disposition é desfecho configurado/escolhido por humano).
- `extension` = ramal que atendeu; `agent_id` = preenchido se for agente conhecido (mesmo não logado), senão NULL.
- **Sobrevive ao fim da chamada:** `CallTracker._stateToPatch` (HUNG_UP→FINISHED) NÃO toca `failure_reason` → o marcador persiste. Lead encerra pelo ciclo normal (URA→fila answered: HUNG_UP → lead COMPLETED via `kind==='URA'`).
- Relatório deriva: `answered_at IS NOT NULL AND disposition_id IS NULL AND failure_reason='ANSWERED_NO_TABULATION'`.

## Mudanças por componente

### Dialer (`ez-call-dialer`)
- **`src/pipeline/steps/ura/availability.js`** — remover o bloco `if (tc.require_agents) {...}` (gate). `toDial = max(0, maxParallel − active)`. Mantém o warn de `max_parallel_calls` ausente. `campaign.availability.source` volta a `"ura"` fixo.
- **`src/DialerService.js` `_handleAnswered`** — introduzir `eligible` (agent_id resolvido **E** `getState!==OFFLINE`). Eligible → fluxo atual (carimba dono + trava + publish). Não-eligible → carimba `extension`+`failure_reason='ANSWERED_NO_TABULATION'`(+agent_id se houver), **return** sem travar/publicar. Log explicativo.

### Frontend (`ez-call-frontend`)
- **`modules/dialer/campaigns/campaign-form.tsx`** — remover o `Switch` "Exigir agentes disponíveis" + o `NumberInput` "Mínimo de agentes disponíveis" da aba URA; remover `requireAgents` (watch) e o tratamento de `require_agents`/`min_available_agents` em `handleTypeChange` (URA passa a só garantir `ivr_id` + `max_parallel_calls`).
- **`modules/dialer/campaigns/campaign-validation.ts`** — em `uraSettings`: remover `min_available_agents` e `type_config.require_agents` (sobra `ivr_id` + `max_parallel_calls` + `sharedSettings`).
- **`views/DiscadorCampanhaDetalhe.tsx`** — `showAgents` deixa de derivar de `require_agents`; passa a `dialerType === "AUTOMATIC"` (vínculo é só do Automático). URA/Preditivo → sem aba Agentes.
- **`modules/dialer/campaign-detail/tab-overview.tsx`** — remover a `SettingsRow` "Mínimo de agentes disponíveis" (conceito morto).

### Backend (`ez-call-api`)
- Nenhuma mudança obrigatória: não há validação que exija `require_agents`/`min_available_agents` na URA. O default `min_available_agents=1` em `DialerCampaignController::defaultSettings()` e as colunas/`type_config` legados **ficam** (ignorados). Sem migration.

## Matriz de comportamento

| Cenário | Disca? | Card | Modal | Pausa+DND | Attempt / Lead |
|---|---|---|---|---|---|
| URA pura (sem fila/agente) | ✅ (pace) | — | — | — | ciclo URA (contatado) |
| URA→fila, agente logado atende | ✅ | ✅ | ✅ | ✅ destrava ao salvar | `disposition_id` da tabulação |
| URA→fila, ramal não-agente atende | ✅ | ❌ | ❌ | ❌ | `failure_reason=ANSWERED_NO_TABULATION`, `agent_id=NULL`, `extension`=ramal, lead contatado |
| URA→fila, agente com painel fechado atende | ✅ | ❌ | ❌ | ❌ | idem (com `agent_id` preenchido) |
| URA→fila, fila vazia | ✅ | — | — | — | tratado pela fila (`joinempty`/`leavewhenempty`) |

## Compatibilidade

Sem migration. Campanhas URA existentes mantêm `require_agents`/`min_available_agents` no banco (ignorados). Efeito prático: campanha 3 destrava e passa a discar paceada por `max_parallel_calls`.

## Riscos / atenção

- Some a proteção "fila vazia" do lado do dialer (trade-off consciente → fila do Asterisk).
- Guard ANTES da trava (ordem).
- Bug fantasma (chamada-muda) é pré-existente e não é tocado aqui (risco menor na URA — cliente já navegou o IVR).

## Verificação

- Dialer: `node --test` (availability sem gate; guard: `agent_id` nulo → sem trava/publish + marcador; agente logado → fluxo completo). Restart do container (nodemon hot-reload já cobre `.js`).
- Frontend: `npx tsc --noEmit` limpo; modal URA sem os 2 campos; detalhe URA sem aba Agentes.
- Backend: `php -l`.
- Ao vivo (usuário): campanha 3 discando; agente logado → card+tabulação+trava (como o 42); ramal não-agente como membro da fila → **não trava** (teste-chave) + attempt marcado `ANSWERED_NO_TABULATION`.

## Fora de escopo

- Opção B (declarar fila-alvo). · `joinempty/leavewhenempty` nas filas (operacional). · Rótulo de relatório "atendido sem tabulação" (futuro).
