# Notificação de chamada do discador ao agente (toque → card, atendimento → modal)

- **Data:** 2026-06-12
- **Status:** ✅ **IMPLEMENTADO + validado ao vivo (2026-06-12).** Plano executado (subagent-driven; dialer 140/140 testes + frontend tsc limpo). O 1º teste ao vivo revelou e corrigiu 2 itens: (a) o card sumia no `DialEnd` intermediário (timeout de membro na fila) → corrigido para **card FIXO** (cancela só no atendimento e no Hangup do canal raiz, nunca em `DialEnd`); (b) o toast genérico homologado `notification-call` (marcador `DISC_<id>`) aparecia duplicado → **suprimido** enquanto há toque do discador ativo. Card posicionado no canto **superior direito** (`fixed top-20 right-4`). Re-teste OK ("funcionou perfeitamente"). **NÃO commitado** (workspace não-git). Fase 2 (campos configuráveis no `displayFields`) segue fora de escopo.
- **Serviços afetados:** `ez-call-dialer` (núcleo), `ez-call-frontend` (UI), `ez-call-agent-ws` (passthrough, ~zero).
- **Repo:** workspace NÃO é git → spec não será commitada (consistente com o restante da v2).

---

## 1. Problema

O `ez-call-dialer` opera campanhas Preditivas, Automáticas e URA e já está em produção. Hoje, quando uma chamada do discador chega a um agente, o painel do operador **não abre automaticamente** a modal de tabulação: o agente precisa clicar manualmente em "Minhas chamadas" → selecionar a chamada pendente. O agente também **não recebe nenhum dado do lead antes de atender**.

**Objetivo:** o agente conectado deve (a) receber uma notificação com os dados mínimos do lead **enquanto o ramal toca**, e (b) ter a **modal de tabulação aberta automaticamente** quando atender — pré-carregada com os dados do lead.

## 2. Premissa que governa o desenho: "quando o agente é conhecido"

O ponto mais cedo em que se sabe **qual agente** vai atender muda por tipo:

| Tipo | Agente conhecido em | "Toque" (Etapa 1) | "Atendimento" (Etapa 2) |
|---|---|---|---|
| **Automático** (`callExtension`, 1:1) | **na originação** (`steps/automatic/agent-availability.js`) | `RINGING` (ramal já conhecido) | `BridgeEnter` |
| **Preditivo** (`callQueue`) | só quando a fila roteia o cliente (que **já atendeu**) a um membro livre | `AgentCalled` (fila toca o membro) | `AgentConnect` |
| **URA** | nunca tem agente | — | — |

**Decisão: o melhor dos dois mundos (fluxo de 2 etapas).** Quando o ramal **toca**, dispara uma notificação leve (card) com dados do lead. Quando o agente **atende**, abre a modal de tabulação. No preditivo, "antes de atender" significa *antes de o agente atender* (o cliente já está na linha) — é o ponto mais cedo fisicamente possível.

**Escopo:** Preditivo + Automático. **URA fora** (sem agente).

## 3. O que já existe e será reaproveitado

- **Canal Redis `dialer-call`** — único canal onde o dialer é publisher (`DialerService._handleAnswered`, hoje só no atendimento, `DialerService.js:507`). É **distinto** do `notification-call` (chamada entrante genérica, homologado). **Esta feature mexe SÓ no `dialer-call`.**
- **`ez-call-agent-ws`** já assina `dialer-call` (`index.js:415`) e roteia por `extension` para o socket do agente, repassando o `content` cru.
- **Frontend** hoje **não tem `case "dialer-call"`** em `use-agent-socket.ts` → o canal é publicado e roteado, mas **ignorado** pelo painel. Terreno limpo.
- **`TabulationModal`** (`modules/operator/tabulation-modal.tsx`) já aceita um `DialerAgentCall` e faz lazy-load do form via `GET /painel-agentes/dialer/attempts/{attemptId}/tabulation`.

## 4. A trava de tabulação é o contrato; a notificação "anda de carona"

Premissas do usuário, todas **já implementadas** no atendimento — a feature **não altera** o ciclo de trava/destrava:

1. **No atendimento, o agente é travado.** `DialerService._handleAnswered` (`DialerService.js:483-490`) faz `setDnd(ramal, true)` + `queuePause(ramal, …, DIALER-TABULATION)` e logo em seguida publica o `dialer-call` (linha 507). **Travar e abrir a modal são o mesmo gatilho.**
2. **Em pausa de tabulação, nenhuma nova chamada chega ao agente.** Garantido pelos 4 portões de `AgentStateService.isAvailable` (DND *fail-closed* + pausa reprova a presença) + pré-gate do preditivo `getRoutableExtensions` (`status===1 && !paused`). Agente travado → não selecionado (automático) / não roteado pela fila (preditivo) → **nenhum `dialer-call` novo** sai para ele. Exclusividade estrutural.
3. **A pausa é removida pelo PHP no submit da tabulação** (`ez-call-api`: `agentCallAvailable→delDnd` + `queueUnpause`; mensagem "Tabulação registrada — agente liberado"). O dialer **põe** o DND de tabulação mas **não remove**. **Esta feature não toca nisso.**

### Decisões derivadas (invariantes da feature)

- **A Etapa 1 (toque) NÃO trava nada.** Card é puramente informativo. Travar no toque quebraria o over-dial do preditivo (o cliente pode nem ter áudio). A trava permanece exclusivamente no atendimento.
- **Fechar a modal ≠ destravar.** Só o *submit* (PHP) destrava. Modal fechada sem tabular → agente segue travado e a chamada reaparece em "Minhas chamadas" (rede de segurança).
- **A persistência de `extension`/`agent_id` no attempt NÃO muda.** No preditivo, `extension` continua gravado **só no `ANSWERED`** (invariante de 2026-06-08 — gravar "membro tocado" registraria falso agente em abandono). O alvo do toque é **transitório**, só para a UI, nunca persistido.

## 5. Contrato do payload `dialer-call` (3 fases)

Estende o payload atual (não quebra consumidores: agent-ws é passthrough, front ignora hoje, PHP não consome). Adiciona `phase` + `displayFields` ao `content`.

### Envelope (comum às 3 fases)

```jsonc
{
  "extension": "1001",            // TOPO: agent-ws roteia por aqui (inalterado)
  "content": {
    "phase": "ringing" | "answered" | "cancelled",
    "extension": "1001",
    "attemptId": 4567,            // CHAVE DE CORRELAÇÃO entre as 3 fases
    "leadId": 890,
    "campaignId": 12,
    "campaignName": "Cobrança Maio",
    "phoneNumber": "34999998888",
    "lead": { "id": 890, "name": "João Silva", "externalReference": "CTR-77" },
    "displayFields": [            // Fase 1: FIXO (telefone, nome, campanha)
      { "label": "Telefone", "value": "34999998888" },
      { "label": "Nome",     "value": "João Silva" },
      { "label": "Campanha", "value": "Cobrança Maio" }
    ]
  }
}
```

### Por fase

| Fase | Dialer publica quando | `content` | Efeito no front |
|---|---|---|---|
| **`ringing`** | toque (`AgentCalled` / `RINGING`) | envelope completo + `displayFields` | **abre o card** entrante |
| **`answered`** | atendimento (`AgentConnect` / `BridgeEnter`) — publish que **já existe**, só ganha `phase` | envelope completo | **fecha o card + abre a `TabulationModal`** |
| **`cancelled`** | ramal parou de tocar **sem** atender (cliente desligou / timeout / outro membro venceu no `ringall`) | mínimo: `phase`, `extension`, `attemptId` | **fecha o card** (sem abrir modal) |

### Decisões do contrato

1. **`attemptId` é a chave de correlação** das 3 fases (existe desde a originação, via `CallAttemptRepository.createAttempt`).
2. **`displayFields` é genérico desde já.** Fase 1 = fixo (telefone/nome/campanha); Fase 2 = campos marcados no mapeamento. **Contrato e card não mudam** entre as fases. Valores `null`/vazios são omitidos (exceto telefone, sempre presente).
3. **A modal não depende de `displayFields`** — carrega tudo via API por `attemptId`. Envelope uniforme só por consistência.
4. **Retrocompatível** — adicionar `phase` + um `case` novo no front não quebra nada existente.

## 6. Mudanças no `ez-call-dialer`

### 6.1 `StreamListener` — liberar eventos de toque
`isInteresting` passa a liberar o evento de **fila tocando o membro** e o de **membro não atendeu** (preditivo). Nomes prováveis: `AgentCalled` e `AgentRingNoAnswer` — **a confirmar ao vivo** contra o Asterisk `10.4.0.23` antes de codar (o código atual só usa `AgentConnect`; não inventar nomes).

### 6.2 `CallTracker` — capturar toque → hook `onRinging`
- Novo estado no attempt: `ringingExtensions: Set<string>` (quem toca agora) + memo `_display` (lead+campanha carregados uma vez).
- **Preditivo** (`directExtension=false`): em `AgentCalled`, extrai o ramal do membro → adiciona ao set → `onRinging(attempt, ext)`. **NÃO grava `extension` no banco.**
- **Automático** (`directExtension=true`): no `RINGING` existente, ramal já conhecido → `onRinging(attempt, ext)`.

### 6.3 `CallTracker` — detectar cancelamento → hook `onRingCancelled`
- **Preditivo:** `AgentRingNoAnswer` de um ramal → remove do set + `onRingCancelled(attempt, ext)`. No `ANSWERED` → cancela os **perdedores** (set menos vencedor). Em terminal sem atender → cancela **todos** do set.
- **Automático:** `AGENT_NO_ANSWER` (originate do ramal falha/não atende) → `onRingCancelled(attempt, ext)`.

### 6.4 `DialerService` — novos publishers + loader memoizado

| Método | Faz | Trava? |
|---|---|---|
| `_handleRinging({attempt, extension})` **(novo)** | carrega lead+campanha (memoizado em `_display`) → monta `displayFields` → publica `dialer-call` **phase=ringing** | **NÃO** |
| `_handleRingCancelled({attemptId, extension})` **(novo)** | publica `dialer-call` **phase=cancelled** (mínimo, sem query) | — |
| `_handleAnswered(...)` **(existe)** | só **acrescenta `phase:"answered"`** ao payload da linha 507. Trava, carimbo de dono — **inalterados** | sim (como hoje) |

### 6.5 O que NÃO muda no dialer
Persistência de `extension`/`agent_id`; trava DND+pausa; `_stateToPatch`; 4 portões de `isAvailable`; pacing; wrap-up cooldown. Feature **aditiva**.

## 7. Mudanças no `ez-call-agent-ws`
Passthrough já cobre `phase`/`displayFields` (repassa `content` cru). Só **verificar** que não filtra campos desconhecidos e roteia igual nas 3 fases. Sem lógica nova.

## 8. Mudanças no `ez-call-frontend`

### 8.1 `use-agent-socket.ts` — novo `case "dialer-call"` (máquina de estados por `attemptId`)

| `phase` | Ação |
|---|---|
| `ringing` | seta `dialerRingingCall = { attemptId, displayFields, campaignName, … }` |
| `answered` | limpa ringing do mesmo `attemptId` + seta `dialerAnsweredCall` (objeto `DialerAgentCall` montado do `content`) |
| `cancelled` | limpa ringing **se** o `attemptId` bater (senão ignora) |

Novos retornos do hook: `dialerRingingCall` (alimenta card) e `dialerAnsweredCall` (dispara modal). Mantém o padrão "hook retorna estado, UI é função pura".

### 8.2 Card entrante — componente novo presentacional
`operator/dialer-incoming-card.tsx`: recebe `dialerRingingCall`, renderiza `displayFields` (linhas label→valor) + indicador "chamando…". Persistente enquanto toca; some quando o estado zera. Puro (sem fetch).

### 8.3 Abertura automática da modal — reusa `TabulationModal` sem alterá-la
`operator-dashboard.tsx`: renderizar `<TabulationModal call={tabulating ?? dialerAnsweredCall} … />`. Montar `DialerAgentCall` a partir do `content` do `answered` (`attemptId→attempt_id`, `phoneNumber→phone`, `lead.name→lead_name`, `campaignName→campaign_name`, `leadId→lead_id`, `lead.externalReference→external_reference`, `status="ANSWERED"`, `needs_tabulation=true`). A modal lazy-carrega o resto via API. **Zero mudança no componente da modal.**

### 8.4 Coexistência (o que NÃO muda)
- **Fluxo manual "Minhas chamadas"** permanece como rede de segurança; submit existente invalida SWR.
- **`notification-call` (toast genérico homologado) — intocado.** ⚠️ Verificar ao vivo se o toast genérico dispara junto (device RINGING) → redundância com o card. Se incomodar, solução não-invasiva: o handler do `dialer-call` dispensa o toast ativo no cliente (`activeCallToastIdRef`), **sem** tocar no handler do `notification-call`. Não bloqueante.

## 9. Casos de borda e ciclo de vida do card

- **`ringall` (múltiplos ramais tocando):** vários cards → um atende (`answered`) → os perdedores recebem `cancelled` (set menos vencedor) → cards somem.
- **Cliente desliga antes do agente atender / timeout:** terminal sem `ANSWERED` → `cancelled` para todos do set.
- **TTL de fallback no cliente:** caso o `cancelled` se perca, o card expira sozinho (backstop contra "card fantasma").
- **`cancelled` de outro `attemptId`:** ignorado (não fecha o card da chamada corrente).

## 10. Itens a verificar ao vivo (não inventar)
1. **Nomes dos eventos AMI** de "fila toca membro" e "membro não atendeu" (`AgentCalled`/`AgentRingNoAnswer` prováveis) — confirmar contra o `10.4.0.23` e liberar no `StreamListener`.
2. **Extração do ramal do membro** a partir do evento de toque (`Interface`/`MemberName`/`DestChannel`).
3. **`attemptId` resolvível no toque** via correlação por `linkedid` (mesma usada no `AgentConnect`).
4. **Redundância `notification-call` × card** (§8.4).
5. **`GET /attempts/{attemptId}/tabulation`** responde para attempt em `ANSWERED` (deve — usa lead+campanha+dispositions; mesmo do fluxo manual).

## 11. Fase 2 (futuro, fora deste escopo)
Campos exibidos no card passam a ser **configuráveis** no mapeamento de import (`imports/step-mapping.tsx`) / campos da campanha (`campaign-detail/tab-fields.tsx`): flag por campo "exibir na notificação ao tocar", cobrindo campos padrão **e** custom. O dialer lê os campos marcados e popula `displayFields`. **Custo:** flag no schema (`dialer_campaign_fields`), UI no wizard, e nova query de `dialer_campaign_field_values` no dialer (tabela hoje não modelada no Node). **Contrato e card não mudam** — só *quem preenche* o `displayFields`.

## 12. Resumo de arquivos a tocar (estimativa para o plano)

| Serviço | Arquivo | Mudança |
|---|---|---|
| dialer | `src/listeners/StreamListener.js` | liberar eventos de toque/no-answer |
| dialer | `src/state/CallTracker.js` | `ringingExtensions` Set, `_display` memo, hooks `onRinging`/`onRingCancelled`, lógica de cancelamento |
| dialer | `src/DialerService.js` | `_handleRinging`, `_handleRingCancelled`, `phase:"answered"` no payload existente, loader memoizado |
| agent-ws | `src/index.js` | **verificar** passthrough das 3 fases (provável zero mudança) |
| frontend | `src/hooks/use-agent-socket.ts` | `case "dialer-call"` + estado por `attemptId` + 2 retornos novos |
| frontend | `src/modules/operator/dialer-incoming-card.tsx` | **novo** componente de card |
| frontend | `src/modules/operator/operator-dashboard.tsx` | render do card + `call={tabulating ?? dialerAnsweredCall}` |
| frontend | `src/types/dialer.ts` | tipos do payload `dialer-call` (3 fases, `displayFields`) |

## 13. Validação (empírica — padrão do workspace)
- **dialer:** `node --test` (hooks novos, lógica de cancelamento) + smoke ao vivo (`DRY_RUN=false`) com campanha real, observando as 3 fases no Redis (`MONITOR`/`SUBSCRIBE dialer-call`).
- **frontend:** Playwright nos 4 estados (toque→card, atendimento→modal, cancelamento→card some, `ringall` perdedor→card some) + HMR.
- **agent-ws:** verificar entrega das 3 fases ao socket do ramal certo.
- **e2e:** chamada preditiva e automática reais; conferir card no toque, modal no atendimento, e que o agente travado não recebe nova notificação até tabular.
