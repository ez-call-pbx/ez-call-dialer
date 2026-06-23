# ez-call-dialer

> Serviço de **discagem automática** (originator). Conecta no AMI do Asterisk, escuta o Redis Stream/Pub-Sub publicado pelo [ez-call-ami-events](../ez-call-ami-events/CLAUDE.md), e usa o MySQL via **Sequelize** para ler/escrever campanhas, leads, fila de discagem e tentativas.

> 📖 **Comece por aqui:** [`docs/DIALER_OVERVIEW.md`](docs/DIALER_OVERVIEW.md) — overview didático (relação das 18 tabelas, fluxo do tick passo a passo, ciclo de vida da chamada, resultados esperados das execuções e roadmap de fases).
>
> 📖 **Disponibilidade ("posso discar este ramal agora?"):** [`docs/AVAILABILITY.md`](docs/AVAILABILITY.md) — doc canônica e profunda das 2 camadas (campanha → ramal), os 4 portões do `isAvailable`, fontes de dados/contratos, debug e pontos de extensão. **Leia antes de mexer em disponibilidade/pacing.**

> **Schema de banco `dialer` (cutover DEV 2026-06-18):** este serviço conecta via `DIALER_DB_*` (fallback `EZCALL_DB_*`, mesmo servidor `ez-call-mysql`) ao schema **`dialer`** — criado automaticamente no boot por `DbClient.ensureDatabase()` antes das migrations Sequelize. O init-db do MySQL NÃO cria este schema; o serviço é o único dono (existência + estrutura). PROD ainda pendente de cutover.

> **Estado atual (3 TIPOS — COMPLETO, 2026-06-01):** o discador suporta **Preditivo · Automático · URA** (enum `dialer_campaign_settings.dialer_type` + coluna JSON `type_config`). Pipeline = **Strategy por tipo** (`src/pipeline/strategies/`): cada tipo reusa os steps de claim/persistência da fila (`dialer_campaign_dial_queue`, sem mocks) e troca só *availability* + *originate*. Origina via `CallOriginatorService`, correlaciona `uniqueid/linkedid`, roda o ciclo de estado no banco (RINGING/ANSWERED/FINISHED/FAILED) e reage a `agent-event`. **Validado ao vivo (URA + Automático) + unit 40/40.** Detalhe na seção **"Tipos de discador"** logo abaixo + [test plan](docs/superpowers/plans/2026-06-01-dialer-types-test-plan.md) + [visão](docs/superpowers/specs/2026-06-01-dialer-types-vision.md). ⚠️ As seções *"O que faz / NÃO faz neste estágio"* mais abaixo são **contexto histórico do estágio 1** (mocks/observe-only) — superadas; valem como narrativa de evolução, não como estado atual.

## Tipos de discador (Preditivo · Automático · URA)

A campanha define o comportamento por `dialer_campaign_settings.dialer_type` + a coluna JSON **`type_config`** (aditiva; hoje só a URA usa). O tick fino delega a uma **Strategy** (`src/pipeline/strategies/{PredictiveStrategy,AutomaticStrategy,UraStrategy}.js`, registradas em `strategies/index.js#pickStrategy`, fallback fail-soft para tipo não implementado).

| Tipo | Origina | Roster / disponibilidade | Pacing | ANSWERED detectado por |
|---|---|---|---|---|
| **PREDICTIVE** | `callQueue` (`Local/<num>@EZSOFT` → fila, CallerID limpo + `Variable: CDR(userfield)=DISC`) | membros da **fila** | fórmula `ceil((available − pending) × aggressiveness)` | **AgentConnect** (evento de fila) |
| **AUTOMATIC** | `callExtension` (`SIP/<ramal>` toca 1º; ao atender, disca o lead) | roster `dialer_campaign_agents` (ACTIVE) IDLE; 1:1 por agente livre | 1:1 (1 lead por agente livre) | **BridgeEnter** (não há AgentConnect sem fila) |
| **URA** | `callIvr` (tronco direto `SIP/TARIFADOR/<trunkPrefix><num>` → `ivr-N,s`, 1 CDR) | sem agente; gate opcional `require_agents` | `max_parallel_calls − ativas` | **`Newstate=Up`** no canal raiz (sem agente → não há AgentConnect/BridgeEnter); `countActive` conta só EM-VOO |

**⚠️ Gotcha de topologia (callExtension/Automático) — central para o CallTracker:** na FILA o agente é o **destino** do Dial (o `destchannel` do `DialBegin` é o ramal → de lá sai o `agentExtension`, e o ANSWERED vem do `AgentConnect`). No `callExtension` a topologia é **invertida**: o agente (`SIP/<ramal>`) é a **origem** do Originate e o `destchannel` é o **tronco** (`SIP/TARIFADOR`) discando o lead. Por isso o attempt carrega `directExtension=true` (setado no `register`):

- **`agentExtension`** vem do `register`/write-ahead (já conhecido); o `case "DialBegin"` só extrai do `destchannel` quando `!attempt.directExtension` — senão gravaria `TARIFADOR` como "agente".
- **ANSWERED**: o `case "BridgeEnter"` só conta como atendimento quando `directExtension` (senão `break`; na fila quem atende é o `AgentConnect`). Para isso, `BridgeEnter` precisa estar liberado no `StreamListener.isInteresting`.

Quem **adicionar um tipo novo** (ou um caller novo de Originate) deve respeitar esses dois pontos. Bugs reais (extension=TARIFADOR; chamada atendida virando NO_ANSWER) foram pegos só na chamada real — DRY_RUN e unit tests com eventos em shape de fila não pegavam. Cobertura: `test/CallTracker.{agentExtension,answered}.test.js` + `test/StreamListener.bridgeEnter.test.js`.

**Semântica do `extension` persistido no attempt (2026-06-08):** o campo `extension` de `dialer_campaign_call_attempts` deve refletir **quem ATENDEU**, não "quem a fila tocou". No **Automático** (`directExtension=true`) o `extension` é gravado já no `RINGING` (o ramal-alvo é direto — vale mesmo sem atender, vira carimbo de `failure_reason=AGENT_NO_ANSWER`). No **Preditivo/URA** (`directExtension=false`) a fila pode tocar vários ramais → o `extension` é gravado **só no `ANSWERED` (AgentConnect)**, NUNCA no RINGING (um abandono gravaria "último membro tocado" como falso agente). Fix em `CallTracker._stateToPatch` (case RINGING: `extension` condicional a `directExtension`). O carimbo **`AGENT_NO_ANSWER`** (originate do ramal falha no Automático) distingue "agente não atendeu" de "número não atendeu". A **timeline de attempts** ordena newest-first. Doc canônica: [`docs/LEAD_LIFECYCLE_GAPS.md`](docs/LEAD_LIFECYCLE_GAPS.md) (Gaps A/B/C/D + "Validação cross-tipo ao vivo" — inclui o fix do `extension` como Gap D).

**Wrap-up cooldown (Preditivo + Automático, 2026-06-01):** quando uma chamada ATENDIDA do discador termina (HUNG_UP), o ramal fica indisponível por `wrapup_time_seconds` — INDEPENDENTE da pausa do painel (piso que convive com a tabulação; `0` = desligado, default 5s). Fluxo: `CallTracker` (hook `onCallEnded` no HUNG_UP atendido) → `AgentStateService.markDialerCallEnded(ext)` (Map de timestamp por ramal) → `isAvailable(ext, wrapupMs)`/`countAvailable(exts, wrapupMs)` excluem quem está na janela. A duração vem de `campaign.config.settings.wrapupSeconds` (exposto pelo `CampaignRepository`). URA não tem (sem agente). Depende do `agentExtension` correto (fix de topologia). 

**Config por tipo no modal (consumo real):** o modal foi enxugado em 2026-06-01 para mostrar só o que o runtime honra: Preditivo = Fila + Agressividade + Wrap-up + Pausar-filas; Automático = Wrap-up; URA = ivr_id + max_parallel_calls (pacing, **OBRIGATÓRIO desde 2026-06-12** — default 1 pré-preenchido no modal + required + guard no submit; sem ele a URA fica ACTIVE mas `toDial=0` e não disca silenciosamente) + require_agents (gate) + min_available_agents (limiar do gate). **`trunk_prefix`/`did` SAÍRAM do modal (2026-06-12) → viraram config GLOBAL do sistema** (ver seção URA abaixo). **Removidos** (colunas ficam no banco, sem migration): `min_available_agents`/`max_parallel_calls` do Preditivo/Automático (só URA usa), `call_timeout_seconds` (Originate usa default; futuro=config de sistema), `callbacks_priority`/`regular_priority` (feature de callbacks indefinida), seção Integração. Comuns mantidos: tentativas, intervalo. (`is_enabled` foi REMOVIDO em 2026-06-08 — `status` virou o gate ÚNICO de discagem; coluna dropada na migration 0011, PAUSED é a forma de parar — ver [[reference-dialer-status-single-gate]].) Análise campo-a-campo + decisões em [[project-dialer-types-feature]].

**Frontend:** o tipo é uma **aba** no modal de campanha (`ez-call-frontend`, `campaign-form.tsx`), com campos condicionais + dropdown de URA (`GET /dialer/ivrs/list`, SEM barra final) + Zod `discriminatedUnion`. Agentes NÃO entram no modal.

## Janela de operação — 2 eixos: VIGÊNCIA (datas) + HORÁRIO (dayparting) — 2026-06-01

Cada campanha tem **dois controles temporais ortogonais que COMPÕEM** num único gate:
1. **Vigência** (`dialer_campaigns.starts_at`/`ends_at`, datetime nullable): o "envelope" de calendário — dias inclusivos `[start, end]`. null = sem limite (começa já / sem prazo).
2. **Horário** (coluna JSON `dialer_campaign_settings.schedule` = `{ enabled, days:["Monday".."Sunday"], start:"HH:MM", end:"HH:MM" }`; `enabled=false`/null → 24/7): dentro da vigência, dias-da-semana + janela de horário.

Decisões: schedule = **uma janela** p/ todos os dias; **mesmo dia** (fim > início; sem overnight na v1). Fora de qualquer um → campanha **continua ACTIVE mas não disca** (chamadas em curso terminam — o gate só bloqueia originar).

- **Gate (ÚNICO ponto):** `DialerPipeline.runTick`, DENTRO do loop por-campanha, ANTES de `pickStrategy(...).run(...)`: `dateOk = isWithinDateRange(startsAt, endsAt, now, tz)` **&&** `scheduleOk = isWithinSchedule(schedule, now, tz)` (helpers puros em `src/services/scheduleWindow.js`, testados — 58/58). Se algum falha: `campaign.pacing={toDial:0, formula:reason}` (reason = "fora da vigência (período)" ou "fora do horário (schedule)") + `continue`. Vale p/ Preditivo/Automático/URA de graça (é "quando posso discar?", ortogonal a "como disco?"). Um 4º tipo herda os dois.
- **Fuso:** `config.server.timezone` (env `TIMEZONE`, default `America/Sao_Paulo`). Dia-da-semana locale-independente (`["Sunday".."Saturday"][moment().tz(tz).day()]`). **Vigência compara DATAS** (`.slice(0,10)` da string) — o `DbClient` usa `dialectOptions.dateStrings:true`, então datetime volta como string wall-clock (sem pitfall de fuso).
- **Repo:** `CampaignRepository.findActive` mapeia `schedule`, `startsAt`, `endsAt` (re-lido a cada tick → mudança no banco reflete no tick seguinte, sem restart). Model Sequelize `CampaignSettings` declara `schedule` (JSON). PHP: `starts_at`/`ends_at` já em `DialerCampaign` ($fillable+cast+controller persiste); `schedule` em `DialerCampaignSettings` ($fillable + `'schedule'=>'array'`). Validação Zod no front. Migration `migrations/0006-campaign-schedule.sql`. UI: seções "Período de vigência" (2 DatePickers) + "Horários de operação" (Days+TimePicker) no `campaign-form.tsx`.

> **Migrations recentes (2026-06-02):** `migrations/0007-disposition-action-to-slug.sql` (renomeia/alarga `dialer_campaign_dispositions.action` → `slug` VARCHAR(150); backfill via console command PHP `dialer:backfill-disposition-slugs`), `migrations/0008-fields-drop-field-key.sql` (remove `dialer_campaign_fields.field_key` — o mapeamento de importação passa de `mapped_field_key` string para `mapped_field_id` FK) e `migrations/0009-lists-archived-at.sql` (adiciona `archived_at DATETIME(3) NULL` em `dialer_campaign_lists` + índice `idx_dialer_lists_archived` para soft-delete/arquivamento de mailing; mailing arquivado some da listagem mas preserva dados e auditoria; o serviço Node não consome `archived_at` — quem grava e filtra é o PHP). **(2026-06-04)** `migrations/0010-dialer-recycling.sql` (reciclagem — ver seção própria abaixo): cria `dialer_campaign_recycles` (auditoria de rodadas) + `dialer_campaign_dispositions.is_recyclable` + `dialer_campaign_leads.current_recycle_id` + `dialer_campaign_call_attempts.recycle_id` (+ índices). DDL plana. ⚠️ **Gotcha do migrator:** ele faz glob `*.sql` e **NÃO tem `.down.sql`** (sem rollback); o nodemon do dialer só reinicia ao mudar `.js`, então uma migração stand-alone `.sql` só aplica após tocar um `.js` ou dar restart no serviço.

- Validado ao vivo (snapshot): `ends_at` no passado → `formula:"fora da vigência (período)"` toDial=0; `schedule days:["Sunday"]` num Monday → `"fora do horário (schedule)"`; ambos dentro → pacing normal da strategy.

## URA — ciclo de vida da chamada + `trunk_prefix` obrigatório + reaper (2026-06-03)

**Ciclo de vida (a URA agora REGISTRA o desfecho).** Antes do fix, um attempt de URA ficava preso em `ORIGINATED` e o lead "Discando" eterno (sem perna de agente → o `CallTracker` nunca via AgentConnect/BridgeEnter; o `Hangup` caía num ramo que deixava o estado em `ORIGINATED`, sem case no `_stateToPatch`). Agora há um ramo `attempt.kind === "URA"` no `CallTracker`: o "atendeu" vem do canal raiz ir a **`Newstate=Up`** (evento `Newstate` foi whitelistado no `StreamListener`; `ura/originate` marca `kind:"URA"` no `register`). Atendida → `Hangup` → `FINISHED` / `dial_queue COMPLETED` / lead `COMPLETED` (sem `IN_ATTENDANCE`, sem hooks de agente/`onCallEnded`); sem Up → `NO_ANSWER` → `dial_queue FAILED` → `PhonePromotion` (retry/exhaust). Spec: [`docs/superpowers/specs/2026-06-03-ura-call-lifecycle-design.md`](docs/superpowers/specs/2026-06-03-ura-call-lifecycle-design.md).

**URA→fila→agente AGORA SUPORTADO (2026-06-12) — card + modal de tabulação igual ao preditivo.** Antes era "fora de escopo" (o `AgentConnect` da URA dava `log + break`). Quando uma campanha URA é roteada para uma FILA e um agente atende, o `case "AgentConnect"` (kind==="URA") chama `_handleUraAgentConnect(attempt)`: idempotente (flag `_uraAgentAnswered`; `AgentConnect` pode repetir), persiste o `extension` de quem atendeu (antes ficava nulo na URA→fila), cancela os cards perdedores (`_resolveRingingOnTransition`) e dispara **`onAnswered`** → `DialerService._handleAnswered` limpa o card do atendente, abre a `TabulationModal` e **trava o agente** (AMI DND+QueuePause `DIALER-TABULATION`; API destrava ao salvar) — fluxo idêntico ao preditivo. **Sutileza:** o `answered_at` já está setado no `Newstate=Up` (atendimento do CLIENTE, antes da fila), então o bloco normal do `AgentConnect` (`if (!answered_at)`) não serviria → o atendimento do AGENTE tem gatilho próprio (`_handleUraAgentConnect`), sem mexer no `answered_at`. O card de toque já funcionava (o `DialBegin @from-queue` com `!directExtension` extrai o ramal e dispara `onRinging`). `QueueCallerJoin`/`BridgeEnter` da URA seguem como estavam (fora do caminho de atendimento por fila). Risco phantom-call menor que no preditivo (cliente já navegou a URA). **PURA no dialer** — frontend (`phase:answered`→modal) e API (tabulação por `attempt_id`) já suportavam. Spec: [`docs/superpowers/specs/2026-06-12-ura-queue-agent-answer-notification-design.md`](docs/superpowers/specs/2026-06-12-ura-queue-agent-answer-notification-design.md). Memória [[project-dialer-incoming-call-notification]].

**`trunk_prefix` (e `did`) = CONFIG GLOBAL do sistema desde 2026-06-12** (antes era por-campanha em `type_config`). Sem o prefixo a operadora dá atendimento falso e o telefone não toca — ver `CALL_IVR.md`. Agora moram na tabela `settings` (`prefix='dialer'`, names `trunk_prefix`/`did`), gerenciados pelo admin em **Configurações → Discador** (não mais no modal da campanha). Fluxo no dialer: `SettingsRepository.getDialerConfig()` (model `Setting`, lê `settings` via Sequelize) é chamado **1×/tick** no `DialerPipeline.runTick` → expõe `{trunkPrefix,did}` em **`tick.deps.dialerConfig`**; o **gate de runtime** da URA checa `tick.deps.dialerConfig.trunkPrefix` (vazio → pula TODAS as URA, motivo "URA sem trunk_prefix global (configurar em Configurações)"); o `ura/originate.js` lê `trunkPrefix`/`did` de lá (não mais do `type_config`). No `ez-call-api`: o `validate()` NÃO valida mais trunk_prefix (saiu da campanha) — a obrigatoriedade migrou para a **ativação** (`DialerCampaignController::status()` → 422 se o setting global `dialer/trunk_prefix` estiver vazio, lendo `App\Model\EzCall\Setting`). O `did` global vazio cai no fallback `DIALER_DEFAULT_DID` (env), preservando o comportamento. Seed das 2 linhas (`trunk_prefix`/`did`) na baseline de migration da api `ez-call-api/App/Migration/migrations/0001-ezcall-baseline.sql` (idempotente `WHERE NOT EXISTS` por `prefix`+`name`; instalação NOVA). Desde 2026-06-19 o schema/seed do `ezcall` é gerenciado por migrations, NÃO mais pelo init-db (que só cria os bancos vazios) — ver `../docs/DATABASES.md §Migrations`. `/call/ivr` HTTP manual **inalterado** (ainda recebe `trunkPrefix`/`did` no body — ferramenta de teste avulsa, fora do pipeline). Limitação multi-DDD aceita (1 prefixo, agora global; evolução = contexto de dialplan `[dialer-ura-out]`, ver `CALL_IVR.md`). Spec/plano: `docs/superpowers/{specs,plans}/2026-06-12-dialer-trunk-did-global-setting*`.

**Answer mínimo da URA (3º setting global, 2026-06-17):** `settings(prefix='dialer', name='ura_min_answer_seconds', type='Number', default 2)` — `getDialerConfig()` expõe `uraMinAnswerSec` e o `DialerPipeline.runTick` o propaga a `callTracker.uraMinAnswerSec` por tick (sem restart, igual ao trunk_prefix). No `CallTracker._stateToPatch` case `HUNG_UP`, a guarda `_isUraFalseAnswer` (URA, **SEM** agente `!_uraAgentAnswered`, `talk_time_sec != null`, `talk_time_sec < limiar`) reclassifica um atendimento curto de URA — caso clássico de answer falso da operadora (`billsec≈1`, celular não atendido) — de `FINISHED`/lead `COMPLETED` para `NO_ANSWER` + `failure_reason='FALSE_ANSWER'` + lead `READY` (`answered_at` limpo ANTES de `_timingFields`; `talk_seconds` mantido como evidência). Resultado: o lead **não** vira contatado, segue discável e fica reciclável (`NO_ANSWER` ∈ whitelist). Limiar `0` desliga. Só URA sem agente (Automático/Preditivo intocados; no Preditivo o answer falso já vira `ABANDONED`, fora do `HUNG_UP`). Frontend **zero-código** (tela Configurações→Discador é data-driven por `type`). Ver [[project_dialer_ura_false_answer_minimum]]. Spec/plano: `docs/superpowers/{specs,plans}/2026-06-17-ura-false-answer-minimum*`.

**Contexto de saída `dialContext` = setting `pbx/extension_context` (4º valor global, 2026-06-20):** o `Local/<num>@<ctx>` do Originate (Preditivo via `callQueue` + Automático via `originate-extension`; ambos leem `campaign.config.dialContext`) deixou de usar o literal `"EZSOFT"` cravado e passou a vir da setting **`pbx/extension_context`** (prefix `pbx`, NÃO `dialer`) — a MESMA que o `ez-call-api` usa na provisão de ramais e na discagem. `getDialerConfig()` agora também lê essa row (query com `OR (prefix='pbx' AND name='extension_context')`) e expõe `extensionContext` (default `"EZSOFT"` se ausente/vazio); o `DialerPipeline.runTick`, após `fetchCampaigns`, **sobrescreve `campaign.dialContext` por tick** com `dialerConfig.extensionContext` (runtime-aware, igual ao trunk_prefix — muda no setting reflete no tick seguinte). Os `|| "EZSOFT"` que restam (CampaignRepository ctor, originate-extension, `CallOriginatorService.callQueue`/`callExtension`) são **fallback defensivo**, espelho do default de `Setting::value('pbx','extension_context','EZSOFT')` no PHP. Motivo: eliminar literais soltos e deixar o contexto editável num lugar só. `node --test` 156/156. Memória [[reference_agent_context_setting_alignment]].

**Reaper/reconciliador de presos (Plano B).** Backstop contra "preso" (evento AMI perdido / crash), tudo guardado para **nunca tocar chamada viva** (só reserva vencida; `ANSWERED` = em-voo): (1) **cap** no `DialQueueRepository.recoverExpiredReservations` — reserva vencida + `attempts_count >= max_attempts` → `FAILED` (mata loop de re-discagem); (2) **`LeadStatusReconciler`** (chamado no `runTick`, só ACTIVE) alinha `lead.status` preso à `dial_queue` por precedência (em-voo = `RESERVED/DIALING/ANSWERED`); (3) endpoint break-glass `POST /dialer/campaigns/{id}/unstick` no PHP (**botão removido do front** — decisão de produto; `unstickCampaign`/`unstickAction` ficam prontos p/ tela admin futura). Spec: [`docs/superpowers/specs/2026-06-03-dialer-stuck-reaper-design.md`](docs/superpowers/specs/2026-06-03-dialer-stuck-reaper-design.md).

**Deep reaper (hardening — fecha os 3 residuais).** O reaper acima roda DENTRO do tick (só campanhas ACTIVE), deixando 3 residuais: campanha não-ACTIVE (pausada), `ANSWERED` preso (término AMI perdido) e `DIALING` com `reservation_expires_at NULL`. O **`StuckReaper`** (`src/services/StuckReaper.js`) é um job periódico **FORA do tick** (setInterval, `DIALER_REAPER_INTERVAL_MS` default 5min, `0` desliga) que roda **all-campaigns**: `recoverExpiredReservations(null)` (caso 1) + `reapStaleInFlight(maxAge)` — backstop de duração: `ANSWERED`/`DIALING` parado > `DIALER_MAX_CALL_AGE_MS` (default **1h**, pelo `updated_at`) vira terminal (ANSWERED→COMPLETED+`REAPED_STUCK_ANSWERED`; DIALING→FAILED, pega a reserva-NULL de brinde) (casos 2 e 3) + `reconcileAll()` (lead.status em todas). Nunca toca chamada viva (só `> maxAge` / reserva vencida). Spec: [`docs/superpowers/specs/2026-06-03-dialer-deep-reaper-design.md`](docs/superpowers/specs/2026-06-03-dialer-deep-reaper-design.md).

## Reciclagem de leads (rediscagem de leads terminais sem-sucesso) — 2026-06-04

**≠ retry intra-execução.** O retry já existente (max_attempts + retry_interval + `PhonePromotion` + esgotamento→`INVALID`) acontece DENTRO de uma execução. A **reciclagem** re-ativa leads **já terminais** (`lead.status='INVALID'` por no-contato) para uma **nova rodada seletiva**, sob critério do usuário. Feature majoritariamente **PHP (ez-call-api) + frontend**; o lado dialer/Node só ganhou a migração + carimbo. Spec/plano: `docs/superpowers/{specs,plans}/2026-06-04-dialer-lead-recycling*`.

**Modelo:** REUSA o lead (não duplica, não cria lista nova — `lead.list_id` é single NOT NULL). "Rodada" = **operação de auditoria** em `dialer_campaign_recycles` (criteria JSON + leads_count + created_by + created_at), **não** um contador no lead. Histórico já é append-only por lead em `dialer_campaign_call_attempts` → bastou carimbar `recycle_id` no attempt (lido de `dialer_campaign_leads.current_recycle_id` dentro da tx do `CallAttemptRepository.createAttempt`) + `current_recycle_id` no lead. "Contatado" = `answered_at IS NOT NULL`. **Sem cap** (critério do usuário).

**Elegibilidade (`DialerRecycleController.eligibleQuery`, PHP):** `lead.status='INVALID'` (único terminal no-contato; exclui in-flight/BLOCKED/COMPLETED por construção) **&&** lista não-arquivada (`dialer_campaign_lists.archived_at IS NULL`) **&&** último attempt reciclável = `(disposition_id IS NULL AND status IN (NO_ANSWER,BUSY,CONGESTION))` **OU** `disposition.is_recyclable=1` — **nova 6ª flag** de disposition (junto de is_success/is_final/requires_callback/blocks_lead/blocks_phone; no `$flags` do `DialerCampaignDispositionController` + `$fillable`/`$casts` do model; o **Node não lê** essa flag — segue só consumindo as flags de bloqueio que já usava).

**Concorrência/idempotência:** `recycle()` roda em transação com `lockForUpdate()` na linha de `dialer_campaigns` como **1ª operação** → serializa 2 reciclagens simultâneas na mesma campanha. Re-ativa: lead→`READY`+`current_recycle_id`, phones válidos→`AVAILABLE`, `dial_queue`→`PENDING`/`attempts_count=0`/reserva limpa (o claim do dialer re-filtra phone inválido, então PENDING amplo é inerte). Só UPDATE + registro de auditoria; não duplica lead/phone. Daí em diante o **tick normal disca** (nenhuma mudança no pipeline — reciclagem só repõe estado).

**Contrato cross-service (verificado, sem drift):** chave `outcome` é **opaca** = `CONCAT('disp:',d.id)` p/ tabulação ou `a.status` p/ desfecho automático — o frontend só a usa p/ checkbox + reenvio, e o backend **regenera o mesmo CASE** no POST `whereIn` (elimina "frontend remonta filtro errado", mesmo princípio do `value` opaco dos `/list/`). Endpoints PHP (SEM barra final): `GET /dialer/campaigns/{id}/recycle/preview` → `{buckets:[{outcome,label,leads}], total_eligible}`; `POST /dialer/campaigns/{id}/recycle` `{outcomes:[]}` → 422, senão `{success,recycle_id,leads_count}`; `GET /dialer/campaigns/{id}/recycles` → `[{id,criteria,leads,created_at,phones,attempts,by_status{answered,no_answer,busy,failed},contacted,contact_rate(0..1)}]`. `created_by` via `$request->getAttribute('session')['data']['id']`. Model `DialerCampaignRecycle` **extends `EzcallModel`** (conexão `default`, não a global). **UI:** botão "Reciclar" no header da campanha (type-agnostic; URA usa só desfechos automáticos) + aba "Reciclagens" + switch `is_recyclable` na tabulação. SWR invalida via `refetchKey` do detalhe + overview + `invalidateAllForPrefix`.

**Gates:** dialer `node --test` 91/91 (+2 do carimbo); api php -l + smoke (preview/recycles 200, 404, POST 200/422); front tsc+eslint limpos. **E2E ao vivo pendente do usuário** (precisa disposition marcada Reciclável + leads INVALID no-contato em lista não-arquivada).

## Reset total do discador (manutenção/homologação) — 2026-06-04

Para **zerar TODOS os dados** do discador e recomeçar do zero (recriar campanhas/mailings/leads), existe o endpoint admin **`POST /dialer/reset`** no `ez-call-api` (NÃO neste serviço Node). Ele faz `TRUNCATE` de todas as tabelas `dialer_*` **exceto `dialer_migrations`** (FK checks off por causa das FKs circulares `dial_queue↔call_attempts`/`leads↔call_attempts`/`attendances↔call_attempts`), limpa o Redis de **dados** do dialer (`dialer:debug:snapshot`, `dialstate:ringing:*`) **preservando `bull:dialer:*`** (a infra do tick — apagá-la pararia a discagem até reiniciar este serviço), e esvazia `shared/files/dialer/`. **Recusa com 409 se houver campanha `status='ACTIVE'`.** Não limpa o estado em memória deste serviço (CallTracker/PendingDials) — que se auto-resolve por TTL; um restart do dialer dá slate garantido. Spec: [`docs/superpowers/specs/2026-06-04-dialer-reset-endpoint-design.md`](docs/superpowers/specs/2026-06-04-dialer-reset-endpoint-design.md). Detalhe em [[project-dialer-reset-endpoint]].

> **⚠️ Em homologação este serviço normalmente roda LOCAL no host (`npm run dev:local`/nodemon, fora do container) com `DIALER_DRY_RUN=false` → discagem REAL.** Ativar uma campanha (status=ACTIVE) que tenha leads discáveis dispara ligação de verdade em ~5s. Em testes que precisem de uma campanha ACTIVE **sem discar**, use uma campanha SEM `dialer_campaign_settings` (o `findActive` faz INNER JOIN settings → invisível ao tick). Cheque `meta.dryRun` em `dialer:debug:snapshot` antes. Ver [[feedback-dialer-live-dryrun-smoke-real-call]].

## Custo de banco por tick — avaliado, decisão: NÃO cachear (2026-06-02)

Premissa avaliada: cachear no Redis a config lida por tick (`findActive` + roster) pra "reduzir consultas no banco". **Medido antes de construir** e **descartado**:

- A leitura de config é **1 query bem-indexada por tick** (`SELECT dialer_campaigns` JOIN settings; EXPLAIN usa `idx_dialer_campaigns_operational(status,starts_at,ends_at)`, plano `ref` — índice NÃO falta). Custo trivial (em dev ~10ms = overhead de container frio; em prod quente é sub-2ms).
- A complexidade de invalidação + o **risco de stale nos campos de CONTROLE** (`status`/`schedule`/vigência — relidos por tick DE PROPÓSITO, p/ refletir mudança sem restart) **supera o ganho**.
- **Contraste arquitetural:** estado de AGENTE é event-driven (não toca o banco por tick — ver `AgentStateService` adiante); config é leitura direta por tick e **deve continuar assim**.
- Se um dia voltar a cogitar: medir em prod sob carga via MySQL `performance_schema`/slow log (sem código no app). Uma instrumentação temporária (`QueryStats`/`DB_PROFILING`) foi criada só p/ medir e **removida** (sem necessidade em prod). Único evolução de bom ROI: reusar caches que o `ez-call-cache-generate` já mantém (`app:Project:active:*`, `app:Pause:active:*`, etc.). Detalhe + medição em [[reference-dialer-db-cost-measured]].

## O que faz neste estágio

1. **MySQL** (Sequelize 6 + mysql2): `authenticate()` na partida. Sem modelos ainda — `src/models/index.js` é placeholder.
2. **Redis** (3 clients dedicados):
   - `data` → comandos gerais (XACK, XGROUP CREATE, etc.)
   - `streamRead` → `XREADGROUP` bloqueante em `stream:call:events` (consumer group `dialer-cg`, consumer `dialer-1`)
   - `subscriber` → `SUBSCRIBE ezcall:call:completed`
3. **AMI** (`asterisk-manager`): conecta e mantém via `keepConnected`. Listener **filtra eventos por `actionid`** começando com `dialer-` (mais `OriginateResponse` por garantia). Método `originate(params)` implementado mas **não chamado** neste estágio.
4. Loga eventos relevantes (Newchannel/DialBegin/Hangup/QueueCaller*/Agent*) em DEBUG; loga `call:completed` em INFO.

## O que NÃO faz ainda

- Não origina chamadas REAIS (DRY_RUN=true por default — apenas loga).
- Não persiste campanhas/leads/tentativas (mocks em memória; tabelas virão depois).
- Não usa `shared/call-analyzer` do v3.
- Não correlaciona OriginateResponse → linkedid → atendimento (estágio futuro).
- Não tem TMA real (retorna 30s fixo no MVP — interface pronta para alimentar depois).

## Pipeline de discagem (núcleo lógico)

A cada tick (default 5s), o serviço executa a sequência:

```text
TICK
├── step 01: fetchActiveCampaigns           → MockCampaignRepository.findActive()
└── para cada campanha:
    ├── step 02: fetchQueueState            → AMI: Action QueueStatus
    ├── step 03: calcAvailability           → counts.availableMembers
    ├── step 04: calcToDial                 → ceil((available - load) * aggressiveness)
    ├── step 05: pickNumbers(toDial)        → MockNumberPicker
    ├── step 06: markAsDialing               → MockNumberStatusRepository
    ├── step 07: originate (ou DRY-RUN)     → callOriginator.callQueue(fireAndForget) ou só log
    └── step 08: trackPending                → PendingDialsTracker += N
```

### Fórmula central (PacingService)

```text
effectiveLoad = waiting + pendingDials
deficit       = available - effectiveLoad
toDial        = max(0, ceil(deficit * aggressiveness))
```

**Por que subtrair `pendingDials`:** chamadas que o dialer JÁ originou no tick anterior, mas ainda não chegaram à fila, ocupam "slots futuros" de agentes. Sem contabilizar isso, o próximo tick disparariam-se ligações em excesso e clientes ficariam abandonados.

### Definições de contadores (extraídos do `QueueStatus`)

| Contador | Como derivar (em `QueueMember.status`) |
|---|---|
| `loggedMembers` | status ∉ {4 Invalid, 5 Unavailable} |
| `pausedMembers` | `paused === true` |
| `busyMembers` | status ∈ {2 In Use, 7 Ring+In Use} |
| `availableMembers` | status === 1 (Not in use) **E** `paused === false` |
| `waiting` | `entries.length` (1 QueueEntry por caller aguardando) |

### Agendamento (Bull)

- Fila Bull: `dialer:tick` (job recorrente `dialer-tick-recurring`).
- Prefix: `bull:dialer` (container) / `bull:dialer-local` (modo dev local).
- Concurrency: `1` — um tick por vez.
- Retry: nenhum. Se um tick falha, o próximo no schedule (5s depois) cuida do estado atual.
- Limpeza preventiva no start: remove `repeatableJobs` antigos para não acumular schedules duplicados.

### Mocks (substituem tabelas no MVP)

| Mock | Substituirá |
|---|---|
| `MockCampaignRepository` | tabela `dialer_campaigns` (estágio com Sequelize) |
| `MockNumberPicker` | join `dialer_leads × dialer_mailings × dialer_strategies` |
| `MockNumberStatusRepository` | tabela `dialer_attempts` (histórico de tentativas) |

Editar `MockCampaignRepository.campaigns` permite simular cenários (1, 2 ou N campanhas, ativas/inativas, aggressiveness diferentes) sem mexer no resto.

### DRY_RUN

`DIALER_DRY_RUN=true` (default) faz o step 07 **logar o Originate sem chamar AMI**. Útil para:
- depurar a fórmula contra Asterisk real sem ligar pra ninguém.
- ver o tracker de pendentes funcionar (entradas sintéticas com TTL).

Para virar real: `DIALER_DRY_RUN=false`. Aí o step 07 chama `callOriginator.callQueue({...actionId, fireAndForget: true})` — delega ao `CallOriginatorService` (mesmo método das rotas HTTP `/call/queue`), garantindo `context=from-internal` + CallerID limpo + `Variable: CDR(userfield)=DISC` (regra do CDR atualizada 2026-06-17, ver "Convenção CDR" mais abaixo). Não bloqueia o tick aguardando OriginateResponse; a correlação acontece depois via `actionId` registrado no `CallTracker`.

## Observador de estado (estágio 3)

Além de discar, o dialer mantém **3 componentes em memória** que ficam reativos a eventos externos. Isso permite que o `AgentAvailabilityService` consulte estado em **tempo real** (latência ms) em vez de depender exclusivamente do `QueueStatus` a cada tick (5s).

### Disponibilidade do ramal — 4 portões de `isAvailable` (PONTO ÚNICO) ⭐

> 📖 **Doc canônica e profunda:** [`docs/AVAILABILITY.md`](docs/AVAILABILITY.md) — as 2 camadas (campanha → ramal), os 4 portões, fontes de dados/contratos cruzados, comandos de debug e pontos de extensão. **Leia antes de mexer em disponibilidade.** As subseções abaixo detalham cada serviço; a doc reúne tudo.

"Este ramal pode ser discado AGORA?" passa por **`AgentStateService.isAvailable(ext, wrapupMs)`** (ponto único — os 3 tipos chamam `countAvailable`→`isAvailable`; adicionar um portão aqui cobre todos):

1. **Presença** — `getState()==='IDLE'` (logado e sem pausa; via canal `agent-event`).
2. **Wrap-up** — `isInWrapup()` (janela pós-chamada atendida; `wrapup_time_seconds`).
3. **Device** — `deviceStateService.isFree()` (`NOT_INUSE`; via `app:Device:State:*`) — **fail-OPEN**.
4. **DND** — `!dndStateService.isBlocking()` (AstDB `family=DND` via AMI, polling) — **fail-CLOSED**.

**Pré-gate só do Preditivo (2026-06-05):** antes dos 4 portões, o stream do Preditivo conta só ramais **roteáveis pela fila** — `QueueRosterService.getRoutableExtensions` (`status===1 && !paused` do `QueueStatus`) — evitando over-dial p/ membro pausado na fila com device `NOT_INUSE`. Estado vai num Map **paralelo** `memberStates` (não muda o `rosters` Set). Só Preditivo (Automático/URA não têm fila).

Assimetria proposital (device fail-open vs DND fail-closed) e a camada ACIMA — gates de **campanha** no `DialerPipeline.runTick` (`status='ACTIVE'` — gate único de lifecycle; vigência/horário, `trunk_prefix` URA; campanha barrada → nem chega aos 4 portões) — explicadas em [`docs/AVAILABILITY.md`](docs/AVAILABILITY.md).

**Gate de mailing ARQUIVADO (claim/refill, 2026-06-08):** independente dos portões de ramal, o discador **pula leads de lista (mailing) arquivada** (`dialer_campaign_lists.archived_at`) em **3 pontos** — `DialQueueRepository.claim` (não reivindica), `QueueRefillService` SELECT (não enfileira) e **COUNT** (não conta — senão leftovers PENDING de lista recém-arquivada entopem o buffer `low/high` e travam o refill dos leads ativos) — via `EXISTS(SELECT 1 FROM dialer_campaign_lists cl WHERE cl.id=l.list_id AND cl.archived_at IS NULL)`. **Subquery, NÃO JOIN** (pro `FOR UPDATE SKIP LOCKED` não travar a linha da lista). Semântica = igual aos gates de janela: arquivar **não disca novas**, em-curso (RESERVED/DIALING/ANSWERED) termina, **reversível** (restaurar → volta a discar; filtro por estado, sem mutar dado — o `archive()` do PHP só seta `archived_at`).

### AgentStateService — estado de cada ramal

Reidrata do Redis na partida via SCAN cuidadoso (não usa KEYS) lendo:
- `app:Event:Agent:login:<ext>` (existe → ramal logado)
- `app:Event:Agent:pause:<ext>` (existe → ramal em pausa, incluindo tabulação)
- `app:Event:Agent:login-locked:<ext>` / `pause-locked:<ext>` (LOCKED)

Em seguida, reage ao canal pub/sub **`agent-event`** publicado pelo `ez-call-api` toda vez que o operador faz login/logout/pause/unpause via painel. Subjects entendidos: `agent-login`, `agent-logout`, `agent-pause`, `agent-unpause`, `agent-pause-locked`, `agent-pause-unlocked`, `agent-login-locked`, `agent-login-unlocked`.

Estados derivados:
- `OFFLINE` — sem login
- `IDLE` — logado, sem pausa → **estado de presença elegível** (ainda sujeito a wrap-up/device/DND — ver "os 4 portões de `isAvailable`")
- `PAUSED` — qualquer pausa (almoço, banheiro, **tabulação**)
- `PAUSED_LOCKED` — pausa estourou tolerância
- `LOGIN_LOCKED` — login estourou tolerância

Buffer interno: mensagens de `agent-event` recebidas **durante** a hidratação ficam em fila e são drenadas quando `isReady === true`. Evita race condition na partida.

### DeviceStateService — ocupação do ramal (2026-06-01)

Complementa a **presença** (login/pausa, acima) com a **ocupação** (ramal em chamada). Espelha o par `AgentStateService`/`AgentEventListener`:

- **Fonte:** chave Redis `app:Device:State:<ext>` (escrita pelo `ez-call-api` a cada `DeviceStateChange` do AMI, **incondicional**, valor JSON-encodado, TTL=-1) + canal pub/sub **`device-state-change`** (payload cru `{extension, state}`, publicado só p/ agente logado — exatamente a população que importa). Hidrata via `SCAN app:Device:State:*`; mantém via `DeviceStateListener`.
- **Estados:** `NOT_INUSE` (livre) · `INUSE`/`BUSY`/`RINGING`/`UNAVAILABLE` (ocupado/indisponível).
- **Efeito:** `AgentStateService.isAvailable(ext)` passou a exigir, além de `IDLE` + fora do wrap-up, **device `NOT_INUSE`** (injeção opcional `deviceStateService`). Vale para os **3 tipos** (Preditivo/Automático/URA) porque todos passam por esse ponto único (`countAvailable` chama `isAvailable`).
- **Fail-open:** ramal SEM chave conhecida → tratado como livre (confia só na presença) — não trava discagem se a infra de device-state estiver incompleta para algum ramal.
- **Observabilidade:** o `SnapshotPublisher` anexa `deviceState` a cada agente do snapshot (monitor/dashboard mostram *por que* um agente foi excluído, ex.: "IDLE mas device UNAVAILABLE").

### DndStateService — DND do ramal (2026-06-04)

Terceira dimensão da disponibilidade (presença + ocupação + **DND**). Resolve o bug "Automática discou agente em DND": `isAvailable` só via presença/device/wrap-up nunca via DND — e o DND **não** muda o device-state (ramal em DND fica `NOT_INUSE`), e o `Originate SIP/<ramal>` direto **fura** o DND do dialplan. Spec: [`docs/superpowers/specs/2026-06-04-dialer-dnd-availability-design.md`](docs/superpowers/specs/2026-06-04-dialer-dnd-availability-design.md).

- **Fonte = AstDB via AMI (ground truth), POR POLLING.** Diferente de `AgentStateService`/`DeviceStateService` (event-driven), DND **não tem stream de eventos** (vive no AstDB `family=DND`, ligado por painel, **código `*78` do telefone**, device…). `DndStateService` faz `refresh()` periódico (`AmiClient.getDnd(ext)` = `DBGet family=DND`; valor vem no evento `dbgetresponse` correlacionado por `actionid`, "not found"=sem DND) fora do tick (`DIALER_DND_REFRESH_MS`, default 5s, imediato no start). Optou-se por ler o AstDB (não espelhar via Redis como o device-state) justamente p/ pegar o DND ligado FORA do ez-call-api (ex.: `*78`).
- **Bloqueia QUALQUER DND** (não distingue motivo). Seguro porque o ez-call-api limpa o DND ao liberar o agente (`agentCallAvailable→delDnd`, espelho de `agentCallUnavailable→putDnd`) — inclusive o DND de tabulação que o próprio dialer põe ao atender (e NÃO remove). Bônus: fecha o re-discar durante a tabulação.
- **Efeito:** `AgentStateService.isAvailable(ext)` ganhou +1 linha (`dndStateService.isBlocking(ext)`), ponto único → cobre os **3 tipos**. Injeção opcional `dndStateService`.
- **Fail-CLOSED (≠ device, que é fail-open):** `isBlocking` só LIBERA com leitura fresca dizendo "sem DND"; sem leitura / leitura velha (> `DIALER_DND_FRESH_TTL_MS`, default 15s) / em DND → bloqueia. Justificativa: DND protege o agente (desconhecido⇒não perturbar) e, se o AMI cai, o Originate também não sairia. **Last-known:** falha transitória de um `getDnd` mantém o último valor (não rebaixa ramal livre por hiccup), envelhecendo só até o TTL.
- **Kill-switch:** `DIALER_DND_REFRESH_MS=0` → o `DialerService` **não injeta** o serviço (`config.dialer.dndRefreshMs > 0 ? this.dndStateService : null`) → `isAvailable` volta ao comportamento legado (não checa DND). Não basta o serviço no-opar — sem a injeção condicional ele paralisaria tudo (fail-closed sem leituras).
- **Refresh:** união `QueueRosterService.getExtensionToQueuesMap().keys()` (preditivo) ∪ agentes ACTIVE das campanhas `findActive()` (automático). Relógio injetável (testes).
- **Observabilidade (espelha `deviceState`):** `DndStateService.getDndState(ext)` retorna `true`/`false`/`null` (≠ `isBlocking`, que é fail-closed p/ DECISÃO — aqui `null`=desconhecido p/ EXIBIÇÃO). O `SnapshotPublisher` anexa `dnd` a cada agente do snapshot (injeção gated pelo kill-switch) e o monitor (`bin/monitor`, `dndTag`) mostra **`DND`** em vermelho ao lado do estado — resolve o "IDLE mas não disca": o campo `state` do snapshot é só PRESENÇA (login/pausa), DND é ortogonal e antes ficava invisível no monitor. 104/104. **E2E ao vivo pendente do usuário** (ver spec). Relacionado: [[feedback-dialer-live-dryrun-smoke-real-call]].

### QueueRosterService — mapa fila → ramais

Mantém `Map<queueName, Set<extension>>`. Alimentado de duas formas:
1. **Continuamente** pelo step 02 do tick (a cada 5s, `updateFromSnapshot` aproveita o `QueueStatus` que já foi feito).
2. **Backup** a cada 60s (`DIALER_ROSTER_CALIBRATION_MS`) via `calibrateAll()` — útil para filas que não passam pelo pipeline (campanha inativa).

Diff entre snapshots é logado: `[roster:100] diff: +1003 -1001 (total=3)`.

### CallTracker — histórico de attempts do dialer

Rastreia **apenas chamadas que o próprio dialer originou** (correlação via `ActionID dialer-*` → `OriginateResponse` → `linkedid`). Chamadas inbound ou de terceiros são **ignoradas**.

Máquina de estado de cada attempt:

```text
ORIGINATED ──► RINGING ──► ANSWERED ──► HUNG_UP ──► WRAP_UP ──► CLOSED
     │           │             │
     └─ NO_ANSWER (DialEnd != ANSWER)
     └─ BUSY     (dialstatus=BUSY)
     └─ FAILED   (originate error)
```

Eventos AMI que disparam transições (via Stream):
- `DialBegin destchannel=Local/.../@from-queue` → `RINGING` (+ captura `agentExtension`)
- `BridgeEnter` ou `AgentConnect` no canal do agente → `ANSWERED` (+ marca `answered_at`)
- `Hangup` no canal raiz (`uniqueid === linkedid`) → `HUNG_UP` (+ calcula `talk_time_sec`)

Eventos do `agent-event` que disparam transições (via AgentStateService notificando CallTracker):
- `agent-pause` do mesmo ramal que estava em HUNG_UP → `WRAP_UP`
- `agent-unpause` do mesmo ramal em WRAP_UP → `CLOSED` (calcula `wrap_up_sec`)

Attempts em `CLOSED` ficam em memória por `DIALER_CALL_TRACKER_RETENTION_MS` (default 5min) e são purgados automaticamente.

### Por que tabulação ≠ wrap-up explícito

Na investigação do projeto v2 descobrimos: **não existe wrap-up automático no Asterisk**. "Tabulação" no fluxo atual é apenas **uma pausa qualquer** (cadastrada na tabela `pauses`) que o operador inicia/encerra manualmente pelo painel. Conclusões:

- O dialer **não precisa criar conceito novo** de tabulação.
- Basta escutar `agent-pause` / `agent-unpause` — o CallTracker já sabe o que fazer.
- Limite de tempo é controlado pela própria pausa (`pauses.limit + pauses.tolerance` em `ez-call-agent-events`) — se o operador "esquecer" de fechar, o LOCKED já acontece naturalmente.
- Se quisermos métricas separadas só de "Tabulação" entre as pausas, o payload do `agent-event` já carrega `pause_id` — podemos filtrar depois.

### AgentAvailabilityService — estratégia híbrida

Em ordem de preferência:

1. **Stream-based** (preferido): cruza `QueueRosterService.getExtensions(queue)` com `AgentStateService.countAvailable(extensions)`. Latência ms.
2. **Snapshot-based** (fallback): usa `snapshot.counts.availableMembers` direto do `QueueStatus` quando o roster ainda não conhece a fila (primeiros 1-2 ticks após boot).

Resultado do step 03 traz `source: "stream" | "snapshot"` no log para diagnóstico.

#### Fluxograma "de onde vem 'agentes disponíveis'?"

Pergunta recorrente — o dialer NUNCA consulta o banco de agentes em runtime. Ele se mantém atualizado por dois caminhos paralelos, alimentados pelo `ez-call-api` PHP:

```text
                  ┌───────────────────────────────────────────┐
                  │  ez-call-api (PHP) — Painel do Operador   │
                  │  agente loga/pausa/lockou/destrava        │
                  └────────────────────┬──────────────────────┘
                                       │
            ┌──────────────────────────┴─────────────────────────┐
            │ (escreve)                                          │ (publica)
            ▼                                                    ▼
    Redis: app:Event:Agent:login:<ext>            Redis Pub/Sub: canal `agent-event`
           app:Event:Agent:pause:<ext>            subjects: agent-login, agent-logout,
           app:Event:Agent:login-locked:<ext>              agent-pause, agent-unpause,
           app:Event:Agent:pause-locked:<ext>              agent-{login,pause}-locked,
                                                           agent-{login,pause}-unlocked
                                                                 │
    (chaves persistentes — usadas na PARTIDA do dialer)          │
            │                                                    │
            │ scanKeys()                                          │ subscribe
            ▼                                                    ▼
    ┌────────────────────────────────────────────────────────────────────┐
    │ src/services/AgentStateService.js                                   │
    │   Map<extension, { state, since, raw }>                              │
    │   state ∈ {OFFLINE, IDLE, PAUSED, PAUSED_LOCKED, LOGIN_LOCKED}      │
    │   isAvailable(ext) = IDLE && !wrap-up && device livre && !DND        │
    │     (presença é só o 1º dos 4 portões — ver seção "os 4 portões")    │
    └─────────────────────────────┬──────────────────────────────────────┘
                                  │
   ┌──────────────────────────────┘
   │
   ▼
src/services/AgentAvailabilityService.computeAvailable(snapshot)
   │
   ├─ TENTATIVA 1 (preferida — "stream-based"):
   │     extensions = QueueRosterService.getExtensions(queueName)
   │                  (Set<ext> — alimentado pelo step 02 a cada 5s + calibração 60s)
   │     available  = AgentStateService.countAvailable(extensions)
   │                  (conta quantos passam nos 4 portões do isAvailable)
   │
   └─ TENTATIVA 2 (fallback — "snapshot-based"):
         disparada quando agentStateService não está ready OU roster vazio.
         available = queueSnapshot.counts.availableMembers
         (regra do AMI: QueueMember.status === 1 (NotInUse) AND paused === false)
                       └─ vem do step 02: AMI Action QueueStatus
```

**O que conta como "disponível" — eixo PRESENÇA apenas** (é o portão 1 de 4; ver "os 4 portões de `isAvailable`"):

| state em memória | Presença OK? | Significado |
|---|---|---|
| `OFFLINE` | ❌ | Sem login (`app:Event:Agent:login:<ext>` ausente) |
| `IDLE` | ✅¹ | Logado e SEM pausa de qualquer tipo (¹ **necessário, não suficiente**: ainda precisa passar wrap-up + device livre + não-DND) |
| `PAUSED` | ❌ | Em pausa (qualquer — almoço, banheiro, tabulação…) |
| `PAUSED_LOCKED` | ❌ | Pausa estourou tolerância (LOCKED pelo PHP) |
| `LOGIN_LOCKED` | ❌ | Login estourou tolerância |

A primária acerta mais que a snapshot porque sabe distinguir `PAUSED_LOCKED` de uma pausa normal e respeita o `*_LOCKED` (que o AMI nunca distingue — vê só `paused=true`).

**Como inspecionar ao vivo:**

```bash
# 1) Estado em memória do dialer (o que ele "sabe" sobre cada ramal):
docker exec ez-call-redis sh -lc 'redis-cli -a "$REDIS_PASS" GET dialer:debug:snapshot' \
  | node -e "let s='';process.stdin.on('data',c=>s+=c);process.stdin.on('end',()=>{const j=JSON.parse(s); j.agents.forEach(a=>console.log(a.extension,a.state,a.queues.join(',')))})"

# 2) Source que o último tick escolheu (stream ou snapshot):
docker logs --since 30s ez-call-dialer | grep 'step 03'

# 3) Chaves persistentes do PHP que reidratam o dialer na partida:
docker exec ez-call-redis sh -lc 'redis-cli -a "$REDIS_PASS" --scan --pattern "app:Event:Agent:*"'
```

**Quando aparece divergência entre o painel admin e o dialer:**

Ambos consomem o mesmo `agent-event` + as mesmas chaves Redis — divergência indica problema:

- Pub/sub perdido durante o downtime do dialer (mitigado: hidratação na partida via `scanKeys`).
- Cache Redis stale (o painel admin tem mais camadas de cache — nginx, SWR, `User:active`). Dialer não tem essas camadas, então geralmente **o dialer reflete a verdade primeiro**.

### Envs novas

| Variável | Default | Para que |
|---|---|---|
| `REDIS_CHANNEL_AGENT_EVENT` | `agent-event` | Canal pub/sub publicado pelo `ez-call-api` |
| `DIALER_ROSTER_CALIBRATION_MS` | `60000` | Backup periódico do roster (fila → ramais) |
| `DIALER_CALL_TRACKER_RETENTION_MS` | `300000` | TTL de attempts CLOSED em memória |

### Cuidados específicos

1. **`agent-event` é Pub/Sub (efêmero)** — não persiste histórico. Se o dialer reiniciar, perde os eventos durante o downtime. Mitigação: hidratação inicial via SCAN das chaves `app:Event:Agent:*` que **são persistentes**.
2. **SCAN, nunca KEYS** — `KEYS pattern` bloqueia Redis em servidores grandes. `RedisClient.scanKeys()` usa `scanIterator` que itera em lotes (`COUNT 100`).
3. **Roster fresca a cada 5s, mas filas inativas demoram até 60s** — uma campanha que ativa repentinamente uma fila nova vai esperar 60s pra ter roster. Para o caso de uso atual (campanhas mock fixas) isso é OK.
4. **CallTracker em memória, não persiste** — restart do dialer perde attempts em andamento. Aceitável no MVP: assim que tivermos `dialer_attempts` (tabela), persistimos.

## Monitor de terminal (estágio 4)

Para visualizar o estado do dialer **sem flood de log debug**, o dialer publica no fim de cada tick um **snapshot completo** em uma chave Redis. O monitor é um processo separado que lê essa chave e renderiza 4 painéis interativos com `blessed`.

### Como funciona

```text
DialerPipeline.runTick()
        │
        ▼
SnapshotPublisher.publish(tick)
        │  SET dialer:debug:snapshot <json> EX 30
        ▼
Redis (mesmo do dialer)
        │
        │  GET dialer:debug:snapshot   (a cada 5s)
        ▼
bin/monitor.js  →  blessed screen com 4 painéis:
  • Campanhas (fila, aggr, wait, pending, avail, source, toDial, dialed)
  • Agentes   (ramal, estado colorido, há quanto tempo, fila(s))
  • Chamadas  (active + últimas 10 CLOSED com talk/wrap/idade)
  • Pacing    (fórmula textual por campanha do último tick)
```

**Por que Redis (e não arquivo/socket):** o snapshot precisa **atravessar máquinas** em produção (monitor pode rodar local apontando para Redis remoto). Arquivo em `/tmp` ou Unix socket ficam presos ao container. Redis também serve de detector de offline: se a chave expira (TTL 30s), o monitor mostra "aguardando snapshot…" em vermelho.

### Como rodar

```bash
# Terminal 1: dialer
cd v2/ez-call-dialer
npm run dev:local

# Terminal 2: monitor (mesma chave Redis)
cd v2/ez-call-dialer
npm run monitor:local
```

### Conectando o monitor ao dialer EM CONTAINER (uso comum hoje)

Quando o dialer roda em container (`./docker-compose-dev.sh up -d ez-call-dialer`), ele publica em `dialer:debug:snapshot` (SEM sufixo `:local`). Para o monitor no host enxergar essa chave, use `npm run monitor:container`:

```bash
cd v2/ez-call-dialer
npm run monitor:container   # lê .env.monitor (Redis em 127.0.0.1:6379, chave sem sufixo)
```

O `.env.monitor` é criado uma vez por máquina (apontando para o Redis exposto pelo compose) e fica fora do git/imagem (idem `.env.local`). Mata o gap do antigo padrão (rodava `monitor:local` mas a chave estava errada → terminal "aguardando snapshot…" para sempre).

### Tabela: dialer rodando ONDE × monitor rodando ONDE

| Dialer | Monitor | Comando do monitor | Chave Redis |
|---|---|---|---|
| Host (`dev:local`) | Host | `npm run monitor:local` | `dialer:debug:snapshot:local` |
| Container | Host | `npm run monitor:container` | `dialer:debug:snapshot` |
| Container (PROD remoto) | Outra máquina | `npm run monitor` + envs apontando p/ Redis remoto | `dialer:debug:snapshot` |

O monitor agora lê apenas as 2 envs que precisa de fato (`REDIS_*`, `DIALER_SNAPSHOT_KEY`) — não exige mais ASTERISK_*/EZCALL_DB_*, que eram demandadas pelo `src/config.js` mas o monitor nunca usa.

### Atalhos de teclado

| Tecla | Ação |
|---|---|
| `Tab` / `Shift-Tab` / `← →` | Navega entre painéis |
| `↑ ↓` | Rola linhas no painel atual |
| `Enter` | Zoom: painel focado ocupa quase a tela toda |
| `Esc` | Sai do zoom |
| `r` | Força refresh imediato (não espera o ciclo de 5s) |
| `p` | Pausa / retoma o refresh automático |
| `q` / `Ctrl+C` | Encerra o monitor |

### Schema do snapshot (`dialer:debug:snapshot`)

```json
{
  "meta": {
    "tickNumber": 42,
    "publishedAt": "ISO 8601",
    "tickStartedAt": "ISO 8601",
    "tickDurationMs": 187,
    "dryRun": true,
    "serviceName": "ez-call-dialer"
  },
  "campaigns": [
    {
      "id": "CAMPANHA-OBS-100",
      "name": "...",
      "queueName": "100",
      "aggressiveness": 1.0,
      "waiting": 0,
      "pendingDials": 0,
      "available": 2,
      "availableSource": "stream",
      "toDial": 2,
      "dialed": 2,
      "formula": "available=2 - effectiveLoad=(...)=0 → toDial=2",
      "durationMs": 187,
      "error": null
    }
  ],
  "agents": [
    { "extension": "200", "state": "IDLE", "since": "...", "queues": ["100"] }
  ],
  "calls": {
    "active": [
      { "attemptId": "att-12", "linkedid": "...", "agent": "200",
        "state": "ANSWERED", "talkSec": 18, "wrapSec": null,
        "ageSec": 18, "campaignId": "CAMPANHA-OBS-100" }
    ],
    "recentClosed": [
      { "attemptId": "att-10", "linkedid": "...", "agent": "201",
        "state": "CLOSED", "talkSec": 45, "wrapSec": 12,
        "ageSec": 120, "campaignId": "CAMPANHA-OBS-100" }
    ]
  }
}
```

### Inspecionar o snapshot manualmente

Em vez de abrir o monitor, dá pra ler o JSON cru:

```bash
docker exec -it ez-call-redis redis-cli -a "$REDIS_PASS" \
  GET dialer:debug:snapshot | jq

# ou (modo local)
redis-cli -h 127.0.0.1 -p 6379 -a "$REDIS_PASS" \
  GET dialer:debug:snapshot:local | jq
```

Útil para integração: outro dashboard (web futuro) pode consumir o mesmo JSON com `GET` periódico.

### Estrutura dos arquivos do monitor

```text
bin/
├── monitor.js                # entry point: Redis + loop + sinais + teclado global
└── monitor/
    ├── screen.js             # layout (4 painéis + header + footer) + Tab/Enter/Esc
    ├── panels.js             # factories de cada painel: header/campaigns/agents/calls/pacing
    └── format.js             # helpers puros (humanDuration, stateTag colorido, etc.)
```

### Coexistência local + container

- **`.env.local`** usa `DIALER_SNAPSHOT_KEY=dialer:debug:snapshot:local` — não pisa no snapshot do dialer em container.
- **`docker-compose*.yaml`** usa `DIALER_SNAPSHOT_KEY=dialer:debug:snapshot` — chave "padrão".
- Pode rodar **os dois simultâneos** sem mistura. Cada monitor escolhe automaticamente a chave do seu lado pelo `.env`.

> **⚠️ GOTCHA — painel do frontend (`/overview` e dashboard) mostra "0 agentes / Dialer desconectado" em homologação SÓ-local (2026-06-05).** O `ez-call-api` (`DialerCampaignController::overview` e `DialerDashboardController::overview`) lê o snapshot da chave **CANÔNICA `dialer:debug:snapshot`** (não a `:local`). Então:
> - Se você roda **só o local** (`dev:local`, sem container do dialer), nada escreve a canônica → o overview vê `snapshotAvailable:false` → `agentsAvailable:0` (mesmo com o dialer local vivo e o agente disponível — o `:local` mostra `available` correto, mas o painel não lê o `:local`).
> - Se rodam **os dois** (container + local), o painel reflete o **container** (que pode estar em `dryRun` e/ou com o mirror stale), não a instância local que você está testando → confusão.
> - **Fix p/ homologação só-local:** em `.env.local` apontar `DIALER_SNAPSHOT_KEY=dialer:debug:snapshot` (canônica) e **reiniciar** o dialer local (nodemon NÃO recarrega em mudança de `.env*`, só `.js` → Ctrl-C + `npm run dev:local`). Depois, no terminal use `npm run monitor:container` (lê a canônica), **não** `monitor:local`. Caveat: se reativar o container do dialer depois, os dois colidem na canônica — pare um.
> - **Device-state stale ao perder evento:** o `DeviceStateService` é hidrata-no-boot + reage a `device-state-change` e **NÃO relê** `app:Device:State:*` em runtime → se um evento for perdido, o mirror em memória fica **permanentemente divergente** (ex.: mostrava `UNAVAILABLE` enquanto a chave persistida estava `NOT_INUSE` → excluía agente livre). **Restart re-hidrata** (confirmado). Lacuna de robustez (vale em PROD): candidato a reconciliação periódica (re-`SCAN`, como o DND/roster). Ver [[reference-dialer-device-state-availability]] e [[project-dev-local-pattern]].

### Envs novas

| Variável | Default | Para que |
|---|---|---|
| `DIALER_SNAPSHOT_KEY` | `dialer:debug:snapshot` | Chave Redis onde o publisher escreve |
| `DIALER_SNAPSHOT_TTL_SEC` | `30` | TTL da chave (se dialer parar, expira e monitor mostra OFFLINE) |
| `DIALER_SNAPSHOT_CLOSED_LIMIT` | `10` | Quantos attempts CLOSED expor no snapshot |

### Cuidados específicos

1. **Falha do publish NÃO derruba o tick** — se Redis estiver inacessível, o publisher loga warn e continua. A pipeline não pode ficar travada por telemetria.
2. **TTL > tickIntervalMs com folga (default 30s vs 5s)** — evita race onde o monitor lê entre expiração e próximo SET.
3. **Snapshot é JSON em string SET (não Redis hash)** — atômico em um único comando, mais simples que `HMSET`/`HGETALL`, e os campos aninhados (`agents[]`, `calls.active[]`) não cabem bem em hash plano.
4. **Monitor mostra "OFFLINE" se a chave não existir** — não trava nem mostra dado obsoleto silenciosamente.

## HTTP API (estágio 5)

Servidor Express interno expõe 5 endpoints — 4 espelhando `makeCall`/`makeCallByQueue`/`hangupCall` do `ez-call-api` PHP + 1 exclusivo do Node (`/call/ivr`, sem equivalente PHP).

### Endpoints

| Método | Path | Espelha (PHP) | Body |
|---|---|---|---|
| `GET` | `/health` | — | — |
| `POST` | `/call/extension` | `AgentPanelController::makeCall` | `{ extension, number, context, callerName?, timeoutMs? }` |
| `POST` | `/call/queue` | `AgentPanelController::makeCallByQueue` | `{ number, queueName, dialContext?, callerIdMarker?, timeoutMs?, tracking? }` |
| `POST` | `/call/ivr` | — (Node-only) | `{ number, trunk?, trunkPrefix?, ivrContext?, ivrExten?, callerId?, did?, timeoutMs? }` |
| `POST` | `/call/hangup` | `AgentPanelController::hangupCall` | `{ extension }` |

### Resposta padrão

Sucesso:
```json
{
  "success": true,
  "message": "Chamada originada",
  "result": {
    "actionId": "dialer-l3x...",
    "response": "Success",
    "reason": "...",
    "uniqueid": "1700000000.42",
    "attemptId": "att-7"
  }
}
```

Erro:
```json
{
  "success": false,
  "error": "extension é obrigatório",
  "code": "BAD_REQUEST"
}
```

Códigos de erro:
- `BAD_REQUEST` (422) — campo obrigatório ausente/inválido
- `UNAUTHORIZED` (401) — `X-Api-Key` ausente/incorreto (quando habilitado)
- `AMI_DISCONNECTED` (503) — `AmiClient` sem conexão
- `TIMEOUT` (504) — `OriginateResponse` não chegou a tempo
- `NOT_FOUND` (404) — rota inexistente
- `INTERNAL` (500) — qualquer outro

### Como o request chega ao Asterisk

**`/call/extension`** (operador discando do próprio ramal):

```
Action: Originate
Channel: SIP/<extension>
Context: <context>
Exten: <number>
CallerId: <callerName> <<extension>>
Timeout: <timeoutMs|30000>
```

O Asterisk toca o ramal do operador. Quando ele atende, disca `<number>` no `<context>`.

**`/call/queue`** (discador → fila):

```
Action: Originate
Channel: Local/<number>@<dialContext|EZSOFT>
Context: from-internal
Exten: <queueName>
CallerId: <number>                (LIMPO — só o número)
Variable: CDR(userfield)=DISC      (marca a chamada do discador na perna-raiz do CDR)
Timeout: <timeoutMs|0>
```

O Asterisk disca o número externo via canal Local. Quando atende, joga na fila — qualquer agente livre atende.

**Sobre o CallerID (ATUALIZADO 2026-06-17):** o CallerID agora é **LIMPO** (só o número) → o `src` do CDR fica com o **número real**, a bina do agente mostra o número e a rediscagem manual funciona. A marcação "chamada do discador" passou para **`Variable: CDR(userfield)=DISC`** no Originate (cai na perna-raiz `uniqueid=linkedid`). ANTES o marcador `DISC_<campaignId>` ia no CallerID (`"<number> <MARKER>"` → `name=number, number=MARKER` → `src=DISC_*`), o que poluía o `src`, aparecia no softphone e quebrava a rediscagem. Os relatórios (`ez-call-api` Models `Call/*` + `ez-call-report-generate`) filtram por `userfield='DISC'` (dual com `src LIKE 'DISC\_%'` durante a transição, p/ histórico). `callerIdMarker` virou vestigial (não entra mais no CallerID). Design: `docs/superpowers/specs/2026-06-17-dialer-userfield-marker-design.md`; memória `project_dialer_userfield_marker`. Forma da variável: OBJETO `{ "CDR(userfield)": "DISC" }` (string e `__CDR` NÃO funcionam — ver design).

**`/call/ivr`** (discador → URA/IVR; padrão "URA ativa"):

```
Action: Originate
Channel: <trunk|SIP/TARIFADOR>/<trunkPrefix><number>
Context: <ivrContext|ivr-1>
Exten: <ivrExten|s>
Priority: 1
CallerId: <callerId|"<number> <number>">
Variable: CDR(did)=<did|DIALER_DEFAULT_DID>   (só quando há valor)
Timeout: <timeoutMs|30000>
```

O Asterisk disca o número externo **direto no tronco** (`<trunk>/<trunkPrefix><number>`). Quando atende, ESSE MESMO canal cai em `ivr-1,s,1` e a URA toca (`Background`).

**Por que tronco direto e não `Local/<number>@EZSOFT`:** o canal `Local` nasce com 2 pernas (`;1` na URA + `;2` discando o tronco) e o Asterisk grava **um CDR por perna → 2 registros**. O canal direto é **um único canal → um único CDR** (`channel=SIP/TARIFADOR`, `dcontext=ivr-1`, `dst=s`).

**`trunkPrefix` — POR QUE EXISTE (gotcha importante):** discar o tronco direto pula o roteamento do dialplan (`EZSOFT` → `encaminhamento-local`), que é quem **prepende o prefixo de operadora** necessário para a ligada COMPLETAR. Sem o prefixo, a operadora dá um **atendimento falso** (CDR `ANSWERED billsec≈2`) e o telefone **não toca**. O prefixo varia por tipo de número (descoberto em `dialplan show encaminhamento-local`): celular local DDD 34 (`_349XXXXXXXX`) → `55360120`; fixo local (`_34[2-6]XXXXXXX`) → `505003`; outros DDDs caem em `encaminhamento-ddd` com regras próprias. **O caller informa `trunkPrefix` conforme o número.** O prefixo entra SÓ no canal discado — o CallerID continua o número real, então `cdr.src` fica com o número real (não com `<prefixo><number>`).

**`did` — paridade de relatório com inbound:** chamada de URA é SAÍDA, não tem "DID de entrada" → a coluna `did` do CDR fica vazia (≠ chamadas inbound, onde a rota de entrada preenche o DID da empresa, ex.: `32187099`). Para igualar, carimba-se um DID via `Variable: CDR(did)=<valor>`. Fonte: `did` no body (override pontual) → senão `DIALER_DEFAULT_DID` (env, default não-setado). **Vazio = não carimba** (coluna fica vazia, como antes — no-op). O `did` NÃO afeta o `cdr.src` (que continua o número real). Escopo atual: só `callIvr` (canal único, onde a variável cai com certeza no CDR). Estender p/ `callQueue` (canal Local de 2 pernas) exige validar em qual perna cai — ver spec.

**Diferente de `/call/queue`, NÃO usa marcador `DISC_*`** — o CallerID `"<number> <number>"` deixa `cdr.src` com o número real, então a chamada aparece como saída normal (decisão de produto). O **HTTP `/call/ivr` manual** não registra no `CallTracker` (chamada avulsa, sem campanha/attempt); ⚠️ **já a URA via pipeline (campanha) REGISTRA** e roda o ciclo de vida — ver "URA — ciclo de vida da chamada" no topo deste doc. Configurável pelo body: `trunk` (default `SIP/TARIFADOR`), `trunkPrefix` (default vazio), `ivrContext`/`ivrExten` (default `ivr-1`/`s`), `did` (default `DIALER_DEFAULT_DID`).

> 📖 **Doc canônica desta feature:** [`docs/CALL_IVR.md`](docs/CALL_IVR.md) — uso, os 3 porquês (tronco direto=1 CDR · `trunkPrefix` p/ tocar · `did` p/ paridade inbound), diagnóstico por CDR, validação ao vivo e evolução futura. Design: [`docs/superpowers/specs/2026-05-30-call-ivr-design.md`](docs/superpowers/specs/2026-05-30-call-ivr-design.md).

**`/call/hangup`**:

```
Action: Hangup
Channel: SIP/<extension>
```

### Diferenças sutis vs o PHP

| Item | PHP (`ez-call-api`) | Node (`ez-call-dialer`) |
|---|---|---|
| Conexão AMI | abre/fecha por request (PAMI `open()`/`close()`) | reusa AmiClient persistente com reconexão |
| Retorno | `$response->getRawContent()` (texto cru) | objeto estruturado `{actionId, response, reason, uniqueid}` |
| Correlação OriginateResponse | nenhuma | via `ActionID dialer-*` + `pendingOriginates` Map |
| `makeCallByQueue` | params hardcoded (`"34991922846"`, `"100"`) | recebe `number`/`queueName` no body |
| Identidade do operador | sessão JWT (`session['data']['extension']`) | body explícito (sem JWT no dialer ainda) |
| CallTracker | n/a | `callQueue` registra attempt automaticamente |

### Tracking automático em `/call/queue`

Como `/call/queue` é discagem "do dialer" (mesmo se disparada manual via REST), o `CallOriginatorService` **registra automaticamente** o attempt no `CallTracker`. Aparece no monitor (`npm run monitor`) com `campaignId: "HTTP-MANUAL"` (ou o `tracking.campaignId` passado no body).

Para correlacionar com campanha real, passar:
```json
{
  "number": "5511999990001",
  "queueName": "100",
  "tracking": { "campaignId": "CAMPANHA-OBS-100", "leadId": "LEAD-42" }
}
```

### `CallOriginatorService` também é usado pela pipeline (step 07)

Desde 2026-05-29 o step `07-originate.js` da pipeline **NÃO** monta Originate à mão — ele delega ao mesmo `callOriginator.callQueue(...)` que as rotas HTTP. É o "centro de verdade" do Originate de fila, garantindo `context=from-internal` + CallerID limpo + `Variable: CDR(userfield)=DISC` em UM único lugar (regra obrigatória dos relatórios, ver seção "Convenção CDR" abaixo).

Para suportar a pipeline sem perder seus requisitos próprios (write-ahead em banco + fire-and-forget no tick), `callQueue` ganhou 2 parâmetros opcionais:

| Param | Quem usa | Efeito |
| --- | --- | --- |
| `actionId` (string) | Pipeline | Usa o id fornecido em vez de gerar novo. Não registra automaticamente no `CallTracker` (caller já registrou com esse id após o write-ahead em `dialer_attempts`). |
| `fireAndForget` (bool) | Pipeline | Dispara o AMI sem `await`; retorna `{actionId, response: "Pending"}` imediatamente. Erros viram log. Necessário para o tick não bloquear 30s aguardando `OriginateResponse`. |

Rotas HTTP `/call/*` **não** passam nenhum dos dois — comportamento original mantido (`await` + auto-register no tracker com `campaignId: "HTTP-MANUAL"`).

Regra de ouro: **se for adicionar um terceiro caller** (ex.: consumidor de `dialer_campaign_callbacks` no futuro), DEVE usar `callOriginator.callQueue`. Montar Originate fora do service é a forma garantida de fazer chamada não aparecer nos relatórios (sem o `Variable: CDR(userfield)=DISC` → `userfield` vazio → filtros não pegam).

### Auth

`DIALER_HTTP_API_KEY` no `.env`:
- **vazio / não setado** → endpoints públicos (modo dev, log de warn na partida)
- **setado** → exige header `X-Api-Key: <valor>` em todas as rotas exceto `/health`

### Como testar

Modo local (host enxerga `127.0.0.1:3030` direto):

```bash
# Health
curl http://localhost:3030/health | jq

# Chamada para fila 100 (igual makeCallByQueue mas com params)
curl -X POST http://localhost:3030/call/queue \
  -H "Content-Type: application/json" \
  -d '{"number":"34991922846","queueName":"100"}' | jq

# Chamada para URA (disca o externo; ao atender, cai em ivr-1,s)
# trunkPrefix é o prefixo de operadora que o dialplan poria (ex.: 55360120 p/ celular local DDD 34).
# SEM ele a operadora dá atendimento falso (~2s) e o telefone não toca.
curl -X POST http://localhost:3030/call/ivr \
  -H "Content-Type: application/json" \
  -d '{"number":"34991922846","trunkPrefix":"55360120"}' | jq
# defaults: trunk=SIP/TARIFADOR, ivrContext=ivr-1, ivrExten=s, timeoutMs=30000
# did: carimba a coluna `did` do CDR. Vem de DIALER_DEFAULT_DID (env) ou do body:
#   ...,"did":"32187099"  → Variable: CDR(did)=32187099 (não muda o src)

# Chamada direto pelo ramal do operador (igual makeCall)
curl -X POST http://localhost:3030/call/extension \
  -H "Content-Type: application/json" \
  -d '{"extension":"200","number":"34991922846","context":"from-internal","callerName":"Carlos"}' | jq

# Hangup do ramal
curl -X POST http://localhost:3030/call/hangup \
  -H "Content-Type: application/json" \
  -d '{"extension":"200"}' | jq
```

### Cuidados

- **Reusa conexão AMI persistente** — abrir conexão por request seria desperdício, e o AMI tem limite de sessões simultâneas no `manager.conf`.
- **Originate é assíncrono no Asterisk** — `amiClient.originate()` resolve quando `OriginateResponse` chega (até `timeoutMs`). Se passar, vira 504. Para fire-and-forget (sem esperar), usar a pipeline normal (step 07), não o HTTP.
- **Em container, não há `ports:` publicada por default** — acesso só via rede `ez-net`. Em dev local, `127.0.0.1:3030`. Para acessar do host quando rodando em container, adicionar temporariamente `ports: ["3030:3030"]` no `docker-compose-dev.yaml`.
- **Sem JWT por enquanto** — quando integrar com painel/api PHP, vale considerar reusar o token deles. Por ora, X-Api-Key é suficiente para uso interno.

## Integração com `ez-call-api`

> **Doc canônica:** [`docs/INTEGRATION_API_DIALER.md`](docs/INTEGRATION_API_DIALER.md) — fronteira de propriedade, 7 canais cruzados, jornada longitudinal, 7 invariantes e pendências cruzadas.

Resumo:

- **PHP = CADASTRO + INTENÇÃO** (campanhas, agentes, dispositions, fields, imports, ativação de leads).
- **Node = RUNTIME** (dial_queue, attempts, transições, correlação Asterisk).
- **Zero hop HTTP entre as 2 apps em produção** — toda integração via MySQL + Redis pub/sub.

7 canais cruzados:

1. **MySQL** (`dialer_campaign_*`, bidirecional) — estado durável.
2. **Pub/sub `agent-event`** (PHP → Node) — login/pausa/lock do agente, mantém `AgentStateService` quente.
3. **Chaves `app:Event:Agent:*`** (PHP grava, Node lê no boot) — reidratação do estado de agente.
4. **Pub/sub `dialer-call`** (**ÚNICO** canal onde o Node é publisher) — publicado por `DialerService._handle{Ringing,RingCancelled,Answered}` com campo **`phase`** em **3 fases** (2026-06-12): `ringing` (toque no ramal — `DialBegin` @from-queue/directExtension; card de chamada entrante no painel com `displayFields` do lead; INFORMATIVO, **não trava**), `answered` (atendimento — abre a modal de tabulação; mantém a trava DND+QueuePause de sempre), `cancelled` (toque encerrado sem atender — fecha o card). Cancelamento só no atendimento (perdedores) + Hangup do canal raiz → card fica **FIXO** entre re-toques (nunca cancela em `DialEnd` intermediário). Consumido pelo `ez-call-agent-ws` (passthrough do `content` por ramal) → `use-agent-socket.ts` (case `dialer-call`) no frontend. Spec/plano: `docs/superpowers/{specs,plans}/2026-06-12-dialer-incoming-call-notification*`. Ver memória `project_dialer_incoming_call_notification`.
5. **Chave `dialer:debug:snapshot`** (Node grava, PHP lê) — `SnapshotPublisher` ao fim de cada tick. Consumido pelo `DialerDashboardController` (PHP) via Predis direto (sem prefixo `app:`). Fallback `snapshotAvailable: false` se expirar.
6. **HTTP `/call/*` no Node** — manual/teste; NÃO usado pela API PHP em prod.
7. **HTTP `POST /attempts/:id/disposition` no Node** — back-channel. PHP duplica a regra em Eloquent (`DialerTabulationController.php`). Em prod, o frontend chama o PHP — o endpoint Node fica como teste/degradação.

Invariantes que NÃO podem ser quebradas (ver doc completo):

- `dialer_campaign_call_attempts` é co-escrita controlada: PHP toca **só** `disposition_id`.
- Ativação `IMPORTED→READY` é latente (até ~5s — não há notificação Node).
- Regra de tabulação duplicada em PHP+Node — mudar sempre nos 2 lugares.
- Marcação do dialer via `Variable: CDR(userfield)=DISC` é obrigatória em todo Originate de fila (atualizado 2026-06-17, era `DISC_<campaignId>` no CallerID) — centro de verdade é `CallOriginatorService.callQueue` (não montar fora).

Pendências cruzadas em aberto:

- 🔴 Bug fantasma da chamada-muda (sem solução viável hoje).
- ⏸️ Consumo de callbacks (decisão de produto — hipótese: assistido).
- ⚠️ Inconsistência `is_required_on_tabulation` vs `is_required` no controller PHP.

### Atualizações de contrato (2026-06-02)

- **Tabulação (handoff de field_values):** o payload de campos dinâmicos agora é indexado por `field_id` (`{ field_id: valor }`), **não** mais por `field_key` — `field_key` foi REMOVIDO de `dialer_campaign_fields` (migration `0008`); a identidade do campo é `field_id`.
- **Dispositions:** a coluna `dialer_campaign_dispositions.action` virou `slug` (migration `0007`; derivado do nome no PHP). O **Node não lê esse valor** — só consome as flags do disposition, como já era. Sequelize: o atributo do model `CampaignDisposition` foi renomeado `action`→`slug STRING(150)` por causa da coluna; comportamento idêntico (sem mudança de runtime).
- **Mailing (criação unificada lista+import):** o PHP passou a expor `POST /dialer/uploads` (upload temporário) + `POST /dialer/campaigns/{id}/imports` (finalize atômico, cria com status `QUEUED`). O worker PHP `dialer:process-imports` consome `QUEUED` como antes; o **dialer Node não muda** — continua lendo só `dialer_campaign_dial_queue`.

## Estrutura

```text
ez-call-dialer/
├── Dockerfile           # node:18-alpine, ulimit -c 0
├── package.json         # sequelize 6, mysql2, redis@4, asterisk-manager, bull, moment-timezone
├── index.js             # bootstrap minúsculo: new DialerService().start() + sinais
├── CLAUDE.md            # este arquivo
└── src/
    ├── config.js               # carrega/valida envs (ami, redis, mysql, server, dialer.*)
    ├── logger.js               # logger inline com scope (.child("ami"), .child("pipeline"), ...)
    ├── DialerService.js        # orquestrador: instancia tudo, wireing, hidratação, shutdown
    ├── clients/
    │   ├── AmiClient.js        # AMI + reconexão + filtro ActionID + originate() + queueStatus()
    │   │                       # + hook `onOriginateResponse` para correlação com CallTracker
    │   ├── RedisClient.js      # 3 conexões (data/streamRead/subscriber) + scanKeys/get/mget
    │   └── DbClient.js         # Sequelize 6 + authenticate (fail-fast) + close()
    ├── listeners/
    │   ├── StreamListener.js     # XREADGROUP no stream:call:events, delega ao CallTracker
    │   ├── CompletedListener.js  # SUBSCRIBE ezcall:call:completed + log
    │   └── AgentEventListener.js # SUBSCRIBE agent-event → alimenta AgentStateService
    ├── services/               # Lógica de domínio (preferencialmente puros)
    │   ├── QueueService.js              # snapshot da fila via AMI + contadores derivados + TMA
    │   ├── QueueRosterService.js        # mapa fila → ramais; calibrado via QueueStatus periódico
    │   ├── AgentStateService.js         # estado em memória de cada ramal (IDLE/PAUSED/LOCKED…)
    │   │                                # reidrata do Redis (app:Event:Agent:*) + reage a agent-event
    │   ├── AgentAvailabilityService.js  # decide quantos agentes "disponíveis"; usa state+roster
    │   └── PacingService.js             # fórmula `toDial = ceil((available - load) * aggr)`
    ├── state/
    │   ├── PendingDialsTracker.js       # Map<campaignId, Set<actionId>> com TTL — pacing honesto
    │   └── CallTracker.js               # Map<linkedid, Attempt> — histórico das chamadas nossas
    ├── mocks/                  # Repositórios mock (memória) — vão virar reais com tabelas
    │   ├── MockCampaignRepository.js
    │   ├── MockNumberPicker.js
    │   └── MockNumberStatusRepository.js
    ├── pipeline/
    │   ├── DialerScheduler.js  # Bull (job recorrente cada 5s, concurrency 1)
    │   ├── DialerPipeline.js   # orquestra os 8 steps por tick
    │   └── steps/              # cada step ~30 linhas, recebe (tick, campaign), retorna
    │       ├── 01-fetch-campaigns.js
    │       ├── 02-fetch-queue-state.js   # também alimenta QueueRosterService.updateFromSnapshot
    │       ├── 03-calc-availability.js
    │       ├── 04-calc-to-dial.js
    │       ├── 05-pick-numbers.js
    │       ├── 06-mark-as-dialing.js
    │       ├── 07-originate.js           # também registra attempt no CallTracker
    │       └── 08-track-pending.js
    └── models/
        └── index.js     # placeholder (vai conter Campaign, Lead, Attempt quando tabelas existirem)
```

## Arquitetura (estágio 1)

```text
                 Asterisk PABX (AMI :5038, externo)
                                │
                  ┌─────────────┴───────────────────┐
                  │                                 │
                  ▼                                 ▼
       ez-call-ami-events                  ez-call-dialer
       (produtor)                          (consumidor + futuro originator)
                  │                                 │
   XADD ┌────────┴────────┐                         │
        │                  │                        │
        ▼                  ▼                        │
   stream:call:events     ezcall:call:completed     │
   (Redis Stream)         (Redis Pub/Sub)           │
        │                  │                        │
        │ XREADGROUP       │ SUBSCRIBE              │ AMI (filtro ActionID dialer-*)
        ▼                  ▼                        │
   StreamListener     CompletedListener             │
        │                  │                        │
        └──────────────────┴────────────┬───────────┘
                                        │
                                        ▼
                              ez-call-mysql (db: ezcall)
                              (Sequelize autenticado, sem models ainda)
```

## Convenção de ActionID (anti-conflito de log)

Outros 4 serviços v2 escutam o mesmo AMI (`server-ws`, `agent-events`, `api`, `ami-events`). O Asterisk aceita N clientes, mas o dialer **só processa eventos** cujo campo `actionid` começa com o prefixo configurado (`dialer-` por default) + `OriginateResponse` (cobertura redundante).

Formato gerado por `AmiClient.newActionId()`:

```text
dialer-<base36 timestamp>-<6 hex>
ex: dialer-l1a2b3c4-d5e6f7
```

Isso permite múltiplos Originates concorrentes (`async: true`) com correlação 1-para-1 entre comando e resposta via `Map<actionId, {resolve, reject, timer}>`.

## Redis Stream com Consumer Group

| Item | Valor |
|---|---|
| Stream key | `stream:call:events` (vem do `ami-events`) |
| Consumer group | `dialer-cg` |
| Consumer name | `dialer-1` |
| Start ID na criação | `$` (só eventos novos) |
| Block time | `5000ms` |
| Batch count | `32` mensagens |

**Por que `XREADGROUP` e não `XREAD`:** o consumer group mantém o ponto de leitura no servidor Redis (Pending Entries List). Reinicia o serviço, continua de onde parou. Mensagens só somem do PEL após `XACK` explícito.

**Cuidado importante no compose YAML:** o `REDIS_STREAM_GROUP_START_ID` no compose é escrito como `$$` para escapar a expansão de variável do Docker — chega no container como `$` literal.

## ENV vars

| Variável | Descrição | Default |
|---|---|---|
| `ASTERISK_MANAGER_HOST` | Host AMI | (obrigatório) |
| `ASTERISK_MANAGER_PORT` | Porta AMI | `5038` |
| `ASTERISK_MANAGER_USER` | User AMI | (obrigatório) |
| `ASTERISK_MANAGER_PASS` | Senha AMI | (obrigatório) |
| `AMI_ACTION_ID_PREFIX` | Prefixo do ActionID dos Originates | `dialer-` |
| `REDIS_HOST` | Host Redis | (obrigatório) |
| `REDIS_PORT` | Porta Redis | `6379` |
| `REDIS_PASSWORD` / `REDIS_PASS` | Senha Redis | — |
| `REDIS_DB` | DB Redis | `0` |
| `REDIS_STREAM_CALL_EVENTS` | Chave do Stream | `stream:call:events` |
| `REDIS_STREAM_GROUP` | Consumer group | `dialer-cg` |
| `REDIS_STREAM_CONSUMER` | Consumer name | `dialer-1` |
| `REDIS_STREAM_GROUP_START_ID` | ID inicial do grupo | `$` (escape `$$` em compose) |
| `REDIS_STREAM_BLOCK_MS` | Block time do XREADGROUP | `5000` |
| `REDIS_STREAM_BATCH_COUNT` | Max msgs por XREADGROUP | `32` |
| `REDIS_CHANNEL_CALL_COMPLETED` | Canal Pub/Sub | `ezcall:call:completed` |
| `EZCALL_DB_HOST` | Host MySQL | (obrigatório) |
| `EZCALL_DB_PORT` | Porta MySQL | `3306` |
| `EZCALL_DB_USER` | User MySQL | (obrigatório) |
| `EZCALL_DB_PASS` | Senha MySQL | (obrigatório) |
| `EZCALL_DB_NAME` | DB MySQL | (obrigatório) |
| `DB_POOL_MAX` / `DB_POOL_MIN` | Pool Sequelize | `10` / `0` |
| `DB_POOL_ACQUIRE_MS` / `DB_POOL_IDLE_MS` | Pool timeouts | `30000` / `10000` |
| `TIMEZONE` | TZ p/ logs | `America/Sao_Paulo` |
| `LOG_LEVEL` | DEBUG/INFO/WARN/ERROR | `INFO` (dev: `DEBUG`) |
| `DIALER_DEFAULT_DID` | DID carimbado nas chamadas de URA (`callIvr`) via `Variable: CDR(did)=<valor>` — paridade c/ inbound. Vazio = não carimba | — (não-setado) |

## Como rodar — 2 modos

O dialer suporta dois modos de execução, pensados para evitar o ciclo lento de rebuild/cache do Docker durante desenvolvimento ativo:

### Modo 1 — Local (host, sem container) — recomendado durante desenvolvimento

```bash
cd v2/ez-call-dialer

# Uma única vez: instalar deps no host
npm install

# Copia template e ajuste senhas (se ainda não fez)
cp .env.local.example .env.local
# edite .env.local — senhas espelham o .env-dev da v2

# Sobe os containers de infra (apenas as dependências)
cd ..
./docker-compose-dev.sh up -d ez-call-mysql ez-call-redis ez-call-ami-events
cd ez-call-dialer

# Roda o dialer no host com hot reload
npm run dev:local
```

**Como funciona:**
- `dev:local` usa `node -r dotenv/config` (preload) + `DOTENV_CONFIG_PATH=.env.local` → carrega o `.env.local` antes do `index.js` rodar.
- O serviço enxerga MySQL/Redis via portas **expostas pelo host** do Docker:
  - MySQL: `127.0.0.1:33306` (host) → `ez-call-mysql:3306` (container)
  - Redis: `127.0.0.1:6379` (host) → `ez-call-redis:6379` (container)
  - AMI: `10.4.0.23:5038` (externo, igual em todos os modos)
- O arquivo `.env.local` **não é versionado** (`.gitignore`) nem copiado pra imagem Docker (`.dockerignore`).
- O `dotenv` está em **`devDependencies`** — em container ele nem é instalado (build usa `npm install --production`).

### Modo 2 — Container (dev/prod separado desde 2026-05-28)

Este serviço usa o padrão **2 Dockerfiles** — `Dockerfile.dev` (bind mount + nodemon) e `Dockerfile` (imagem auto-contida). Resolve o bug "node_modules congelado" que travou o boot quando `umzug` foi adicionado. Doc do padrão em `../docs/DOCKER_DEV.md`.

```bash
# DEV — usa Dockerfile.dev. Code+node_modules vêm do host via bind mount.
# Pré-requisito: rodar `npm install` na pasta uma vez (mantém node_modules coerente).
cd ez-call-dialer && npm install && cd ..
./docker-compose-dev.sh up -d --build ez-call-dialer
docker logs -f ez-call-dialer

# Mudou package.json? `npm install` no host e o container vê na hora.

# PROD — usa Dockerfile. Imagem auto-contida, sem mount.
docker compose up -d --build ez-call-dialer
```

Se um dia o container quebrar com `Cannot find module X` (alguém adicionou dep e o ambiente não foi atualizado), o fix é:

```bash
cd ez-call-dialer && npm install   # garante deps no host (dev)
./docker-compose-dev.sh rm -f -s -v ez-call-dialer
./docker-compose-dev.sh up -d --build ez-call-dialer
```

Em container, o serviço lê envs via `environment:` do `docker-compose*.yaml`, que por sua vez referenciam `.env`/`.env-dev` da raiz da v2.

### Tabela de diferenças entre modos

| Item | Local (`dev:local`) | Container (Docker) |
|---|---|---|
| Origem das envs | `.env.local` (pasta do serviço) | `environment:` do compose → `.env`/`.env-dev` da raiz v2 |
| Host MySQL | `127.0.0.1:33306` | `ez-call-mysql:3306` |
| Host Redis | `127.0.0.1:6379` | `ez-call-redis:6379` |
| Host AMI | `10.4.0.23:5038` | `10.4.0.23:5038` |
| Consumer group Stream | `dialer-cg-local` (separado) | `dialer-cg` |
| Consumer name | `dialer-local-1` | `dialer-1` |
| ActionID prefix | `dialer-local-` | `dialer-` |
| Hot reload | nodemon do host | nodemon dentro do container via bind mount |
| Velocidade de iteração | rápida (sem rebuild) | rebuild ou bind mount |

> **Importante:** as chaves `REDIS_STREAM_GROUP`/`CONSUMER` e `AMI_ACTION_ID_PREFIX` foram **propositalmente distintas** no modo local para evitar duas instâncias competindo pelo mesmo PEL do Stream e para diferenciar os Originates do dialer-local nos logs do AMI (se o dialer em container também estiver rodando contra o mesmo Asterisk de homologação).

**Sinais de boot saudável:**

```text
[dialer] Iniciando ez-call-dialer...
[db]     MySQL conectado em ez-call-mysql:3306 (db ezcall)
[redis]  Redis conectado em ez-call-redis:6379 (db 0)
[ami]    Conectado ao AMI em 10.4.0.23:5038 (user=solutions)
[stream] Consumer group já existe: stream=stream:call:events group=dialer-cg
[stream] StreamListener iniciado
[completed] CompletedListener inscrito em ezcall:call:completed
[dialer] ez-call-dialer pronto (estágio 1: apenas observa).
```

## Testes manuais

### Verificar consumer group no Redis

```bash
docker exec -it ez-call-redis redis-cli -a "$REDIS_PASS" \
  XINFO GROUPS stream:call:events
```

Deve listar `dialer-cg` com `consumers >= 1`.

### Publicar fim de chamada falso e ver o dialer pegar

```bash
docker exec -it ez-call-redis redis-cli -a "$REDIS_PASS" \
  PUBLISH ezcall:call:completed \
  '{"linkedid":"test.1","uniqueid":"test.1","event":"Hangup","channel":"SIP/1001-fake","reason":"HANGUP_ROOT_CHANNEL","detected_at":"2026-05-25T12:00:00.000Z"}'

docker logs --tail 10 ez-call-dialer
# Esperar: [completed] [call:completed] { linkedid: 'test.1', ... }
```

### Ver mensagens pendentes (PEL) — útil em debug

```bash
docker exec -it ez-call-redis redis-cli -a "$REDIS_PASS" \
  XPENDING stream:call:events dialer-cg
```

Se `pending` crescer, o `StreamListener` não está fazendo `XACK` — bug.

## Quando mexer aqui

| Mudança desejada | Onde |
|---|---|
| Filtrar quais eventos AMI logar | `src/listeners/StreamListener.js` → `_handleMessage` (lista `isInteresting`) |
| Reagir a `ezcall:call:completed` (ex.: marcar ramal livre) | `src/listeners/CompletedListener.js` → `_handleMessage` |
| Mudar como o dialer origina chamadas (channel/context/callerid) | `src/services/CallOriginatorService.js` — centro de verdade compartilhado por rotas HTTP `/call/*` E step 07. Não montar Originate fora dele |
| Mudar/adicionar motivo de DND (valor de `setDnd`/`queuePause`) | `src/constants/dndReasons.js` — espelho do catálogo canônico (`BASE-QUALIFICADOR` em inglês; o dialer emite `DIALER-TABULATION`). Usar `DndReason.*`, nunca string mágica. Fonte de verdade: [`../ez-call-api/docs/DND_REASONS.md`](../ez-call-api/docs/DND_REASONS.md) |
| Adicionar models Sequelize | `src/models/index.js` — exportar `register(sequelize) → {Models}` |
| Mudar pool MySQL, timeouts | `src/config.js` (envs `DB_POOL_*`) |
| Mudar prefixo do ActionID | `AMI_ACTION_ID_PREFIX` (env) — útil se rodar 2 instâncias do dialer simultâneas |

## Cuidados

### 5º cliente AMI no mesmo Asterisk

Já temos `server-ws`, `agent-events`, `api`, `ami-events`. O dialer vira o 5º. **Sem conflito funcional** — Asterisk aceita N. Mas se notar lentidão no AMI, conferir `manager.conf` (`maxretries`, `permit`).

### Originate é assíncrono

`ami.action({action:"Originate", ...}, callback)` retorna OK quando o **comando** é aceito, **não** quando a chamada é completada. A confirmação real chega via `OriginateResponse` no listener. `AmiClient.originate()` resolve a Promise apenas no `OriginateResponse` correspondente (correlação por `actionid`) ou em timeout de 30s default.

### Consumer group persiste

O `dialer-cg` é **criado uma vez** e fica no Redis. Se você quiser "começar do zero" (descartar PEL acumulado):

```bash
docker exec -it ez-call-redis redis-cli -a "$REDIS_PASS" \
  XGROUP DESTROY stream:call:events dialer-cg
```

E reinicia o dialer — ele recria o grupo automaticamente.

### MySQL "schema misto"

A premissa é: o dialer **lê** tabelas existentes (`campaigns`, `agents`, `queues`, etc. — quando você definir os models) e **escreve** em tabelas próprias `dialer_*` (histórico de tentativas, agendamentos). Alterar schema das tabelas existentes via Sequelize **é proibido** — `ez-call-api` (PHP 7.4) também depende delas e mudanças quebram o backend. Para novas tabelas `dialer_*`, usar migrations explícitas (estágio 2 vai adicionar `umzug` ou similar). Memória relacionada: [Runtime PHP do ez-call-api](../CLAUDE.md).

### Sentinel Redis

O cliente `redis@4` conecta direto no master `ez-call-redis`. Failover automático para slave não está habilitado neste cliente. Padrão do ecossistema v2.

## Próximos estágios planejados

### Estágio 2 — Originate manual + models

- Definir models Sequelize: `Campaign`, `Lead`, `Attempt`, `dialer_attempts` (histórico).
- Endpoint HTTP local (`POST /dial/test`) ou comando CLI para disparar um Originate de teste por dentro do dialer.
- Persistir cada tentativa de discagem em `dialer_attempts` (uniqueid, linkedid esperado, resposta, timestamps).
- Casar `OriginateResponse` + eventos do Stream para detectar resultado final (atendido, ocupado, sem resposta, etc.).

### Estágio 3 — Loop de discagem + pacing

- Adicionar `Scheduler` que roda em loop e:
  - lê campanhas ativas e leads pendentes;
  - consulta ramais elegíveis (logados + livres) via cache do Redis;
  - calcula quantos Originates disparar agora (pacing dinâmico, ex.: 2× nº de ramais livres);
  - dispara `originate()` respeitando limites.
- Reagir a `ezcall:call:completed` (ramal liberou? próxima discagem).

### Estágio 4 — Análise pós-chamada (opcional)

- Avaliar uso de `shared/call-analyzer` do v3 (port para v2) se for preciso processar histórico de eventos para entender o que aconteceu em cada tentativa (atendeu agente? caiu no IVR? abandonou na fila?).

## Pendências conhecidas (não implementadas)

### 🔴 BUG CRÍTICO — chamada-fantasma (agente atende vazio)

**Sintoma:** ao discar uma campanha, o ramal do agente toca, ele atende, e a chamada fica **muda** (ninguém do outro lado) até desligar. O sistema registra como `FINISHED talk=Ns` — **falso positivo de atendimento**. Mina a confiança do agente, infla métricas (conta como atendimento, polui TMA), frustra o cliente. (Descoberto em teste real 2026-05-27.)

**Causa raiz (confirmada por eventos AMI reais):** o Originate `Local/<num>@EZSOFT` + Context `ext-queues` + Exten `<fila>` cria um canal Local de 2 pernas. A perna `;2` disca o número externo (TARIFADOR); a perna `;1` **entra na fila imediatamente** (`QueueCallerJoin`), **em paralelo**. A fila começa a buscar/conectar agentes **antes de confirmar que o cliente está na linha com áudio**. É uma corrida cliente×agente — se o cliente não estabelece áudio (caiu/recusou/voicemail), o agente atende a casca vazia.

**Por que não é detectado:** o `CallTracker` marca ANSWERED no BridgeEnter e FINISHED no Hangup, sem validar áudio real do cliente.

**Opções de correção (a decidir):**
1. **Definitiva (dialplan):** discar o número primeiro, confirmar answer humano real (idealmente AMD), e só então entrar na fila/conectar agente ("connect-on-answer"). Mexe na infra de telefonia (dialplan EZSOFT). Resolve de verdade.
2. **Paliativo (dialer):** detectar o padrão de fantasma e não marcar FINISHED (ex.: caller saiu por QueueCallerAbandon mas agente conectou depois, ou talk muito curto). Limpa as métricas mas não impede o agente atender o vazio.

Diagnóstico completo (sequência de eventos, timeline) na memória `project_dialer_phantom_call_bug`. **NÃO corrigido** — decisão de abordagem pendente.


### Consumo da fila de CALLBACKS — ⏸️ AGUARDA DEFINIÇÃO DE PRODUTO

O `TabulationService` (Cenário C) **cria** agendamentos em `dialer_campaign_callbacks` (status `PENDING` + lead `SCHEDULED` + `next_attempt_at`). Mas **nada consome esses callbacks** quando `scheduled_at` chega. Isso é proposital: o comportamento depende de uma decisão de produto ainda não tomada.

Duas hipóteses de comportamento (mutuamente exclusivas — definir antes de implementar):

1. **Automático (preditivo):** quando `scheduled_at <= NOW()`, um step do tick lê callbacks `PENDING` vencidos e os injeta na fila de discagem com prioridade alta (`callbacks_priority` já existe em `dialer_campaign_settings`), originando sozinho. O agente só recebe a chamada conectada.
2. **Assistido (preview/manual):** o callback NÃO disca sozinho. Ele aparece numa lista para o agente/supervisor (via painel), e a pessoa clica para originar. O dialer só exporia os callbacks devidos (ex.: endpoint `GET /callbacks/due`) e originaria sob comando explícito.

A diferença muda o desenho: (1) é um step no `DialerPipeline` + prioridade no claim; (2) é endpoint(s) HTTP + integração com painel, sem disparo autônomo. **Não implementar nenhum dos dois até a definição existir** — escolher errado custaria retrabalho.

Estado atual seguro: callbacks ficam acumulando como `PENDING` em `dialer_campaign_callbacks` sem efeito colateral. Nenhuma chamada é perdida; só não são (re)originadas ainda.

### Outras pendências menores

- **Cenário B end-to-end** com o serviço rodando: a lógica de "após FAILED, próximo tick reserva o 2º telefone do lead" já existe (lead volta a READY na falha, claim respeita 1-fone-por-lead), mas falta a validação integrada com o dialer ativo.
- **Models das tabelas restantes** (`attendances`/`attendance_field_values`): tabelas criadas, models só quando o painel do agente (tabulação, Etapa 7) precisar. Os models de mailing (`lists`/`imports`/`import_columns`/`import_errors`/`fields`/`field_values`/`leads`/`lead_phones`) **já existem no `ez-call-api` PHP** (Etapas 5 e 6 da API admin — ver `docs/DIALER_ADMIN_API_DESIGN.md`); o lado Node (dialer) só lê `dialer_campaign_dial_queue`, ainda não precisa desses.

Relacionado: [v2/CLAUDE.md](../CLAUDE.md), [ez-call-ami-events/CLAUDE.md](../ez-call-ami-events/CLAUDE.md), [docs/COMMUNICATION.md](../docs/COMMUNICATION.md).
