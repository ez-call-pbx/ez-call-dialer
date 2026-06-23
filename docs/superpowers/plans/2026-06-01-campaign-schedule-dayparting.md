# Campanha — Janela de operação (dayparting: dias + horário)

> Nova feature: cada campanha pode restringir a discagem a **dias da semana + uma janela de horário**. O dialer só disca dentro da janela. Decisões fechadas com o usuário (2026-06-01): **Modelo A** (uma janela para todos os dias escolhidos), **mesmo dia** (fim > início, sem overnight), **fora do horário = ACTIVE mas não disca; chamadas em curso terminam**.

**Goal:** `dialer_campaign_settings.schedule` (JSON) governa quando a campanha pode discar; o tick do dialer aplica o gate antes da strategy; UI no modal (toggle + dias + início/fim).

**Shape do `schedule`:** `{ "enabled": bool, "days": ["Monday".."Sunday"], "start": "HH:MM", "end": "HH:MM" }`. `enabled=false`/null → 24/7 (sem restrição, comportamento atual). Dias = valores do componente catalogado `Days`. Fuso = `America/Sao_Paulo` (do dialer).

---

## Camada 1 — DB (migration)
**File:** `ez-call-dialer/migrations/0006-campaign-schedule.sql` (espelhar o estilo do `0005-dialer-types-and-type-config.sql`).
- [ ] `ALTER TABLE dialer_campaign_settings ADD COLUMN schedule JSON NULL;` (idempotente se o estilo do 0005 usar guarda via INFORMATION_SCHEMA — seguir o mesmo padrão).
- [ ] Aplicar no banco de dev (via `docker exec ez-call-mysql mysql ...` ou o runner umzug do dialer).

## Camada 2 — PHP (`ez-call-api`)
**File:** `App/Model/Dialer/DialerCampaignSettings.php`.
- [ ] Adicionar `'schedule'` ao `$fillable` (após `type_config`).
- [ ] Adicionar `'schedule' => 'array'` ao `$casts` (round-trip JSON ↔ array, igual ao `type_config`).
- (Sem mudança no controller: o mass-assignment já cobre; validação de fato é no front + cast.)

## Camada 3 — Dialer Node (runtime — o gate)
**Files:** `src/models/CampaignSettings.js`, `src/repositories/CampaignRepository.js`, `src/services/scheduleWindow.js` (criar) + `test/scheduleWindow.test.js` (criar), `src/pipeline/DialerPipeline.js`.

### 3.1 Model + repo
- [ ] `CampaignSettings.js`: declarar coluna `schedule` (`DataTypes.JSON`, allowNull).
- [ ] `CampaignRepository.findActive`: adicionar `schedule: s ? (s.schedule ?? null) : null` ao objeto mapeado (top-level da campanha, ao lado de `dialerType`/`typeConfig`).

### 3.2 Helper puro + TDD
- [ ] Criar `src/services/scheduleWindow.js` exportando `isWithinSchedule(schedule, now, tz = "America/Sao_Paulo")`:
  - `if (!schedule || !schedule.enabled) return true;` (sem restrição).
  - `const m = moment(now).tz(tz);` → `const dayName = ["Sunday","Monday","Tuesday","Wednesday","Thursday","Friday","Saturday"][m.day()];` → `const hhmm = m.format("HH:mm");`
  - `return Array.isArray(schedule.days) && schedule.days.includes(dayName) && typeof schedule.start === "string" && typeof schedule.end === "string" && hhmm >= schedule.start && hhmm < schedule.end;` (comparação lexicográfica de "HH:MM" zero-padded é correta).
- [ ] `test/scheduleWindow.test.js` (TDD, `node:test`): disabled/null → true; dia fora → false; dentro do dia+janela → true; antes do início → false; no fim exato → false (`< end`); fuso respeitado. Passar `now` fixo (ex.: `new Date('2026-06-01T12:00:00-03:00')`) p/ determinismo (NÃO usar relógio real).

### 3.3 Gate no tick
- [ ] `DialerPipeline.runTick`: dentro do `for (const campaignConfig of tick.campaigns)`, ANTES de `pickStrategy(...).run(...)`, checar `isWithinSchedule(campaignConfig.schedule, new Date(), config.timezone)`. Se **false**:
  - `campaign.pacing = { toDial: 0, formula: "fora do horário (schedule)" };`
  - `campaign.scheduleSkipped = true;`
  - push em `campaignResults` com `{ campaignId, queueName, toDial: 0, dialed: 0, skipped: true, scheduleSkipped: true, ... }`, `log.info("[tick] <id> fora do horário — pulando")`, e `continue` (NÃO roda a strategy).
  - **Chamadas em curso terminam normalmente** (o gate só bloqueia originar — não toca no CallTracker/AMI).
- [ ] Confirmar de onde vem o TZ (`config.timezone`/`config.dialer`?) — usar a env `TIMEZONE` já existente.

## Camada 4 — Frontend (`ez-call-frontend`)
**Files:** `src/types/dialer.ts`, `src/modules/dialer/campaigns/campaign-validation.ts`, `src/modules/dialer/campaigns/campaign-form.tsx`.

### 4.1 Tipos
- [ ] `CampaignSettings` + `CampaignSettingsFormValues`: `schedule?: { enabled: boolean; days: string[]; start: string; end: string } | null;` (defina um `CampaignSchedule` interface).

### 4.2 Zod (`campaign-validation.ts`)
- [ ] Em `sharedSettings` (universal aos 3 tipos), adicionar `schedule`:
```ts
schedule: z.object({
  enabled: z.boolean().default(false),
  days: z.array(z.string()).default([]),
  start: z.string().default("09:00"),
  end: z.string().default("18:00"),
}).default({ enabled: false, days: [], start: "09:00", end: "18:00" }),
```
- [ ] No `campaignSchema.superRefine` (que já checa queue_name no PREDICTIVE), adicionar: quando `val.settings.schedule.enabled`:
  - `days` não-vazio (issue path `["settings","schedule","days"]`, msg "Selecione ao menos um dia").
  - `end > start` (issue path `["settings","schedule","end"]`, msg "Fim deve ser maior que o início"). (formato "HH:MM" → compara string.)
- [ ] `campaignDefaults.settings`: incluir `schedule: { enabled: false, days: [], start: "09:00", end: "18:00" }`.

### 4.3 Form (`campaign-form.tsx`)
- [ ] Nova seção **"Horários de operação"** (FORA das abas, universal — junto dos campos comuns, ou seção própria `<Card>` após as abas):
  - `Switch name="settings.schedule.enabled"` "Restringir por horário".
  - Quando ON (`watch("settings.schedule.enabled")`): `Days name="settings.schedule.days"` + `TimePicker name="settings.schedule.start"` "Início" + `TimePicker name="settings.schedule.end"` "Fim". (Reusar `Days`/`TimePicker` de `@/components/Form`.)
- [ ] `handleTypeChange`: nada novo (schedule é shared, persiste entre abas). Garantir que o default cobre `schedule` (vem do campaignDefaults).

## Verificação
- [ ] Dialer: `node --test` → verde incl. `scheduleWindow.test.js`.
- [ ] Frontend: `npx tsc --noEmit` → 0.
- [ ] PHP: `php -l` no model.
- [ ] Live: criar/editar campanha com schedule via UI (Playwright) → toggle revela Days+TimePickers; persiste (`schedule` no banco). Gate: com uma campanha ACTIVE fora da janela, o tick loga "fora do horário" e não disca (validável em DRY_RUN olhando o snapshot/log).

## Riscos / notas
- Sem overnight na v1 (fim > início; Zod bloqueia). Documentar.
- O gate é o ÚNICO ponto (runTick antes da strategy) → vale p/ Preditivo/Automático/URA de graça.
- `now` no helper é injetável (testes determinísticos; runtime passa `new Date()`).
- Migration aditiva, coluna nullable → reversível, sem afetar campanhas existentes (schedule null = 24/7).
