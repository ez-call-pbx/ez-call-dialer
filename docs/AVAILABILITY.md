# Discador — Modelo de disponibilidade ("posso discar este ramal agora?")

> **Doc canônica.** Reúne, num lugar só, TODAS as checagens que decidem se o discador origina uma chamada — das duas camadas (campanha → ramal) às fontes de dados e como depurar. Os próximos passos do discador (skills, janela preditiva, etc.) plugam aqui. Quando esta doc e o `CLAUDE.md` divergirem, **vence esta** (o CLAUDE.md só resume e aponta).
>
> **Escopo:** `ez-call-dialer`. Estado: device-state (2026-06-01), DND (2026-06-04), vigência/horário (2026-06-01) implementados.

## Modelo mental — duas camadas

Toda discagem passa por **duas perguntas em ordem**:

1. **Camada CAMPANHA — "esta campanha pode discar agora?"** (gate no `DialerPipeline.runTick`, ANTES da strategy). Se falha, a campanha fica **ACTIVE mas não disca** (chamadas em curso terminam; o gate só bloqueia *novas* originações).
2. **Camada RAMAL — "este ramal específico está livre?"** (`AgentStateService.isAvailable`, dentro da strategy, **ponto único** para os 3 tipos). Define quantos/quais ramais entram no pacing.

```
TICK (a cada DIALER_TICK_INTERVAL_MS, default 5s)
│
├─ fetchActiveCampaigns → CampaignRepository.findActive()
│     └─ JÁ filtra: status='ACTIVE'  (INNER JOIN settings, required:true)
│        → campanha não-ACTIVE NEM aparece no loop
│
└─ para cada campanha ACTIVE:
   │
   ├─ CAMADA 1 — gates de campanha (DialerPipeline.runTick)
   │   ├─ vigência:  isWithinDateRange(starts_at, ends_at, now, tz)
   │   ├─ horário:   isWithinSchedule(schedule, now, tz)
   │   └─ URA:       type_config.trunk_prefix presente?
   │      qualquer um falha → pacing={toDial:0, formula:reason} + continue (NÃO origina)
   │
   └─ CAMADA 2 — pickStrategy(tipo).run() → step de disponibilidade
       └─ roster.filter(ext => AgentStateService.isAvailable(ext, wrapupMs))
           1. presença (IDLE)   2. wrap-up   3. device livre   4. não-DND
           → countAvailable alimenta o PacingService → quantos discar
```

---

## Camada 1 — Gates de campanha (`DialerPipeline.runTick`)

Rodam **uma vez por campanha por tick**, antes de `pickStrategy(...).run(...)`. Cobrem os 3 tipos de graça (são "quando posso discar?", ortogonais a "como disco?"). Fonte: `src/pipeline/DialerPipeline.js` + `src/services/scheduleWindow.js`.

| Gate | Pergunta | Fonte (coluna/where) | Falha → |
|---|---|---|---|
| **Status** | campanha ACTIVE? | `dialer_campaigns.status='ACTIVE'` (filtrado já no `findActive`; INNER JOIN settings `required:true`). **Gate ÚNICO de lifecycle desde 2026-06-08** — o antigo 2º gate `settings.is_enabled` foi removido (coluna dropada, migration 0011); PAUSED é a forma de parar a discagem | campanha nem entra no loop do tick |
| **Vigência (período)** | hoje ∈ `[starts_at, ends_at]`? | `dialer_campaigns.starts_at`/`ends_at` (datetime; null = sem limite). Compara **DATAS** (`.slice(0,10)`, wall-clock via `dateStrings:true`) | `pacing={toDial:0, formula:"fora da vigência (período)"}` + `continue` |
| **Horário (dayparting)** | agora ∈ dias+janela do schedule? | `dialer_campaign_settings.schedule` JSON `{enabled,days[],start,end}` (`enabled=false`/null → 24/7; mesma janela todo dia; sem overnight) | `pacing={toDial:0, formula:"fora do horário (schedule)"}` + `continue` |
| **URA `trunk_prefix`** | campanha URA tem prefixo de operadora? | `dialer_campaign_settings.type_config.trunk_prefix` (só tipo URA) | `pacing={toDial:0, formula:"URA sem trunk_prefix (obrigatório)"}` + `continue` |

- **Fuso:** `config.server.timezone` (env `TIMEZONE`, default `America/Sao_Paulo`). Dia-da-semana locale-independente.
- **Re-lido a cada tick** (`findActive` + mapeamento) → mudar status/schedule/vigência no banco reflete no tick seguinte **sem restart**. Por isso NÃO se cacheia config (ver CLAUDE.md "Custo de banco por tick").
- **Sintoma clássico** "ACTIVE mas não disca": olhar `formula` no snapshot — diz exatamente qual gate barrou.

Detalhe: ver `CLAUDE.md` → "Janela de operação" e "URA — ciclo de vida + trunk_prefix".

---

## Camada 2 — Os 4 portões de `isAvailable` (PONTO ÚNICO)

`src/services/AgentStateService.js`. Os 3 tipos chamam `countAvailable`→`isAvailable` — adicionar um portão aqui cobre todos.

```js
isAvailable(extension, wrapupMs = 0) {
  if (this.getState(extension) !== "IDLE") return false;                                  // 1. PRESENÇA
  if (this.isInWrapup(extension, wrapupMs)) return false;                                 // 2. WRAP-UP
  if (this.deviceStateService && !this.deviceStateService.isFree(extension)) return false;     // 3. DEVICE
  if (this.dndStateService && this.dndStateService.isBlocking(extension)) return false;         // 4. DND
  return true;
}

countAvailable(extensions, wrapupMs = 0) {
  return extensions.reduce((acc, ext) => (this.isAvailable(ext, wrapupMs) ? acc + 1 : acc), 0);
}
```

| # | Portão | Pergunta | Modelo | Falha → |
|---|---|---|---|---|
| 1 | Presença `getState()==='IDLE'` | logado e sem pausa? | event-driven | pausa/logout/lock |
| 2 | Wrap-up `isInWrapup()` | passou da janela pós-chamada? | em memória (timestamp) | dentro da janela |
| 3 | Device `isFree()` | ramal não está em chamada? | event-driven · **fail-OPEN** | device ≠ `NOT_INUSE` |
| 4 | DND `isBlocking()` | ramal não está em "não perturbe"? | **polling** · **fail-CLOSED** | em DND ou sem leitura fresca |

**Assimetria proposital fail-open (device) × fail-closed (DND):** device é fail-open porque a infra de device-state pode estar incompleta p/ algum ramal — não travar a discagem por isso. DND é fail-closed porque o objetivo é **proteger o agente** (na dúvida, não perturbar) e, se o AMI cai, o Originate também não sairia (mesmo canal).

### Portão 1 — Presença (`AgentStateService`)

- **Estado:** `Map<extension, { state, since, raw }>`, `state ∈ {OFFLINE, IDLE, PAUSED, PAUSED_LOCKED, LOGIN_LOCKED}`. **IDLE = logado E sem pausa de qualquer tipo** (almoço, banheiro, **tabulação**…). Pausa vence login.
- **Hidratação (boot):** `SCAN app:Event:Agent:*` (chaves persistentes escritas pelo ez-call-api). Nunca `KEYS`.
- **Tempo real:** SUBSCRIBE no canal `agent-event` (`AgentEventListener`). Subjects: `agent-login`→IDLE, `agent-logout`→OFFLINE, `agent-pause`→PAUSED, `agent-unpause`→IDLE, `agent-pause-locked`→PAUSED_LOCKED, `agent-pause-unlocked`, `agent-login-locked`→LOGIN_LOCKED, `agent-login-unlocked`.
- **Race no boot:** eventos que chegam durante a hidratação ficam em `preReadyBuffer` e são drenados quando `isReady=true` (evita reidratação sobrescrever um unpause).

### Portão 2 — Wrap-up cooldown

- `isInWrapup(ext, wrapupMs)`: após uma chamada **ATENDIDA do dialer** terminar (HUNG_UP), o ramal fica indisponível por `wrapup_time_seconds` — **piso independente da pausa do painel** (convive com a tabulação). `0` = desligado.
- **Fluxo:** `CallTracker` (hook `onCallEnded` no HUNG_UP atendido) → `AgentStateService.markDialerCallEnded(ext)` grava timestamp em `_callEndedAt` → `isInWrapup` compara `Date.now() - t < wrapupMs`.
- **Duração:** `campaign.config.settings.wrapupSeconds` (de `dialer_campaign_settings.wrapup_time_seconds`, exposto pelo `CampaignRepository`). URA não tem (sem agente). Depende do `agentExtension` correto (fix de topologia do Automático).

### Portão 3 — Device / ocupação (`DeviceStateService`) — fail-OPEN

- **Pergunta:** ramal não está em chamada (livre no PJSIP)?
- **Estado:** `Map<ext, state>`; `isFree(ext)` = `state === "NOT_INUSE"`. **`null` (sem chave) → `true` (fail-open).**
- **Fonte:** chave Redis `app:Device:State:<ext>` (escrita pelo ez-call-api a cada `DeviceStateChange` do AMI, **incondicional**, TTL=-1) + canal pub/sub `device-state-change` (`{extension, state}`, só p/ agente logado). Hidrata via `SCAN app:Device:State:*`; mantém via `DeviceStateListener`.
- **Estados:** `NOT_INUSE` (livre) · `INUSE`/`BUSY`/`RINGING`/`UNAVAILABLE` (ocupado/indisponível).
- ⚠️ **DND NÃO muda o device-state** (ramal em DND continua `NOT_INUSE`) — por isso o device sozinho não barra DND (motivo do portão 4 existir).

### Portão 4 — DND (`DndStateService`) — polling, fail-CLOSED

- **Pergunta:** ramal não está em "não perturbe"?
- **Modelo:** ÚNICO serviço de estado por **polling** (DND não tem stream de eventos; vive no AstDB). `refresh()` periódico lê o ground-truth via AMI.
- **Leitura:** `AmiClient.getDnd(ext)` = `DBGet family=DND key=<ext>`; o valor chega num **evento `dbgetresponse`** correlacionado por `actionid` (NÃO no callback da ação); chave inexistente = "not found" → sem DND. Lê o AstDB de propósito para pegar DND ligado FORA do ez-call-api (ex.: código `*78` no telefone).
- **`isBlocking(ext)` (DECISÃO):** `true` (bloqueia) se **não** há leitura fresca dizendo "sem DND" — sem leitura **OU** `now-readAt > DIALER_DND_FRESH_TTL_MS` (15s) **OU** `dnd===true`. Bloqueia **qualquer** DND (não distingue motivo) — seguro porque o ez-call-api limpa o DND ao liberar o agente (`agentCallAvailable→delDnd`, espelho de `agentCallUnavailable→putDnd`).
- **Last-known:** falha transitória de um `getDnd` **mantém** o valor anterior (não rebaixa ramal livre por hiccup), envelhecendo só até o TTL.
- **Refresh:** `DIALER_DND_REFRESH_MS` (5s, fora do tick, imediato no start) sobre a união `QueueRosterService.getExtensionToQueuesMap().keys()` ∪ agentes ACTIVE de `findActive()`.
- **Kill-switch:** `DIALER_DND_REFRESH_MS=0` → o `DialerService` **não injeta** o serviço (`config.dialer.dndRefreshMs > 0 ? this.dndStateService : null`) → `isAvailable` ignora DND (comportamento legado). **Não basta o serviço no-opar** — sem a injeção condicional, fail-closed sem leituras paralisaria toda a discagem.

---

## Como cada tipo consome a disponibilidade

| Tipo | Roster (quem é candidato) | Pacing | Step |
|---|---|---|---|
| **PREDICTIVE** | membros **roteáveis** da fila — `QueueRosterService.getRoutableExtensions(queue)` (`status===1 && !paused`) | `ceil((available − pending) × aggressiveness)` | `steps/03-calc-availability.js` → `AgentAvailabilityService.computeAvailable` |
| **AUTOMATIC** | `dialer_campaign_agents` ACTIVE — `CampaignRepository.getActiveAgentExtensions` | 1:1 (1 lead por agente livre, aggressiveness=1.0) | `steps/automatic/agent-availability.js` |
| **URA** | sem agente; gate opcional `require_agents` (limiar `min_available_agents`) | `max_parallel_calls − ativas` | strategy URA |

Todos terminam em `countAvailable`→`isAvailable` (os 4 portões). O `AgentAvailabilityService` (preditivo) ainda tem fallback "snapshot-based" (`QueueStatus.availableMembers` do AMI) quando o roster stream ainda não conhece a fila nos 1-2 primeiros ticks.

> **Preditivo — pré-gate de fila (2026-06-05):** antes dos 4 portões em memória, o caminho stream do Preditivo conta só os ramais que a **fila realmente rotearia** — `getRoutableExtensions` filtra `status===1 (NotInUse) && paused===false` da visão do `QueueStatus` (que o tick já busca). Isso evita over-dial para membro **pausado na fila** com device `NOT_INUSE` e presença `IDLE` (a pausa de fila pode não estar na presença — ex.: lock de tabulação do dialer; ou divergência). `QueueRosterService` guarda esse estado num Map **paralelo** `memberStates` (o `rosters` Set fica intacto p/ não quebrar `getExtensionToQueuesMap`/diff-log/união-do-DND). **Só Preditivo** — Automático (sem fila) e URA (sem agente) não têm `QueueMember.paused`; lá a pausa de painel já é pega por presença. Ver `2026-06-05-dialer-predictive-queue-pause-design.md`.

---

## Fontes de dados / contratos cruzados

Quem **escreve** é sempre o `ez-call-api` (PHP); o dialer **lê**. Zero hop HTTP — tudo via Redis/AMI.

| Sinal | Onde vive | Modelo | Escreve | Lê (dialer) |
|---|---|---|---|---|
| Presença | `app:Event:Agent:{login,pause,login-locked,pause-locked}:<ext>` (persistente) + canal `agent-event` | event-driven | ez-call-api (painel do operador) | `AgentStateService` (SCAN boot + SUBSCRIBE) |
| Device | `app:Device:State:<ext>` (TTL=-1) + canal `device-state-change` | event-driven | ez-call-api (a cada `DeviceStateChange` AMI) | `DeviceStateService` (SCAN boot + SUBSCRIBE) |
| DND | AstDB `family=DND` (NÃO no Redis) | **polling AMI** | ez-call-api (`putDnd`/`delDnd`) **e** telefone (`*78`) | `DndStateService` (`AmiClient.getDnd` periódico) |
| Wrap-up | em memória (`_callEndedAt`) | derivado | — (interno do dialer, via `CallTracker`) | `AgentStateService` |
| Config campanha | `dialer_campaigns` + `dialer_campaign_settings` (MySQL) | leitura por tick | ez-call-api (admin) | `CampaignRepository.findActive` |
| Roster fila | AMI `QueueStatus` (a cada tick) + calibração `DIALER_ROSTER_CALIBRATION_MS` (60s) | poll | Asterisk | `QueueRosterService` |

### Envs relevantes

| Env | Default | Portão/camada |
|---|---|---|
| `DIALER_TICK_INTERVAL_MS` | 5000 | cadência do tick |
| `TIMEZONE` | `America/Sao_Paulo` | vigência/horário |
| `DIALER_ROSTER_CALIBRATION_MS` | 60000 | roster (preditivo) |
| `DIALER_DND_REFRESH_MS` | 5000 | DND (`0`=kill-switch) |
| `DIALER_DND_FRESH_TTL_MS` | 15000 | DND (teto de frescor / fail-closed) |
| `wrapup_time_seconds` (por campanha, no banco) | 5 | wrap-up |

---

## Observabilidade / debug — "por que este ramal foi (ou não) discado?"

O `SnapshotPublisher` anexa a cada agente do snapshot: `state` (presença), `deviceState` (ocupação), `dnd` (true/false/null), `since`, `queues`. O monitor (`bin/monitor`) mostra o estado + tag `DND` vermelha quando em DND.

```bash
# 1) Estado que o dialer "sabe" de cada ramal (presença + device + dnd):
docker exec ez-call-redis sh -lc 'redis-cli -a "$REDIS_PASS" GET dialer:debug:snapshot' \
  | jq '.agents[] | {extension, state, deviceState, dnd, queues}'
#   (modo local: chave dialer:debug:snapshot:local)

# 2) Por que a CAMPANHA não disca (gate de campanha):
docker exec ez-call-redis sh -lc 'redis-cli -a "$REDIS_PASS" GET dialer:debug:snapshot' \
  | jq '.campaigns[] | {id, name, formula, toDial, available}'
#   formula = "fora da vigência (período)" | "fora do horário (schedule)" | "URA sem trunk_prefix..." | fórmula de pacing

# 3) Chaves de presença/device persistentes (ground-truth do ez-call-api):
docker exec ez-call-redis sh -lc 'redis-cli -a "$REDIS_PASS" --scan --pattern "app:Event:Agent:*"'
docker exec ez-call-redis sh -lc 'redis-cli -a "$REDIS_PASS" GET "app:Device:State:<ext>"'

# 4) DND real no AstDB (o que o portão 4 lê via AMI):
#    via CLI do Asterisk:  database get DND <ext>     (vazio = sem DND)
```

**Roteiro de diagnóstico "ramal aparece livre mas não disca" (ou vice-versa):**
1. `formula` da campanha no snapshot → barrou na Camada 1? (vigência/horário/trunk_prefix)
2. `state` ≠ IDLE → presença (pausa/logout/lock).
3. `deviceState` ≠ NOT_INUSE → em chamada.
4. `dnd` = true → em DND. `dnd` = null → sem leitura fresca (fail-closed: não disca; ver AMI/refresh).
5. wrap-up: ramal acabou de finalizar chamada atendida há < `wrapup_time_seconds`.

---

## Pontos de extensão — como adicionar um 5º portão

O step 03 já lista candidatos futuros: **skills**, **janela preditiva**, etc. Para plugar um portão novo de RAMAL:

1. Criar o serviço de estado (event-driven se houver stream; polling se não — espelhe `DndStateService`).
2. Injetar opcional no `AgentStateService` (como `deviceStateService`/`dndStateService`) e adicionar **uma linha** em `isAvailable` (cobre os 3 tipos de uma vez).
3. **Decidir fail-open vs fail-closed** conscientemente (infra incompleta não deve travar? → open; proteção do agente/segurança? → closed). Documentar a escolha.
4. Expor no snapshot (`SnapshotPublisher`) + monitor (`bin/monitor`) para observabilidade — senão vira "excluído por motivo invisível".
5. Kill-switch via env quando fizer sentido (e lembrar: desligar = **não injetar**, não só no-opar).

Para um gate de CAMPANHA novo (ortogonal a "como disco"): adicionar no `DialerPipeline.runTick` antes do `pickStrategy`, com `pacing={toDial:0, formula:<motivo>}` + `continue`.

---

## Referências

- Specs: `docs/superpowers/specs/2026-06-04-dialer-dnd-availability-design.md` (DND), `2026-06-01-dialer-types-vision.md` (tipos), schedule/URA em `2026-06-03-ura-call-lifecycle-design.md`.
- Memórias: [[project_dialer_dnd_availability]], [[reference_dialer_device_state_availability]], [[project_dialer_schedule_feature]], [[project_dialer_types_feature]].
- `CLAUDE.md` deste serviço (resumo + ponteiro para esta doc).
