# Discador — Limpeza de campos do modal + Wrap-up real (cooldown)

> **For agentic workers:** plano por CAMADA. Mistura **remoções** (frontend/validação) com **1 feature nova** (wrap-up cooldown no runtime). Sem migration — colunas do banco ficam.

**Goal:** enxugar o modal de campanha (remover campos que o runtime não honra e que não têm uso no momento) e **ligar o wrap-up** como cooldown de re-elegibilidade (piso de 5s pós-chamada), independente da pausa do painel.

**Decisões (fechadas com o usuário 2026-06-01):**
- Preditivo: **remover** Mín. agentes + Máx. paralelas.
- Automático: **remover** Máx. paralelas (redundante no 1:1).
- Comuns: **remover** Timeout (runtime fica no default + comentário), **remover** Prioridade callbacks + regular.
- Seção **Integração**: **remover** do modal.
- **Wrap-up (Preditivo+Automático): LIGAR** como cooldown, default **5s**, piso convivendo com a tabulação. `0` = sem cooldown. URA não tem (sem agente).

**Sem migration / sem mudança PHP obrigatória:** as colunas (`min_available_agents`, `max_parallel_calls`, `call_timeout_seconds`, `callbacks_priority`, `regular_priority`, `integration_*`, `wrapup_time_seconds`) continuam no banco; o `defaultSettings()` do PHP segue preenchendo. O form só deixa de enviar as removidas. `min_available_agents` e `max_parallel_calls` **continuam sendo usados pela URA** — não somem do schema, só saem do Preditivo/Automático/comuns.

---

## Camada 1 — Runtime (dialer): Wrap-up cooldown (a parte nova)

**Conceito:** ao terminar uma chamada ATENDIDA do discador para o agente X, marca `X` com timestamp; o cálculo de disponibilidade exclui X enquanto `(agora − fim) < wrapup_ms`. Pré-requisito já satisfeito: `agentExtension` correto (fix de topologia).

### Task 1.1 — `AgentStateService`: rastrear fim de chamada + considerar wrap-up
**Files:** `src/services/AgentStateService.js`; `test/AgentStateService.wrapup.test.js` (criar).

- [ ] **Teste (falha primeiro):** `markDialerCallEnded(ext)` + `isInWrapup(ext, wrapupMs)`; `countAvailable([ext], wrapupMs)` exclui quem está em wrap-up; `wrapupMs=0` ⇒ nunca em wrap-up; IDLE fora da janela conta normal.
- [ ] No construtor: `this._callEndedAt = new Map();`
- [ ] `markDialerCallEnded(extension)` → `if (extension) this._callEndedAt.set(String(extension), Date.now());`
- [ ] `isInWrapup(extension, wrapupMs = 0)` → `if (!wrapupMs) return false; const t = this._callEndedAt.get(String(extension)); return t != null && (Date.now() - t) < wrapupMs;`
- [ ] `isAvailable(extension, wrapupMs = 0)` → `return this.getState(extension) === "IDLE" && !this.isInWrapup(extension, wrapupMs);` (param novo com default 0 = retrocompatível).
- [ ] `countAvailable(extensions, wrapupMs = 0)` → contar `this.isAvailable(ext, wrapupMs)`.

### Task 1.2 — `CampaignRepository`: expor `wrapupSeconds`
**Files:** `src/repositories/CampaignRepository.js`.

- [ ] No objeto `settings` mapeado em `findActive`, adicionar `wrapupSeconds: s ? Number(s.wrapup_time_seconds ?? 0) : 0,` (hoje `wrapup_time_seconds` é descartado).

### Task 1.3 — `CallTracker`: disparar fim de chamada
**Files:** `src/state/CallTracker.js`.

- [ ] Construtor: aceitar `onCallEnded = null` (mesmo padrão de `onAnswered`).
- [ ] No branch `Hangup` com `attempt.answered_at` (transição → `HUNG_UP`), após calcular `talk_time_sec`, disparar (tolerante a erro): `if (this.onCallEnded && attempt.agentExtension) Promise.resolve(this.onCallEnded({ extension: attempt.agentExtension, campaignId: attempt.campaignId })).catch(...)`. (Só chamadas ATENDIDAS geram wrap-up; NO_ANSWER/BUSY não.)

### Task 1.4 — `DialerService`: ligar o hook
**Files:** `src/DialerService.js`.

- [ ] No `new CallTracker({...})`, adicionar `onCallEnded: ({ extension }) => this.agentStateService.markDialerCallEnded(extension),`.

### Task 1.5 — Aplicar wrap-up no cálculo de disponibilidade
**Files:** `src/services/AgentAvailabilityService.js`; `src/pipeline/steps/03-calc-availability.js`; `src/pipeline/steps/automatic/agent-availability.js`.

- [ ] **Preditivo:** `computeAvailable(queueSnapshot, wrapupMs = 0)` passa `wrapupMs` para `countAvailable(exts, wrapupMs)`. Step 03: `const wrapupMs = (campaign.settings?.wrapupSeconds || 0) * 1000;` e `computeAvailable(campaign.snapshot, wrapupMs)`. Incluir no `reasoning` quantos estão em wrap-up (diagnóstico).
- [ ] **Automático:** em `agent-availability.js`, `const wrapupMs = (campaign.settings?.wrapupSeconds || 0) * 1000;` e `extensions.filter((e) => agentStateService.isAvailable(e, wrapupMs))`. (Hoje o `campaign.settings` do Automático vem do mesmo `CampaignRepository` — confirmar que `wrapupSeconds` chega; se a strategy não usa `campaign.settings`, ler via `campaign.config`/repo.)

### Task 1.6 — Timeout hardcoded (comentar)
**Files:** `src/services/CallOriginatorService.js` (defaults `timeoutMs ?? 0 / ?? 30000`).

- [ ] Comentar nos 3 originates: `// timeout hardcoded (default). Futuro: configurável nas configurações de SISTEMA, não por campanha.`

### Task 1.7 — (opcional) Snapshot/monitor
- [ ] Expor `inWrapup` por agente no `SnapshotPublisher` (debug). Opcional — não bloqueia.

---

## Camada 2 — Validação (Zod) `campaign-validation.ts`
**Files:** `src/modules/dialer/campaigns/campaign-validation.ts` (ez-call-frontend).

- [ ] `sharedSettings`: **remover** `max_parallel_calls`, `call_timeout_seconds`, `callbacks_priority`, `regular_priority`. Manter `max_attempts_per_phone`, `retry_interval_minutes`, `is_enabled`.
- [ ] `predictiveSettings`: **remover** `min_available_agents`. Manter `aggressiveness_level`, `wrapup_time_seconds`, `pause_all_queues`.
- [ ] `automaticSettings`: manter `wrapup_time_seconds` + shared. (Nada de max_parallel.)
- [ ] `uraSettings`: **adicionar** `max_parallel_calls` (a URA ainda usa; saiu do shared). Manter `min_available_agents` + `type_config`.
- [ ] Outer `campaignSchema`: **remover** `integration_url` e `integration_enabled`.
- [ ] `campaignDefaults`: remover os campos removidos; **`settings.wrapup_time_seconds: 5`** (default novo); remover `integration_*` do topo.

---

## Camada 3 — Form `campaign-form.tsx`
**Files:** `src/modules/dialer/campaigns/campaign-form.tsx`.

- [ ] **Aba Preditivo:** remover `NumberInput settings.min_available_agents` e `NumberInput settings.max_parallel_calls`. Reorganizar grids: ficam Fila + Agressividade + Wrap-up + switch Pausar filas. (Agressividade pode ir sozinha ou par com Wrap-up.)
- [ ] **Aba Automático:** remover `NumberInput settings.max_parallel_calls`. Fica só Wrap-up + o texto explicativo.
- [ ] **Comuns:** remover `call_timeout_seconds`, `callbacks_priority`, `regular_priority`. Grid de 3 (tentativas/intervalo/timeout) vira 2 (tentativas/intervalo); remover a linha de prioridades; manter `is_enabled`.
- [ ] **Remover a seção `Integração`** inteira (Input URL + Switch).
- [ ] `handleTypeChange`: remover o fill de `min_available_agents` no ramo PREDICTIVE; garantir wrap-up default no ramo (PREDICTIVE/AUTOMATIC) se `== null` → 5. URA continua setando type_config (sem mexer).
- [ ] Limpar imports órfãos se algum componente deixar de ser usado (provável: nenhum — `Input`/`Switch`/`NumberInput` seguem usados em outras abas).
- [ ] `campaign-dialog.tsx`: a normalização de `max_parallel_calls ""→null` segue válida (agora só URA tem o campo) — manter.

---

## Verificação
- [ ] Runtime: `cd ez-call-dialer && node --test` → tudo verde, incluindo o novo `AgentStateService.wrapup.test.js`.
- [ ] Frontend: `cd ez-call-frontend && npx tsc --noEmit` → 0 erros.
- [ ] Visual (Playwright): Preditivo sem Mín.agentes/Máx.paralelas/Timeout/Prioridades; Automático só Wrap-up; sem seção Integração; Wrap-up default 5; URA intacta (Máx. simultâneas + Exigir agentes + URA).
- [ ] (Opcional ao vivo) Automático com `wrapup=5`: após uma chamada, o agente fica ~5s fora do `available` antes da próxima — observar no log do step de disponibilidade.

## Riscos / notas
- `AgentStateService.isAvailable` ganha 2º parâmetro com default `0` — retrocompatível com chamadas existentes.
- `wrapup` por-agente é global ao ramal (não por-campanha); a DURAÇÃO usada é a da campanha sendo avaliada no tick. Para o caso de uso atual (1 campanha ativa por agente) é suficiente.
- Default do form (5s) pode divergir do `defaultSettings()` do PHP (provável 0) — opcional alinhar o PHP depois; não bloqueia (o form envia 5).
