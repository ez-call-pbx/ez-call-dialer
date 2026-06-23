# Discador — DND na disponibilidade do agente — Design

> **Status:** aprovado (2026-06-04), aguardando plano de implementação.
> **Escopo:** `ez-call-dialer` apenas. **Sem mudança no ez-call-api. Sem migração. Sem frontend.**

## Problema

Campanha **Automática** ativa, agente `6666` em **DND**, mas ao adicionar um lead o dialer **discou o ramal** (chamada real). O agente em DND não deveria ser discado.

**Causa raiz (duas camadas):**

1. **O modelo de disponibilidade do dialer não tem a dimensão DND.** O gate é `AgentStateService.isAvailable(ext)` (ponto único usado por `countAvailable` e pelo step `automatic/agent-availability`), que checa só: `getState(ext)==='IDLE'` (presença login/pausa, via canal `agent-event`), fora do wrap-up, e `deviceStateService.isFree(ext)` (device `NOT_INUSE`). **DND não é checado.** O próprio comentário do `steps/03-calc-availability.js` lista `DND` como fator "no futuro pode aplicar" — nunca implementado.
2. **DND não aparece em nenhum sinal que o dialer já consome, e o Originate fura o DND.** Confirmado no Redis: `app:Device:State:6666 = NOT_INUSE` mesmo em DND (DND é flag de roteamento, não ocupação de device → `isFree` = true). DND vive no **AstDB do Asterisk** (`family=DND`), sem chave Redis nem canal pub/sub por ramal (diferente do device-state). E o Automático origina `SIP/<ramal>` **direto no device**, o que pula o DND aplicado no dialplan de entrada (`GotoIf($["${DB(DND/<ext>)}"=""]...)`). Logo nem o dialer nem o Asterisk protegem o agente.

## Decisões (tomadas no brainstorming)

1. **Fonte do sinal = AstDB via AMI (ground truth).** O dialer lê o DND direto do AstDB (`DBGet family=DND key=<ramal>`). Motivo: o DND pode ser ligado por vários caminhos — painel (ez-call-api `putDnd`), **código `*78` no próprio telefone** (grava o AstDB direto, o api nunca vê), device, logout. Só lendo o AstDB pegamos o estado real, independente de quem ligou. Self-contained no dialer (o `AmiClient` já fala AMI). Alternativa de espelhar via Redis+pub/sub no api foi descartada: perde o DND ligado fora do api (ex.: `*78`) e toca 2 serviços.
2. **Bloquear em QUALQUER DND** (não distinguir motivo). DND = "não perturbe", ponto. Não tentamos whitelistar "DND bom". **É seguro porque o ez-call-api limpa o DND quando o agente volta a ficar disponível** — par simétrico em `App/Controller/Traits/AgentEvent.php`: `agentCallAvailable()→delDnd()+queueUnPauseMember()` (libera) vs `agentCallUnavailable()→putDnd()+queuePauseMember()` (bloqueia). `delDnd` apaga a chave do AstDB **independente de quem a criou** — inclusive o DND de tabulação que o **próprio dialer** põe ao atender (`DialerService._handleAnswered → setDnd(ext,true)`, que o dialer **não** remove). Então ninguém fica preso: o agente volta a ser discável exatamente quando seu DND é limpo. **Bônus:** fecha um buraco atual — hoje o dialer poderia **re-discar um agente durante a tabulação** (o lock de tabulação é DND+queuePause via AMI, que o `isAvailable` não enxerga). Como não distinguimos motivo, dispensa o `getDndValue` — basta "chave presente".
3. **Fail-closed (na dúvida, NÃO discar) com last-known.** Se não temos uma leitura recente e confiável do DND de um ramal, ele é tratado como indisponível. Justificativa: (a) DND existe para proteger o agente — desconhecido ⇒ não perturbar; (b) se o AMI está fora, o **Originate também usa AMI → não sairia chamada de qualquer forma**, então fail-closed é coerente e não custa disponibilidade real. **Last-known:** uma falha transitória de UM `DBGet` (com o AMI saudável no geral) não derruba um ramal sabidamente livre — usamos a última leitura enquanto estiver dentro de um TTL de frescor; só além desse TTL o ramal vira "desconhecido → bloqueado".

## Arquitetura

Tudo no `ez-call-dialer`. Um serviço novo de estado (espelho conceitual do `DeviceStateService`, porém **por polling** — ver nota), uma leitura AMI nova, e uma linha no gate único.

```
DialerService
├── DndStateService (NOVO)  ── Map<ext, { dnd:boolean, readAt:ms }>
│     ↑ refresh periódico (fora do tick), via AmiClient.getDnd
├── AmiClient.getDnd(ext) (NOVO)  ── DBGet family=DND key=<ext> → valor|null (reject em erro real)
└── AgentStateService.isAvailable(ext)  ── +1 linha: bloqueia se DndStateService.isBlocking(ext)
```

> **Nota de design — por que polling, não evento:** `AgentStateService` (presença) e `DeviceStateService` (device) são **event-driven** (hidratam no boot + reagem a pub/sub). DND **não tem stream de eventos** no sistema (vive no AstDB, lido sob demanda). Logo o `DndStateService` é o primeiro serviço de estado por **polling** — exceção deliberada e documentada. Precedente: a calibração periódica do `QueueRosterService` (60s) já é um poll.

### `AmiClient.getDnd(extension)` (novo)
`DBGet family=DND key=<ext>`. Resolve:
- **valor (string não-vazia)** se a chave existe (em DND);
- **`null`** se a chave não existe ("Database entry not found" — NÃO é erro, é "sem DND");
- **reject** em erro real de AMI (desconectado/timeout) — o refresh trata como falha daquele ramal.

Espelha o `setDnd` já existente (que usa `DBPut`/`DBDel`).

### `DndStateService` (novo)
- Estado: `Map<ext, { dnd:boolean, readAt:ms }>`.
- `async refresh(extensions, nowMs)`: para cada `ext`, `getDnd(ext)` → em sucesso, grava `{ dnd: val!==null, readAt: now }`; em **reject (falha)**, **mantém o valor anterior** (não rebaixa para bloqueado por um hiccup) — apenas não atualiza `readAt`. `nowMs` é injetado pelo chamador (sem `Date.now()` dentro do serviço, para testabilidade; o `DialerService` passa o relógio).
- `isBlocking(ext, nowMs)`: retorna **`true` (bloqueia)** se **NÃO** existe leitura **fresca** dizendo "sem DND". Concretamente: bloqueia se `!has(ext)` **ou** `(now - readAt) > FRESH_TTL` **ou** `dnd === true`. Ou seja: só libera com leitura recente E `dnd=false`. Isso cobre boot (sem leitura → bloqueia), falha transitória (last-known dentro do TTL → usa), falha prolongada/AMI fora (envelhece → fail-closed), e DND ativo.

### Integração no `isAvailable`
`AgentStateService` ganha injeção opcional `dndStateService` (igual ao `deviceStateService`) e o relógio. Nova linha no fim:
```js
if (this.dndStateService && this.dndStateService.isBlocking(extension, now)) return false;
```
Como `isAvailable` é o ponto único, cobre **os 3 tipos** (Automático/Preditivo/URA-com-agente).

### Refresh periódico (no `DialerService`, fora do tick)
Um `setInterval` (`unref`), cadência `DIALER_DND_REFRESH_MS` (default 5000), com **refresh imediato no start** (senão o boot fica fail-closed total até o 1º ciclo). A cada ciclo monta a **união de ramais de interesse** = todos os ramais conhecidos pelo `QueueRosterService` (preditivo) ∪ ramais de `dialer_campaign_agents` ACTIVE das campanhas ativas (automático) e chama `dndStateService.refresh(uniao, now)`. (Se faltar um getter de "todos os ramais" no `QueueRosterService`, adicionar — trivial.)

## Config (envs novas em `src/config.js`)

| Variável | Default | Para que |
|---|---|---|
| `DIALER_DND_REFRESH_MS` | `5000` | Cadência do refresh de DND (poll do AstDB), fora do tick. `0` = desliga o serviço (isAvailable não checa DND — comportamento legado). |
| `DIALER_DND_FRESH_TTL_MS` | `15000` | Teto de frescor da leitura. Acima disso, leitura vira "desconhecida" → fail-closed. Default = 3 ciclos de refresh (tolera 2 falhas seguidas via last-known). |

## Tratamento de erros / edge cases

- **Fail-closed por construção:** `isBlocking` bloqueia sem leitura fresca. Boot antes do 1º refresh → ninguém disca por ~1 ciclo (aceitável; o refresh imediato no start minimiza).
- **Last-known:** falha de um `DBGet` mantém o valor anterior; só envelhece e vira fail-closed após `FRESH_TTL`.
- **AMI fora:** todas as leituras envelhecem → fail-closed total → dialer não disca; e o Originate também não funcionaria (mesmo AMI), então é coerente.
- **`DIALER_DND_REFRESH_MS=0`:** desliga o serviço (kill-switch) — `isAvailable` volta ao comportamento atual (sem checar DND).
- **DND de tabulação do próprio dialer:** coberto pela decisão 2 — o api limpa via `agentCallAvailable→delDnd` quando o agente despausa. **Caso de teste obrigatório** (ver Testes): ciclo completo atende→tabula→despausa deve liberar o agente.
- **Race resíduo (Originate fura DND):** o gate reduz drasticamente, mas resta uma janela (agente liga DND entre o refresh e o originate). Aceito na v1 (ver Não-objetivos: recheck pré-originate é hardening futuro).
- **Sem `Date.now()` dentro de serviços puros** (testabilidade) — o relógio é injetado pelo `DialerService`. (Consistente com o cuidado de TZ do projeto.)

## Testes / gates

- **Unit (`node --test`):**
  - `DndStateService.isBlocking`: sem leitura → bloqueia; leitura fresca `dnd=false` → libera; leitura fresca `dnd=true` → bloqueia; leitura `dnd=false` **velha** (> FRESH_TTL) → bloqueia (fail-closed); `refresh` com `getDnd` rejeitando → mantém valor anterior (last-known) e NÃO atualiza readAt.
  - `AgentStateService.isAvailable`: com `dndStateService` injetado, ramal IDLE + device livre + **DND** → `false`; sem DND → `true`; serviço ausente (`undefined`) → comportamento legado (não bloqueia).
  - `AmiClient.getDnd`: monta `DBGet family=DND key=<ext>`; mapeia sucesso→valor, not-found→null, erro→reject (mock do `ami.action`).
- **Lint:** `node --check` nos arquivos novos/alterados.
- **E2E ao vivo (`localhost:88` / dialer local):**
  1. Campanha Automática ativa + agente no roster, **em DND** → adicionar lead → **NÃO** disca (snapshot `availableExtensions` exclui o ramal; nenhum Originate).
  2. Mesmo agente **sem DND**, IDLE, device livre → disca normalmente.
  3. **Ciclo de tabulação:** agente sem DND → disca → atende (dialer põe DND de tabulação) → durante a tabulação **não** é re-discado → agente despausa (api `delDnd`) → volta a ser discável. (Protege contra "DND preso".)
  4. **Fail-closed:** parar o AMI / forçar `getDnd` a falhar além do `FRESH_TTL` → o ramal deixa de ser discado.

## Arquivos afetados

**Modificar (`ez-call-dialer`):**
- `src/services/AgentStateService.js` — injeção opcional `dndStateService` + 1 linha em `isAvailable` (passa `now`).
- `src/clients/AmiClient.js` — método `getDnd(extension)` (DBGet family=DND).
- `src/DialerService.js` — instanciar `DndStateService`, injetar no `AgentStateService`, iniciar o refresh periódico (imediato no start + interval) montando a união de ramais; `stop()` no shutdown.
- `src/config.js` — envs `DIALER_DND_REFRESH_MS`, `DIALER_DND_FRESH_TTL_MS`.
- `src/services/QueueRosterService.js` — (se necessário) getter "todos os ramais conhecidos" para a união do refresh.

**Criar (`ez-call-dialer`):**
- `src/services/DndStateService.js` — Map + `refresh` + `isBlocking`.
- `test/DndStateService.test.js`, `test/AgentStateService.dnd.test.js`, `test/AmiClient.getDnd.test.js` (ou casos somados aos arquivos existentes).

## Não-objetivos (YAGNI)

- Espelhar DND no Redis / criar canal `dnd-change` no ez-call-api (Opção A, descartada — perde `*78`).
- Recheck de DND **imediatamente antes do Originate** (fecharia a race resídua com 1 `DBGet` por discagem real) — hardening futuro, não v1.
- Remover/gerir o DND de tabulação no dialer (continua responsabilidade do ez-call-api via `agentCallAvailable`).
- Distinguir motivos de DND (`getDndValue`) — decidido bloquear em todos.
- Mudar a topologia do Originate (continua `SIP/<ramal>` direto no Automático).
