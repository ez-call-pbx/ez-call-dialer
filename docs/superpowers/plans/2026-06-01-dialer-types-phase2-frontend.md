# Fase 2 — Frontend: tipo de discador em abas + dropdown URA — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: superpowers:subagent-driven-development (ou executing-plans). Steps em `- [ ]`.

**Goal:** No modal de campanha (`ez-call-frontend`), tornar o **tipo de discador uma aba** (Preditivo | Automático | URA), com **campos condicionais por tipo**, **dropdown de URA** (de `/dialer/ivrs/list`), **Zod discriminado** por tipo, gravando `settings.type_config`. Agentes NÃO entram no modal. Sem emoji — Lucide + componentes catalogados.

**Architecture:** `react-hook-form` + Zod v4 (`@/components/Form`). O `dialer_type` deixa de ser um `Select` e vira o seletor de **abas** (`@/components/Tabs`) que governa quais campos aparecem. Validação vira `z.discriminatedUnion("dialer_type", [...])`. Novo hook `useIvrOptions` (espelha `useQueueOptions`) + método `dialerApi.listIvrOptions`. `type_config` (URA: `ivr_id`/`trunk_prefix`/`did`/`require_agents`) aninhado em `settings`.

**Tech Stack:** Next.js 14, react-hook-form, Zod v4, SWR, lucide-react, componentes catalogados (`Tabs`, `Form`: Select/NumberInput/Switch/Input). Verificação: `tsc`/build + UI (a UI ao vivo entra no plano de testes consolidado).

**Visão:** [specs/2026-06-01-dialer-types-vision.md](../specs/2026-06-01-dialer-types-vision.md) §7. **Backend pronto:** `GET /dialer/ivrs/list` (Fase 1) + `type_config` JSON (Fase 1) + runtime 3 tipos (3a/3b/3c).

> **Sem git** — "commit" vira **checkpoint**. **Antes de mexer:** consultar AGENTS.md/Storybook/design-system do front (regra de governança) e seguir os componentes catalogados. **Lucide, sem emoji.**

---

## Matriz de campos por aba (fonte da verdade da UI)

| Campo | Preditivo | Automático | URA |
|---|---|---|---|
| Nome, Projeto, Descrição, Integração | sempre (fora das abas) | sempre | sempre |
| Fila (`queue_name`) | ✅ obrigatória | ❌ | ❌ |
| URA (`type_config.ivr_id`) | ❌ | ❌ | ✅ obrigatória (dropdown) |
| Agressividade (`aggressiveness_level`) | ✅ | ❌ | ❌ |
| Máx. paralelas (`max_parallel_calls`) | opcional | opcional | ✅ (ritmo) |
| Mín. agentes (`min_available_agents`) | ✅ | ❌ | só se gate ON |
| Exigir agentes (`type_config.require_agents`) | ❌ | ❌ | ✅ toggle |
| Prefixo tronco/DID (`type_config.trunk_prefix/did`) | ❌ | ❌ | opcional (avançado) |
| Wrap-up (`wrapup_time_seconds`) | ✅ | ✅ | ❌ |
| Pausar filas (`pause_all_queues`) | ✅ | ❌ | ❌ |
| Tentativas/retry/timeout/prioridades/ativo | sempre | sempre | sempre |

---

## File Structure

| Arquivo | Mudança | Ação |
|---|---|---|
| **`ez-call-api/App/Model/Dialer/DialerCampaignSettings.php`** | `type_config` em `$fillable` + `'type_config'=>'array'` em `$casts` (senão o PHP DESCARTA o campo no create/update) | Modify |
| `src/types/dialer.ts` | `DialerType` = 3 tipos; `type_config` em CampaignSettings + form types | Modify |
| `src/lib/api/dialer.ts` | `listIvrOptions()` → `GET /dialer/ivrs/list/` | Modify |
| `src/hooks/use-dialer-ivrs.ts` | `useIvrOptions()` (SWR, espelha useQueueOptions) | Create |
| `src/modules/dialer/campaigns/campaign-validation.ts` | Zod discriminado por `dialer_type` + `type_config` + defaults | Modify |
| `src/modules/dialer/campaigns/campaign-form.tsx` | Abas (tipo) + campos condicionais + dropdown URA | Modify |

---

## Task 0: Backend PHP aceita `type_config` (OBRIGATÓRIO — senão o campo é descartado)

**Files:** Modify `ez-call-api/App/Model/Dialer/DialerCampaignSettings.php`.

O `DialerCampaignController` faz mass-assignment de `settings` no create/update. O Eloquent só persiste campos em `$fillable`, e a coluna JSON precisa de cast `array` para round-tripar (entrar/sair como objeto, não string). Hoje `type_config` NÃO está em nenhum dos dois → o frontend mandaria e o PHP descartaria. O `validate()` do controller NÃO restringe `dialer_type` (só name/project/status), então AUTOMATIC/URA já passam — nada a mudar lá.

- [ ] **Step 1:** Em `App/Model/Dialer/DialerCampaignSettings.php`:
  - adicionar `'type_config',` ao array `$fillable` (após `'is_enabled',`);
  - adicionar `'type_config' => 'array',` ao array `$casts` (após `'is_enabled' => 'boolean',`).

- [ ] **Step 2:** `php -l App/Model/Dialer/DialerCampaignSettings.php` → "No syntax errors detected".

- [ ] **Step 3:** Validação ao vivo (no plano de testes): criar/editar campanha URA via API com `settings.type_config={ivr_id:...}` e confirmar que persiste em `dialer_campaign_settings.type_config` e volta no GET. (PHP 7.4: cast `array` em coluna JSON funciona; se o container servir código stale, `docker restart ez-call-api`.)

- [ ] **Step 4: Checkpoint.**

---

## Task 1: Tipos (`DialerType` + `type_config`)

**Files:** Modify `src/types/dialer.ts`.

- [ ] **Step 1:** Em `src/types/dialer.ts`:
  - Trocar `export type DialerType = "PREVIEW" | "PROGRESSIVE" | "POWER" | "PREDICTIVE";` por:
```ts
export type DialerType = "PREDICTIVE" | "AUTOMATIC" | "URA";

/** Config type-specific (hoje só URA usa). Espelha a coluna JSON dialer_campaign_settings.type_config. */
export interface DialerTypeConfig {
  ivr_id?: number | null;
  trunk_prefix?: string | null;
  did?: string | null;
  require_agents?: boolean;
}
```
  - Em `CampaignSettings` e em `CampaignSettingsFormValues`, adicionar o campo:
```ts
  type_config?: DialerTypeConfig | null;
```

- [ ] **Step 2:** Verificar typecheck do projeto. Run: `cd /Users/carlos/root/ezcall/versions/producao/v2/ez-call-frontend && npx tsc --noEmit 2>&1 | head -40`
Expected: podem surgir erros em ARQUIVOS que referenciam os valores antigos do enum (`tab-overview.tsx` usa labels PREDICTIVE/POWER/PREVIEW). Anote-os — serão tratados nas tasks seguintes ou aqui se forem só de tipo. NÃO deixe erro de compilação relacionado a este arquivo.

- [ ] **Step 3:** Em `src/modules/dialer/campaign-detail/tab-overview.tsx`, no `DIALER_TYPE_LABEL`, ajustar para os 3 tipos (remover POWER/PREVIEW/PROGRESSIVE, garantir AUTOMATIC/URA):
```ts
const DIALER_TYPE_LABEL: Record<string, string> = {
  PREDICTIVE: "Preditivo",
  AUTOMATIC: "Automático",
  URA: "URA",
};
```
(Mantém fallback `?? settings.dialer_type` que já existe.)

- [ ] **Step 4:** `npx tsc --noEmit` → sem erros relacionados a `DialerType`/`type_config`. **Checkpoint.**

---

## Task 2: API + hook de URAs

**Files:** Modify `src/lib/api/dialer.ts`; Create `src/hooks/use-dialer-ivrs.ts`.

- [ ] **Step 1:** Em `src/lib/api/dialer.ts`, adicionar no `DialerApiService` (perto dos outros GETs, ex.: após `getImportPreview`):
```ts
  /** Opções de URA (ivr_details) para o dropdown da campanha URA. Shape {value,label}. */
  async listIvrOptions() {
    return this.get<Array<{ value: string; label: string }>>("/dialer/ivrs/list");
  }
```
(Confirme o nome da instância exportada — ex.: `dialerApi` — e o helper `this.get` lendo um método existente do arquivo.)

- [ ] **Step 2:** Criar `src/hooks/use-dialer-ivrs.ts` (espelha `useQueueOptions` de `src/hooks/use-queues.ts`):
```ts
import useSWR from "swr";
import { dialerApi } from "@/lib/api/dialer";

/** Lista de URAs (ivr_details) no formato {value,label} para o Select da campanha URA. */
export function useIvrOptions() {
  return useSWR(
    "dialer-ivrs-options",
    async () => {
      const res = await dialerApi.listIvrOptions();
      if (res.error) throw new Error(res.error);
      return res.data ?? [];
    },
    { revalidateOnFocus: false, dedupingInterval: 30_000 },
  );
}
```
(Ajuste o import do `dialerApi`/tratamento `res.error/res.data` ao padrão real do `use-queues.ts` — leia-o primeiro e espelhe exatamente.)

- [ ] **Step 3:** `npx tsc --noEmit` → sem erros nos 2 arquivos. **Checkpoint.**

---

## Task 3: Validação Zod discriminada

**Files:** Modify `src/modules/dialer/campaigns/campaign-validation.ts`.

- [ ] **Step 1:** Substituir o `dialerTypes` e o `campaignSettingsSchema` por uma união discriminada. Ler o arquivo e preservar os ranges existentes. Estrutura:
```ts
const dialerTypes = ["PREDICTIVE", "AUTOMATIC", "URA"] as const;

// Campos comuns aos 3 tipos (espalhados em cada ramo da união).
const sharedSettings = {
  max_attempts_per_phone: z.coerce.number().int().min(1).max(20),
  retry_interval_minutes: z.coerce.number().int().min(0).max(10080),
  call_timeout_seconds: z.coerce.number().int().min(5).max(120),
  callbacks_priority: z.coerce.number().int(),
  regular_priority: z.coerce.number().int(),
  is_enabled: z.boolean().default(true),
  max_parallel_calls: z
    .union([z.coerce.number().int().min(1).max(1000), z.literal("").transform(() => null), z.null()])
    .nullable()
    .default(null),
};

const predictiveSettings = z.object({
  dialer_type: z.literal("PREDICTIVE"),
  aggressiveness_level: z.coerce.number().min(0.1).max(10),
  min_available_agents: z.coerce.number().int().min(0),
  wrapup_time_seconds: z.coerce.number().int().min(0).max(300),
  pause_all_queues: z.boolean().default(true),
  ...sharedSettings,
});

const automaticSettings = z.object({
  dialer_type: z.literal("AUTOMATIC"),
  wrapup_time_seconds: z.coerce.number().int().min(0).max(300),
  ...sharedSettings,
});

const uraSettings = z.object({
  dialer_type: z.literal("URA"),
  min_available_agents: z.coerce.number().int().min(0), // usado só quando require_agents
  type_config: z.object({
    ivr_id: z.coerce.number().int().positive("Selecione uma URA"),
    trunk_prefix: z.string().max(40).nullable().optional(),
    did: z.string().max(40).nullable().optional(),
    require_agents: z.boolean().default(false),
  }),
  ...sharedSettings,
});

const campaignSettingsSchema = z.discriminatedUnion("dialer_type", [
  predictiveSettings,
  automaticSettings,
  uraSettings,
]);
```

- [ ] **Step 2:** No `campaignSchema`, manter `queue_name` opcional no schema base, mas exigir quando `PREDICTIVE` via `superRefine`:
```ts
export const campaignSchema = z
  .object({
    /* ...campos existentes (project_id, name, description, queue_name, integration_*, status, starts_at, ends_at)... */
    settings: campaignSettingsSchema,
  })
  .superRefine((val, ctx) => {
    if (val.settings.dialer_type === "PREDICTIVE" && !val.queue_name) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["queue_name"], message: "Fila é obrigatória no Preditivo" });
    }
  });
```

- [ ] **Step 3:** Atualizar `campaignDefaults`: `settings.dialer_type: "PREDICTIVE"` (mantém os demais defaults). Garantir que defaults cobrem os campos compartilhados.

- [ ] **Step 4:** `npx tsc --noEmit` → sem erros no arquivo. **Checkpoint.**

> Nota: a união discriminada muda o TIPO de `CampaignFormValues` inferido. O form (Task 4) precisa lidar com os campos por ramo; ao trocar de aba, setamos `settings.dialer_type` e preenchemos os campos do novo ramo a partir dos defaults.

---

## Task 4: Form em abas + condicional + dropdown URA

**Files:** Modify `src/modules/dialer/campaigns/campaign-form.tsx`.

- [ ] **Step 1:** Ler `campaign-form.tsx` inteiro + um exemplo de uso de `Tabs` (`@/components/Tabs`) e de `watch()` (`SecureMaskedInput.tsx`). Importar `Tabs` de `@/components`, `useIvrOptions` de `@/hooks/use-dialer-ivrs`, e ícones Lucide necessários (ex.: `Gauge`, `Zap`/`PhoneOutgoing`, `Bot`/`AudioLines`) de `lucide-react`.

- [ ] **Step 2:** Manter a seção **Dados Básicos** como está, EXCETO mover o `Select queue_name` para dentro da aba Preditivo (Step 4). Remover o `Select settings.dialer_type` antigo.

- [ ] **Step 3:** Adicionar, via `useFormContext`, `const dialerType = watch("settings.dialer_type")`. Renderizar `Tabs` controlado por `dialerType`, com `onValueChange` setando `settings.dialer_type` (e aplicando defaults do novo ramo):
```tsx
<Tabs value={dialerType} variant="underline" onValueChange={(v) => {
  setValue("settings.dialer_type", v as DialerType, { shouldValidate: true });
}}>
  <Tabs.List>
    <Tabs.Trigger value="PREDICTIVE"><Gauge size={16}/> Preditivo</Tabs.Trigger>
    <Tabs.Trigger value="AUTOMATIC"><PhoneOutgoing size={16}/> Automático</Tabs.Trigger>
    <Tabs.Trigger value="URA"><Bot size={16}/> URA</Tabs.Trigger>
  </Tabs.List>

  <Tabs.Content value="PREDICTIVE">
    <Select name="queue_name" label="Fila de atendimento" options={queueOptions} placeholder="Selecione uma fila" />
    <NumberInput name="settings.aggressiveness_level" label="Agressividade" min={0.1} max={10} step={0.1} />
    <NumberInput name="settings.min_available_agents" label="Mínimo de agentes disponíveis" min={0} />
    <NumberInput name="settings.max_parallel_calls" label="Máx. chamadas em paralelo" min={1} />
    <NumberInput name="settings.wrapup_time_seconds" label="Wrap-up (s)" min={0} max={300} />
    <Switch name="settings.pause_all_queues" label="Pausar agente em todas as filas durante atendimento" />
  </Tabs.Content>

  <Tabs.Content value="AUTOMATIC">
    <NumberInput name="settings.max_parallel_calls" label="Máx. chamadas em paralelo (opcional)" min={1} />
    <NumberInput name="settings.wrapup_time_seconds" label="Wrap-up (s)" min={0} max={300} />
    {/* sem fila/URA/agressividade; agentes são definidos na seção de agentes da campanha */}
  </Tabs.Content>

  <Tabs.Content value="URA">
    <Select name="settings.type_config.ivr_id" label="URA (IVR)" options={ivrOptions} placeholder="Selecione a URA" />
    <NumberInput name="settings.max_parallel_calls" label="Máx. chamadas simultâneas" min={1} />
    <Switch name="settings.type_config.require_agents" label="Exigir agentes disponíveis" />
    {requireAgents && (
      <NumberInput name="settings.min_available_agents" label="Mínimo de agentes disponíveis" min={0} />
    )}
    {/* Avançado (opcional) */}
    <Input name="settings.type_config.trunk_prefix" label="Prefixo de tronco (avançado)" />
    <Input name="settings.type_config.did" label="DID (avançado, default do sistema)" />
  </Tabs.Content>
</Tabs>
```
(onde `const requireAgents = watch("settings.type_config.require_agents")` e `const { data: ivrOptions = [] } = useIvrOptions()`.)

- [ ] **Step 4:** Manter a seção **comum** (tentativas, retry, timeout, prioridades, `is_enabled`) FORA das abas (sempre visível), abaixo do bloco de abas. Não duplicar esses campos nas abas.

- [ ] **Step 5:** Garantir que o Select da URA funciona dentro do Dialog (se usar Popover/MultiSelect, `modal={false}` conforme a regra do projeto). Seguir o padrão do `Select queue_name` que já roda no modal.

- [ ] **Step 6:** Build/typecheck. Run: `cd /Users/carlos/root/ezcall/versions/producao/v2/ez-call-frontend && npx tsc --noEmit 2>&1 | head -40`
Expected: sem erros. (Se o projeto tiver lint/`ds:update`, rodar conforme governança.)

- [ ] **Step 7: Checkpoint.** UI pronta — validação visual fica no plano de testes consolidado.

---

## Self-Review (autor)

**Spec coverage (visão §7):** tipo em abas ✅ (Task 4); fila só no Preditivo ✅ (Task 3 superRefine + Task 4 layout); dropdown URA do `/dialer/ivrs/list` ✅ (Tasks 2/4); campos condicionais por tipo ✅ (matriz + Task 4); Zod discriminado + `type_config` ✅ (Tasks 1/3); agentes fora do modal ✅ (não há campo de agente); Lucide/sem emoji + componentes catalogados ✅ (Task 4, nota de governança).

**Placeholder scan:** contratos (types/zod/hook/api) com código completo. O JSX do form é estrutural-preciso (matriz + nomes de campos exatos casando os paths do Zod); o implementer aterra contra o `campaign-form.tsx` real (componente grande) seguindo o padrão existente — não é placeholder, é "siga o padrão catalogado com estes nomes/estrutura".

**Type/identifier consistency:** `DialerType` (3 tipos) usado em types/zod/form; `settings.type_config.{ivr_id,trunk_prefix,did,require_agents}` mesmos paths no Zod e no form; `useIvrOptions`/`listIvrOptions` casam; `dialer_type` é o discriminador no Zod e o valor das abas.

## Nota de integração com o backend
- O payload enviado (`settings.type_config`) casa com a coluna JSON `dialer_campaign_settings.type_config` (Fase 1) e é lido pelas strategies (3b/3c) via `campaign.config.typeConfig`. **Atenção:** o backend PHP (`DialerCampaignController`) precisa aceitar/persistir `settings.type_config` e o novo enum — **verificar no plano de testes** (se o create/update PHP ignora `type_config`, é um ajuste no controller PHP, fora desta fase de frontend).
