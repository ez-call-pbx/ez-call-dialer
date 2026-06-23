# Discador — 3 Tipos: Plano de Testes Consolidado

> Cobre a feature completa **Preditivo · Automático · URA** ponta-a-ponta: backend PHP (`ez-call-api`), runtime Node (`ez-call-dialer`) e frontend (`ez-call-frontend`). Consolida o que já foi validado ao vivo em 2026-06-01 e o que falta cobrir.

**Status geral (2026-06-01):** runtime dos 3 tipos COMPLETO e validado ao vivo; frontend (Fase 2) implementado + `tsc` limpo + validado visualmente via Playwright. Pendências registradas no fim.

---

## 0. Pré-condições do ambiente

| Item | Como deixar pronto |
|---|---|
| Infra | `./docker-compose-dev.sh up -d ez-call-mysql ez-call-redis ez-call-ami-events ez-call-api ez-call-nginx` |
| Dialer (runtime) | `cd ez-call-dialer && npm run dev:local` (host; `.env.local`, snapshot `dialer:debug:snapshot:local`, `DIALER_DRY_RUN` controla real×log) |
| Frontend | Já roda em `localhost:3000`; acessar SEMPRE por **`http://localhost:88`** (nginx → next; cookie `EZCALL` SameSite=Lax quebra em :3000) |
| Seed de teste | `seeds/manual-test-seed-automatic-ura.sql` (Automático + URA, ambos PAUSED, nº real `34991922846`, agente `6666`, URA `ivr_id=1`) |
| Agente | Ramal `6666` LOGADO e IDLE no painel (gate do Automático) + softphone registrado |
| Segurança | Deixar `DIALER_DRY_RUN=true` e campanhas PAUSED entre testes; flipar para `false` só na hora do teste real, com 1 campanha ACTIVE por vez |

---

## 1. Backend / API (`ez-call-api`, PHP 7.4)

### 1.1 `type_config` persiste (create/update)
- [ ] `POST /dialer/campaigns/` com `settings.dialer_type=URA` + `settings.type_config={ivr_id:1,trunk_prefix:"55360120",did:"32187099",require_agents:false}` → 200/201.
- [ ] `GET /dialer/campaigns/{id}` devolve `settings.type_config` round-trip (objeto, não string). **Falha esperada se** faltasse `type_config` em `$fillable`/`$casts` do `DialerCampaignSettings` (já corrigido — Task 0).
- [ ] Conferir no banco: `SELECT type_config FROM dialer_campaign_settings WHERE campaign_id=?` → JSON com `ivr_id` inteiro.

### 1.2 Endpoint de URAs `GET /dialer/ivrs/list`
- [ ] `GET /dialer/ivrs/list` autenticado → 200 + `Array<{value:string,label:string}>` (lê `ivr_details` do asterisk_db).
- [ ] **Trailing-slash (Slim estrito):** `GET /dialer/ivrs/list` → 200/401; `GET /dialer/ivrs/list/` → **404**. O frontend chama SEM barra. (Validar via Node http, não curl — curl pode faltar no PATH do sandbox.)
- [ ] Enum aceito: criar campanha com `dialer_type` em `{PREDICTIVE,AUTOMATIC,URA}` → o `validate()` do controller não restringe o tipo, então todos passam.

---

## 2. Frontend / UI (`ez-call-frontend` — modal de campanha em abas)

> Acessar `localhost:88` → login admin → Discador → Campanhas → **Nova campanha**. ✅ **validado via Playwright em 2026-06-01** (screenshots `dialer-modal-preditivo.png`, `dialer-modal-ura.png`).

> ⚠️ **Atualizado 2026-06-01 (limpeza de campos):** o modal foi enxugado — Nome+Projeto na mesma linha; Integração, Timeout, Mín.agentes/Máx.paralelas (Preditivo/Automático) e prioridades REMOVIDOS; Wrap-up ligado (default 5s). Ver [[project-dialer-types-feature]] + plano `2026-06-01-dialer-fields-cleanup-and-wrapup.md`.

### 2.1 Estrutura em abas
- [x] Seção "Dados básicos" (**Nome + Projeto na mesma linha** + Descrição) — **sem** Integração.
- [x] Seção "Discagem" com **tablist [Preditivo | Automático | URA]**, cada aba com ícone Lucide (Gauge/PhoneOutgoing/Bot), **sem emoji**.
- [x] Aba **Preditivo** default ao abrir nova campanha.
- [x] Campos compartilhados (**tentativas/intervalo/`Configuração ativa`** — sem timeout/prioridades) **fora** das abas.

### 2.2 Campos condicionais por aba (matriz — pós-limpeza)
- [x] **Preditivo:** Fila* + Agressividade + **Wrap-up (default 5)** + "Pausar todas as filas". **Sem** Mín. agentes / Máx. paralelas.
- [x] **Automático:** texto explicativo (1:1) + **Wrap-up (default 5)**. **Sem** Máx. paralelas.
- [x] **URA:** dropdown URA* + Máx. simultâneas (`max_parallel_calls`) + toggle "Exigir agentes" + (condicional) Mín. agentes quando ON + Prefixo tronco/DID. (URA é o único tipo que mantém max_parallel/min_agents.)

### 2.3 Dropdown de URA
- [x] Abrir o dropdown popula com as URAs do backend (`URA-teste`, `DIRETO - RAMAL`) → confirma `/dialer/ivrs/list` + Select dentro do Dialog (z-index OK, sem precisar `modal={false}`).
- [x] Selecionar uma URA fixa o valor no combobox.

### 2.4 Validação / regras
- [ ] **Fila obrigatória só no Preditivo** (`superRefine`): submeter Preditivo sem fila → erro no campo `queue_name`; Automático/URA submetem sem fila.
- [ ] **URA sem IVR** → bloqueia submit (Select `required`; mensagem Zod "Selecione uma URA" só apareceria se houvesse zodResolver — hoje aparece "Campo obrigatório", aceitável).
- [ ] **Troca de aba** preenche defaults do ramo (não trava o submit por campo faltante do ramo novo).

### 2.5 Edição (carregar campanha existente)
- [ ] Editar a campanha **URA** do seed → abre já na aba **URA**, com a URA selecionada (`ivr_id` stringificado p/ o Select exibir).
- [ ] Editar a **Automático** → abre na aba Automático; **Preditivo** → aba Preditivo com fila preenchida.
- [ ] `type_config` sobrevive ao merge na edição (não some o ivr_id/trunk_prefix/did).

### 2.6 Submit (shaping em `campaign-dialog.handleSubmit`)
- [ ] Criar URA → no banco `type_config.ivr_id` é **número** (não `"1"`).
- [ ] `Máx. paralelas` vazio → persiste `null` (não `""`).

---

## 3. Runtime — Dialer Node (`ez-call-dialer`)

### 3.1 Preditivo (regressão — comportamento original intacto)
- [ ] Campanha PREDICTIVE com fila `100`, agente IDLE na fila → tick origina via `callQueue` (`Local/<num>@EZSOFT` → fila), CallerID com marcador `DISC_<campaignId>`.
- [ ] ANSWERED via **AgentConnect** (evento de fila); attempt grava `extension` do agente (do `destchannel`).
- [ ] Pacing pela fórmula `ceil((available − pending) * aggressiveness)`.

### 3.2 Automático (`callExtension`, 1:1 ramal↔lead) — ✅ validado ao vivo (attempt 56)
- [x] Campanha AUTOMATIC ACTIVE + agente `6666` IDLE + `DIALER_DRY_RUN=false` → tick origina `SIP/6666` (ramal toca 1º).
- [x] Ao atender o ramal, disca o lead via tronco; **`extension=6666`** no attempt (NÃO `TARIFADOR` — fix #1).
- [x] **ANSWERED via BridgeEnter** (fix #2: `BridgeEnter` liberado no StreamListener + `directExtension` no CallTracker) → `answered_at` preenchido.
- [x] Hangup raiz → **FINISHED com `talk_seconds>0`** (attempt 56: ringing 12:54:58 → answered 12:55:01 → ended 12:57:04, talk=123s).
- [ ] Lock do agente no ANSWERED (DBPut DND + QueuePause via AMI) — verificar no astdb/queue do Asterisk (NÃO cria chave Redis `app:Event:Agent:pause`; estado interno do dialer p/ 6666 segue IDLE — esperado).
- [ ] `dialer-call` publicado no ANSWERED (dispararia a tela de tabulação no painel).
- [ ] WRAP_UP→CLOSED via tabulação no painel (`agent-pause`/`agent-unpause`) — validação integrada com frontend.

### 3.3 URA (`callIvr`, tronco direto → `ivr-N,s`) — ✅ validado ao vivo (attempt 52)
- [x] Campanha URA ACTIVE + `DIALER_DRY_RUN=false` → tick origina `SIP/TARIFADOR/<trunkPrefix><número>` → `ivr-1,s` = **1 CDR**.
- [x] `src` do CDR = número real (sem marcador DISC); `did` carimbado via `Variable: CDR(did)=`.
- [x] Atendida no celular → URA toca; ciclo no attempt (id 52: ringing→answered→ended, ~52s, FINISHED).
- [ ] Pacing = `max_parallel_calls − ativas`; `CallTracker.countActive` conta só EM-VOO (URA atendida em HUNG_UP sem agente NÃO trava o cap).
- [ ] Gate opcional: `require_agents=true` só disca se há agente IDLE (default OFF não consulta agentes).

### 3.4 Testes unitários (Node)
- [x] `cd ez-call-dialer && node --test` → **40/40 verde**. Cobrem em especial:
  - `test/CallTracker.agentExtension.test.js` — fila preenche do destchannel; callExtension preserva o conhecido (guard `directExtension`).
  - `test/CallTracker.answered.test.js` — BridgeEnter atende SÓ em `directExtension`; fila atende via AgentConnect.
  - `test/StreamListener.bridgeEnter.test.js` — `BridgeEnter` chega ao tracker.
  - `test/CallTracker.countActive.test.js` — conta só EM-VOO + `_cleanup` purga terminais antigos (leak fechado).

---

## 4. Validações ao vivo já realizadas (evidência)

| attempt | tipo | extension | status | talk | veredito |
|---|---|---|---|---|---|
| 52 | URA | (sem agente) | FINISHED | ~52s | ✅ URA ponta-a-ponta |
| 53 | Automático | ❌ TARIFADOR | NO_ANSWER | 0 | bug #1 (corrigido) |
| 55 | Automático | ✅ 6666 | NO_ANSWER | 0 | bug #2 (corrigido) |
| **56** | **Automático** | **✅ 6666** | **FINISHED** | **123s** | ✅ Automático ponta-a-ponta |

Os 2 bugs de topologia do Automático foram caçados POR essas chamadas reais (DRY_RUN e unit tests com eventos em shape de fila não pegavam). Detalhe em [[project-dialer-types-feature]] (memória) e nas docs de visão/planos em `docs/superpowers/`.

---

## 5. Pendências / limitações conhecidas (não-bloqueantes)

1. **WRAP_UP→CLOSED do Automático** só fecha com tabulação pelo painel (frontend) — validação integrada pendente.
2. **Lock do agente** (DND+QueuePause via AMI) não reflete na chave Redis `app:Event:Agent:pause` (só o PHP cria) → verificar no astdb do Asterisk; estado interno do dialer p/ o ramal segue IDLE (esperado).
3. **`NumberInput` não aceita decimal** (`replace(/\D/g,"")`) → `aggressiveness_level` (0.1–10) fica inteiro na prática. Pré-existente, componente compartilhado, fora do escopo.
4. **`<Form>` sem `zodResolver`** → transforms do Zod não rodam no submit (validação é por-campo); números vão como string (app-wide, backend tolera). Mitigado no shaping p/ `ivr_id`/`max_parallel_calls`.
5. **Leak teórico de `activeAgents`** se um ANSWERED nunca receber Hangup raiz (pré-existente, raro — ver [[project-dialer-types-feature]]).
6. **Backlog:** tornar a API Slim tolerante a barra final (middleware de normalização) — ver [[ezcall-trailing-slash-routes]].

---

## 6. Como rodar — resumo rápido

```bash
# Unit (runtime)
cd ez-call-dialer && node --test

# Typecheck (frontend)
cd ez-call-frontend && npx tsc --noEmit

# Endpoint URA (rota existe?) — via Node (curl pode faltar no PATH)
node -e 'require("http").get({host:"127.0.0.1",port:8000,path:"/dialer/ivrs/list"},r=>{console.log(r.statusCode);r.resume()})'

# Teste real (1 tipo por vez): seed → ativar 1 campanha → DIALER_DRY_RUN=false → observar attempt → reverter
docker exec ez-call-mysql mysql -uroot -p"$PASS" ezcall < seeds/manual-test-seed-automatic-ura.sql
# UPDATE dialer_campaigns SET status='ACTIVE' WHERE name='Teste Manual - URA';  (ou Automatico)
# ... validar ... depois: status='PAUSED' + DIALER_DRY_RUN=true
```
