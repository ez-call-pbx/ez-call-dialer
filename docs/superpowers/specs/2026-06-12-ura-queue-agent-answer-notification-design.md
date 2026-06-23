# URA→fila→agente: card + modal de tabulação no atendimento (igual ao preditivo)

**Data:** 2026-06-12
**Serviço:** `ez-call-dialer` (apenas — frontend e API já suportam)
**Status:** spec aprovada (design OK pelo usuário) — pronto p/ plano

## Problema

Numa campanha **URA**, quando a chamada é roteada para uma **fila** e um **agente atende**, o card de chamada entrante aparece no painel do agente (toque), mas ao atender **o card não some e a `TabulationModal` não abre**. No **preditivo** isso funciona. Queremos o comportamento **igual ao preditivo** (limpa o card + abre o modal + trava o agente p/ tabulação).

## Causa-raiz (confirmada)

`ez-call-dialer/src/state/CallTracker.js`, `case "AgentConnect"` (linhas 602-606):

```js
case "AgentConnect":
  if (attempt.kind === "URA") {
    this.log.warn(`... URA transferida p/ fila (AgentConnect) — fluxo não suportado neste design; ignorando`);
    break;                                  // ← sai sem disparar onAnswered
  }
  if (!attempt.answered_at) { ... onAnswered ... }
```

O cenário "URA→fila→agente" foi **deliberadamente barrado** quando a URA foi implementada. Dois fatos:

1. **`onRinging` já dispara** para URA→fila: no `DialBegin` (linha 573, `!directExtension` — URA é `false`) o ramal é extraído do `destchannel @from-queue` e `_emitRinging` publica `dialer-call phase:ringing` → **card aparece** (por isso o usuário vê a notificação).
2. **`answered_at` já está setado** quando o agente conecta: a URA marca `answered_at` no `Newstate=Up` do canal raiz (atendimento do **cliente**, linha 559) **antes** de cair na fila. Logo, mesmo removendo o `break`, o bloco do `AgentConnect` (`if (!attempt.answered_at)`, linha 607) **não rodaria** → `onAnswered` não dispararia. **O atendimento do AGENTE precisa de um gatilho próprio.**

## Solução (mudança PURA no dialer)

Já existe e **não muda**:
- Frontend (`use-agent-socket.ts`): `phase:answered` limpa o card do attempt + abre `TabulationModal`; `phase:cancelled` limpa o card.
- DialerService `_handleAnswered`: publica `dialer-call phase:answered` + **trava o agente** (AMI DND+QueuePause `DIALER-TABULATION`).
- API `DialerTabulationController`: monta/salva a tabulação por `attempt_id` e **destrava** o agente ao salvar. (A URA tem `dbAttemptId` via write-ahead; dispositions são da campanha.)

**Muda só o `case "AgentConnect"` da URA** + um helper + a flag de idempotência:

- Em `register` (linhas 186-187, junto dos Sets de ring): adicionar `_uraAgentAnswered: false`.
- No `case "AgentConnect"`: para `attempt.kind === "URA"`, em vez de `break`, chamar `this._handleUraAgentConnect(attempt)`.
- Novo método privado `_handleUraAgentConnect(attempt)`:
  - **idempotente** (`if (attempt._uraAgentAnswered) return;` → marca `true`) — `AgentConnect` pode repetir;
  - guarda: sem `attempt.agentExtension` → loga warn e retorna (sem ramal não há p/ quem notificar);
  - `this.activeAgents.set(attempt.agentExtension, attempt.attemptId)` (espelha o preditivo);
  - `this._persistTransition(attempt)` — estado já é `ANSWERED`; `_stateToPatch` ANSWERED grava `extension: attempt.agentExtension` (linha 430), corrigindo o "quem atendeu" no banco (hoje fica nulo na URA→fila). **Não** mexe em `answered_at` (continua o do cliente);
  - `this._resolveRingingOnTransition(attempt)` — cancela os cards dos ramais perdedores (ringall); mantém o do atendente (vira modal);
  - se `this.onAnswered && attempt.dbAttemptId`: dispara `onAnswered({ attemptId: dbAttemptId, leadId, campaignId, agentExtension, number, linkedid })` (mesmo payload do preditivo) → `_handleAnswered` limpa o card do atendente + abre o modal + trava p/ tabulação.

**Escopo natural:** só URAs que chegam a um `AgentConnect` (= roteadas p/ fila e atendidas por humano) disparam. URA que só toca mensagem e desliga não tem `AgentConnect` → inalterada. `QueueCallerJoin`/`BridgeEnter` da URA permanecem como estão (fora do caminho de atendimento por fila — `BridgeEnter` da URA já dá `break` em `!directExtension`).

## Risco

- **Phantom-call:** menor que no preditivo — na URA→fila o cliente comprovadamente atendeu o tronco e navegou a URA antes de cair na fila; quando o agente conecta há humano real na linha.
- **DB:** passa a gravar o `extension` do agente que atendeu na URA→fila (antes nulo) — melhora relatório, não quebra nada (`answered_at` preservado).
- **Edge case fora de escopo:** abandono na fila após navegar a URA (`QueueCallerAbandon` com `answered_at` já setado) não é tratado especialmente — pré-existente, não regride.

## Testes

- **Unit `node --test`** (`test/CallTracker.uraQueueAnswer.test.js`): registra attempt URA (`kind:"URA"`, `dbAttemptId`, `directExtension:false`), alimenta `Newstate=Up` raiz (cliente atende) → `DialBegin` com `destchannel` `...@from-queue` (onRinging dispara) → `AgentConnect` → assert `onAnswered` chamado 1× com `agentExtension`; 2º `AgentConnect` **não** redispara (idempotência). Espelha `CallTracker.ura.test.js` + `CallTracker.answered.test.js`.
- **E2E ao vivo:** campanha URA cujo fluxo cai em fila → discar → agente atende → card some + modal abre + agente travado; salvar tabulação destrava.

## Arquivos

- `ez-call-dialer/src/state/CallTracker.js` (flag em `register` + `case "AgentConnect"` URA + helper `_handleUraAgentConnect`).
- `ez-call-dialer/test/CallTracker.uraQueueAnswer.test.js` (novo).
- Sem mudança em frontend/API.

> Workspace não é git → não commitado (prática do projeto).
