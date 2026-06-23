# Discador — Preditivo respeita pausa/status da fila no `available` — Design

> **Status:** aprovado (2026-06-05), aguardando plano.
> **Escopo:** `ez-call-dialer` apenas. **Sem migração, sem ez-call-api, sem frontend.** Só o caminho de disponibilidade do **Preditivo**.

## Problema

No Preditivo, o caminho **stream** (preferido) conta os agentes disponíveis assim:
```js
// AgentAvailabilityService.computeAvailable (hoje)
const extensions = this.queueRosterService.getExtensions(queueName);  // Set<ext>
const available  = this.agentStateService.countAvailable([...extensions], wrapupMs);  // 4 portões em memória
```
O `QueueRosterService` **descarta** o `paused`/`status` por membro ao montar o roster (guarda só `Set<ext>`). Então o stream **não respeita o `QueueMember.paused` da fila** — conta como disponível um ramal que está **pausado na fila** mas com device `NOT_INUSE` e presença `IDLE`.

Caso real observado: ramal 6666, `queue show 100` → `(paused was 4385 secs ago) ... (Not in use)`. A fila **não roteia** para ele (pausado), mas o pacing do Preditivo o contava como disponível → **over-dial → abandono** (o pecado clássico do preditivo). Origem típica dessa pausa "invisível à presença": o **lock de tabulação do próprio dialer** (`queuePause` reason `DIALER-TABULATION`, que NÃO publica `agent-event`) — sobretudo quando fica **preso** (4385s ≈ 73min).

O caminho **snapshot** (fallback, só nos 1-2 primeiros ticks) já está correto: `counts.availableMembers = status===1 && paused===0`. O problema é só o stream, que vale em regime.

## Decisão (e o que NÃO muda)

- **Preditivo:** `available` passa a contar só os membros que a **fila realmente rotearia** — `status===1` (NotInUse) **&&** `paused===false` — **interseccionado** com os 4 portões em memória (presença·wrap-up·device·DND). Mais conservador → menos over-dial → menos abandono.
- **Automático e URA: SEM mudança.** Justificativa (verificada): o Automático origina `SIP/<ramal>` direto (sem fila; `dialer_campaign_agents` é vínculo lógico, não cria membro de fila) → não existe `QueueMember.paused` para consultar, e a pipeline dele nem busca `QueueStatus`. Como **toda pausa de agente passa pelo painel** (confirmado pelo produto) → publica `agent-event` → vira `getState=PAUSED` → o Automático já pega via presença (Portão 1); a tabulação do próprio dialer é coberta por DND (Portão 4) + device (Portão 3) + wrap-up. A URA não tem agente.
- **Por que `status===1` além de `paused`:** disponível = exatamente o que o Asterisk rotearia. O `status` é a visão de device **da própria fila**; combinado com o device-state em memória (Portão 3, tempo real) dá defesa-em-profundidade — a interseção é estritamente mais conservadora (no máximo sub-disca em divergência de views, nunca super-disca). Sub-discar reduz throughput; super-discar gera abandono — então erramos para o lado seguro.

## Arquitetura

Duas mudanças, ambas no `ez-call-dialer`, **isoladas ao caminho do Preditivo**.

### 1. `QueueRosterService` — guardar o estado-de-fila por membro (estrutura PARALELA)
**`this.rosters` (`Map<queueName, Set<ext>>`) NÃO muda de tipo.** Adiciona-se uma estrutura paralela **`this.memberStates: Map<queueName, Map<ext, { paused:boolean, status:number }>>`**.

> **Por quê paralela e não trocar o `rosters` para Map:** consumidores existentes tratam o valor do `rosters` como `Set<ext>` — `getExtensionToQueuesMap()` faz `for (const ext of extensions)` e o diff-log faz `[...extensions]`. Se o valor virasse `Map`, essas iterações passariam a render **pares `[ext, estado]`** em vez de ramais — quebrando silenciosamente, inclusive a **união do refresh de DND** (que usa `getExtensionToQueuesMap().keys()`). Manter `rosters` como `Set` e pôr o estado num Map paralelo = **zero blast radius** nos consumidores atuais.

- `updateFromSnapshot(snapshot)`: como hoje, monta o `Set<ext>` em `rosters`; **adicionalmente** monta `memberStates.set(queueName, Map<ext,{paused:m.paused, status:m.status}>)` (mesmo `_extractExtension`, valores já normalizados pelo `QueueService._normalizeMember`). Diff-log inalterado (continua sobre o `Set`).
- `getExtensions(queueName)`: **inalterado** (`Set<ext>`).
- **Novo** `getRoutableExtensions(queueName)`: lê `memberStates.get(queueName)` e retorna `Set<ext>` apenas dos membros com `status === 1 && paused === false`. Fila desconhecida/sem estado → `Set` vazio.

### 2. `AgentAvailabilityService.computeAvailable` — contar só os roteáveis (stream)
No ramo stream (quando `agentStateService` e `queueRosterService` prontos e roster não-vazio):
```js
const routable = this.queueRosterService.getRoutableExtensions(queueName);   // status===1 && !paused
const exts = [...routable];
const available = this.agentStateService.countAvailable(exts, wrapupMs);     // ∩ 4 portões
```
- O `reasoning` ganha quantos membros foram excluídos pela fila (ex.: `roster=5 routable=3 (queue-excl=2: paused/notNotInUse) state-based → available=2`), para diagnóstico no log/snapshot.
- O ramo **snapshot fallback** (`counts.availableMembers`) fica **inalterado** (já aplica `status===1 && paused===0`).

> **Decisão de detalhe:** o gate `paused`/`status` é aplicado **pré-`countAvailable`** (filtra a lista de ramais antes dos 4 portões). Isso coloca a checagem da fila naturalmente **antes do DND** (que está dentro do `isAvailable`), como desejado, e usa dado já em mãos (sem I/O novo).

## Fonte de dados / contratos

- `QueueStatus` (AMI) já é buscado **todo tick** pelo Preditivo (step 02) e passado a `QueueService.getSnapshot` → `snapshot.members` com `{paused:boolean, status:number}` por membro (+ campos crus p/ extrair ramal). O step 02 chama `queueRosterService.updateFromSnapshot(snapshot)` com **esse mesmo snapshot** → roster e estado-de-fila ficam frescos do tick corrente. **Zero I/O novo.**
- Calibração de 60s (`calibrateAll`) também passa por `updateFromSnapshot` → para filas de campanhas inativas o estado também é mantido (não usado no pacing dessas, mas coerente).

## Tratamento de erros / edge cases

- **Membro sem `status`/`paused`:** não ocorre — `QueueService._normalizeMember` sempre normaliza (`status:number`, `paused:boolean`). Mesmo assim, `getRoutableExtensions` exige `status===1 && !paused` explicitamente → qualquer valor inesperado **exclui** (conservador, fail-safe contra over-dial).
- **Roster vazio / serviços não prontos:** cai no fallback snapshot (já correto). Sem regressão.
- **Sincronia:** roster e `snapshot.members` vêm do mesmo `QueueStatus` do tick → sem descompasso. (O ramo stream usa o roster atualizado naquele mesmo tick.)
- **Interseção mais conservadora:** se o device-state em memória (Portão 3) e o `status` da fila divergirem, o ramal só conta se **ambos** disserem livre. Pode sub-discar em divergência transitória — aceitável (sub-dial reduz vazão; não gera abandono).

## Testes / gates

- **Unit (`node --test`):**
  - `QueueRosterService`: `updateFromSnapshot` guarda `{paused,status}` por ramal; `getExtensions` devolve todas as chaves (back-compat, inclui pausados); `getRoutableExtensions` devolve só `status===1 && !paused`; diff-log de membros add/removed inalterado.
  - `AgentAvailabilityService.computeAvailable` (stream): membro `paused` → fora do `available`; membro `status≠1` → fora; membro `status===1 && !paused` mas reprovado num portão em memória (ex.: DND) → ainda fora; fallback snapshot inalterado.
- **Lint:** `node --check` nos arquivos alterados. **Suíte completa** verde.
- **E2E ao vivo (`localhost:88` / dialer local):** numa campanha **Preditiva** ativa, pausar um membro na fila (ou reproduzir o 6666: `paused` + `Not in use`) → confirmar no snapshot (`reasoning`/`available`) que o ramal **não** entra no `available` e que o pacing não origina por causa dele. Despausar → volta a contar.

## Arquivos afetados

**Modificar (`ez-call-dialer`):**
- `src/services/QueueRosterService.js` — novo Map paralelo `memberStates` (`rosters` Set inalterado); `updateFromSnapshot` popula os dois; `getExtensions` inalterado; novo `getRoutableExtensions`.
- `src/services/AgentAvailabilityService.js` — ramo stream usa `getRoutableExtensions` + `reasoning` com a contagem de exclusão.

**Criar (`ez-call-dialer`):**
- `test/QueueRosterService.routable.test.js` (ou casos somados ao teste existente do roster, se houver).
- casos em `test/AgentAvailabilityService.*.test.js` (stream exclui paused/status≠1).

## Não-objetivos (YAGNI)

- Tocar Automático/URA (verificado: não se aplica — sem fila; pausa de painel já coberta por presença).
- Expor "pausado-na-fila" por agente no snapshot/monitor (é por (agente,fila); fica como follow-up de observabilidade).
- Consultar `QueueStatus` fora do tick / cache adicional (o dado já vem por tick).
- Mudar a fórmula de pacing ou a semântica do fallback snapshot.
- Resolver o "lock de tabulação preso" na origem (é outra investigação; aqui só garantimos que o pacing o ignora corretamente).
