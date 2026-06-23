# Tabulação que dispensa campos obrigatórios — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Adicionar uma flag `skip_required_fields` à tabulação (disposition) do discador que, quando ligada, permite ao operador salvar a tabulação sem preencher os campos obrigatórios da campanha.

**Architecture:** Flag booleana ortogonal (ao lado de `is_recyclable`) configurada no modal admin da tabulação e consumida no modal de tabular do operador. Enforcement real no backend PHP (`DialerTabulationController::save`); UX no front (relaxa o prop `required`). Sem mudar outcome/status do lead.

**Tech Stack:** ez-call-dialer (migration SQL via umzug), ez-call-api (PHP 7.4, Slim 4 + Eloquent), ez-call-frontend (Next.js 14, TypeScript, react-hook-form + Zod).

**Spec:** [`docs/superpowers/specs/2026-06-09-dialer-disposition-skip-required-fields-design.md`](../specs/2026-06-09-dialer-disposition-skip-required-fields-design.md)

**Convenções de ambiente (importantes):**
- `ez-call-api` roda em container PHP 7.4; após editar `.php` rode `docker restart ez-call-api` antes de testar (OPcache do built-in server).
- `ez-call-dialer` aplica migrations no boot (umzug, glob `*.sql`, sem `.down.sql`); restart do serviço aplica a nova migration.
- `ez-call-dialer` **não é repositório git** — não há `git commit` para a migration. `ez-call-api` e `ez-call-frontend` **são** repos git separados.
- Nada de sintaxe PHP 8.x em `ez-call-api` (container é 7.4).

---

## File Structure

| Arquivo | Ação | Responsabilidade |
|---|---|---|
| `ez-call-dialer/migrations/0012-disposition-skip-required-fields.sql` | Create | Adiciona a coluna no banco |
| `ez-call-api/App/Model/Dialer/DialerCampaignDisposition.php` | Modify | `$fillable` + `$casts` da flag |
| `ez-call-api/App/Controller/DialerCampaignDispositionController.php` | Modify | `$flags` (CRUD admin aceita a flag) |
| `ez-call-api/App/Controller/DialerTabulationController.php` | Modify | GET serializa a flag + POST faz o bypass |
| `ez-call-frontend/src/types/dialer.ts` | Modify | `Disposition` + `TabulationDisposition` ganham a flag |
| `ez-call-frontend/src/modules/dialer/campaign-detail/disposition-validation.ts` | Modify | Zod schema + defaults |
| `ez-call-frontend/src/modules/dialer/campaign-detail/disposition-form.tsx` | Modify | `<Switch>` no form admin |
| `ez-call-frontend/src/modules/dialer/campaign-detail/disposition-dialog.tsx` | Modify | default do form em modo edit |
| `ez-call-frontend/src/modules/operator/tabulation-modal.tsx` | Modify | passa `skipRequired` aos campos |
| `ez-call-frontend/src/modules/operator/tabulation-fields.tsx` | Modify | relaxa `required` quando `skipRequired` |

---

## Task 1: Migration — coluna `skip_required_fields`

**Files:**
- Create: `ez-call-dialer/migrations/0012-disposition-skip-required-fields.sql`

- [ ] **Step 1: Criar o arquivo de migration**

Conteúdo exato (espelha o formato de `0010-dialer-recycling.sql` — DDL plana, sem `.down.sql`):

```sql
-- Flag de tabulação que dispensa o preenchimento dos campos obrigatórios da campanha.
-- Caso de uso: "Agendamento" — se o operador agendou, é porque não colheu os dados;
-- então permite salvar a tabulação com o formulário vazio.
-- Sem .down.sql (migrator faz glob; down viraria fantasma).
-- Reversão manual: ALTER TABLE dialer_campaign_dispositions DROP COLUMN skip_required_fields;

ALTER TABLE dialer_campaign_dispositions
  ADD COLUMN skip_required_fields TINYINT(1) NOT NULL DEFAULT 0 AFTER is_recyclable;
```

- [ ] **Step 2: Aplicar a migration (restart do dialer)**

A migration roda no boot do serviço (umzug). Se o dialer roda em container:

Run: `docker restart ez-call-dialer && sleep 4 && docker logs --tail 30 ez-call-dialer`
Expected: log de migration aplicada (umzug) sem erro; serviço sobe (`pronto`).

> Se o dialer roda local (`npm run dev:local`): Ctrl-C e `npm run dev:local` de novo (nodemon não reinicia por `.sql`).

- [ ] **Step 3: Verificar a coluna no banco**

Run:
```bash
docker exec ez-call-mysql sh -lc 'mysql -uroot -p"$MYSQL_ROOT_PASSWORD" ezcall -e "SHOW COLUMNS FROM dialer_campaign_dispositions LIKE '\''skip_required_fields'\'';"'
```
Expected: 1 linha — `skip_required_fields | tinyint(1) | NO | | 0 |`.

- [ ] **Step 4: (sem commit — dialer não é repo git)**

Nada a commitar aqui. A migration fica versionada manualmente junto do serviço.

---

## Task 2: Backend — model + CRUD admin aceitam a flag

**Files:**
- Modify: `ez-call-api/App/Model/Dialer/DialerCampaignDisposition.php`
- Modify: `ez-call-api/App/Controller/DialerCampaignDispositionController.php:21`

- [ ] **Step 1: Adicionar a flag ao `$fillable` do model**

Em `DialerCampaignDisposition.php`, no array `$fillable`, adicionar `'skip_required_fields'` logo após `'blocks_phone'`:

```php
  protected $fillable = [
    'campaign_id',
    'name',
    'slug',
    'is_success',
    'is_final',
    'requires_callback',
    'is_recyclable',
    'blocks_lead',
    'blocks_phone',
    'skip_required_fields',
    'status',
    'display_order',
  ];
```

- [ ] **Step 2: Adicionar a flag ao `$casts` do model**

No mesmo arquivo, no array `$casts`, adicionar o cast booleano após `'blocks_phone'`:

```php
  protected $casts = [
    'campaign_id'          => 'integer',
    'is_success'           => 'boolean',
    'is_final'             => 'boolean',
    'requires_callback'    => 'boolean',
    'is_recyclable'        => 'boolean',
    'blocks_lead'          => 'boolean',
    'blocks_phone'         => 'boolean',
    'skip_required_fields' => 'boolean',
    'display_order'        => 'integer',
  ];
```

- [ ] **Step 3: Adicionar a flag ao `$flags` do controller**

Em `DialerCampaignDispositionController.php`, linha 21, incluir `'skip_required_fields'` no array `$flags` (o `buildAttributes()` processa create/update/bulk uniformemente):

```php
  /** Flags booleanas da disposition (default false). */
  private $flags = ['is_success', 'is_final', 'requires_callback', 'blocks_lead', 'blocks_phone', 'is_recyclable', 'skip_required_fields'];
```

- [ ] **Step 4: Lint dos arquivos PHP**

Run:
```bash
docker exec ez-call-api php -l App/Model/Dialer/DialerCampaignDisposition.php
docker exec ez-call-api php -l App/Controller/DialerCampaignDispositionController.php
```
Expected: `No syntax errors detected` nos dois.

- [ ] **Step 5: Restart do container (OPcache)**

Run: `docker restart ez-call-api && sleep 5`
Expected: container reinicia sem erro.

- [ ] **Step 6: Commit (repo ez-call-api)**

```bash
cd ez-call-api
git add App/Model/Dialer/DialerCampaignDisposition.php App/Controller/DialerCampaignDispositionController.php
git commit -m "feat(dialer): aceitar flag skip_required_fields no CRUD de tabulação"
```

---

## Task 3: Backend — GET serializa a flag + POST faz o bypass (gate real)

**Files:**
- Modify: `ez-call-api/App/Controller/DialerTabulationController.php:103` (GET `show`)
- Modify: `ez-call-api/App/Controller/DialerTabulationController.php:181-187` (POST `save`)

- [ ] **Step 1: Incluir a flag na whitelist de colunas do GET**

Em `DialerTabulationController::show`, a query das dispositions (linha ~100-103) seleciona uma whitelist explícita. Adicionar `'skip_required_fields'` ao array do `get([...])`:

```php
    $dispositions = DialerCampaignDisposition::where('campaign_id', $attempt->campaign_id)
      ->where('status', 'ACTIVE')
      ->orderBy('display_order')->orderBy('id')
      ->get(['id', 'name', 'is_success', 'is_final', 'requires_callback', 'blocks_lead', 'blocks_phone', 'skip_required_fields']);
```

> Sem esta linha, o operador nunca recebe a flag e o efeito não funciona (silenciosamente).

- [ ] **Step 2: Adicionar o bypass no loop de obrigatórios do POST**

Em `DialerTabulationController::save`, o loop de validação dos campos obrigatórios (linhas ~181-187). O `$disposition` já está carregado e validado (linha ~165). Adicionar `continue` quando a disposition dispensa obrigatórios:

```php
    // checa required (atributos reais: is_required_on_tabulation / field_label)
    foreach ($fieldsById as $id => $f) {
      if (!$f->is_required_on_tabulation) continue;
      if ($disposition->skip_required_fields) continue; // tabulação dispensa campos obrigatórios
      $val = $fieldValues[$id] ?? null;
      if ($val === null || $val === '') {
        return $this->err($response, 422, "Campo obrigatório não preenchido: '{$f->field_label}'");
      }
    }
```

- [ ] **Step 3: Lint do arquivo PHP**

Run: `docker exec ez-call-api php -l App/Controller/DialerTabulationController.php`
Expected: `No syntax errors detected`.

- [ ] **Step 4: Restart do container (OPcache)**

Run: `docker restart ez-call-api && sleep 5`
Expected: container reinicia sem erro.

- [ ] **Step 5: Smoke — GET expõe a flag**

Pré-requisito: ter um `attempt_id` de um attempt do agente logado (ou usar o painel). Caso tenha um token de agente e um attempt à mão:

Run (substituir `<TOKEN>` e `<ATTEMPT_ID>`):
```bash
curl -s "http://localhost:88/ezcall/api/painel-agentes/dialer/attempts/<ATTEMPT_ID>/tabulation" \
  -H "Authorization: Bearer <TOKEN>" | python3 -c "import sys,json;d=json.load(sys.stdin);print([{ 'id':x['id'],'skip':x.get('skip_required_fields') } for x in d.get('dispositions',[])])"
```
Expected: cada disposition do array traz a chave `skip_required_fields` (true/false). Se não houver attempt/token disponível, validar via UI na Task 6.

- [ ] **Step 6: Commit (repo ez-call-api)**

```bash
cd ez-call-api
git add App/Controller/DialerTabulationController.php
git commit -m "feat(dialer): tabulação com skip_required_fields dispensa campos obrigatórios"
```

---

## Task 4: Frontend admin — switch na config da tabulação

**Files:**
- Modify: `ez-call-frontend/src/types/dialer.ts:244-262` (`Disposition`)
- Modify: `ez-call-frontend/src/modules/dialer/campaign-detail/disposition-validation.ts`
- Modify: `ez-call-frontend/src/modules/dialer/campaign-detail/disposition-form.tsx`
- Modify: `ez-call-frontend/src/modules/dialer/campaign-detail/disposition-dialog.tsx:43-50`

- [ ] **Step 1: Adicionar a flag à interface `Disposition`**

Em `src/types/dialer.ts`, dentro da interface `Disposition`, após a linha de `is_recyclable`:

```ts
  /** Quando true, leads tabulados assim podem ser reciclados (rediscados) numa nova rodada. */
  is_recyclable?: boolean;
  /** Quando true, o operador pode salvar a tabulação sem preencher os campos obrigatórios da campanha. */
  skip_required_fields?: boolean;
```

- [ ] **Step 2: Adicionar a flag ao Zod schema + defaults**

Em `disposition-validation.ts`, dentro de `z.object({...})`, após `is_recyclable`:

```ts
  /**
   * Ortogonal ao outcome: leads tabulados assim podem ser reciclados
   * (rediscados) numa nova rodada. Não entra em `outcomeToFlags` — é passado
   * direto ao backend.
   */
  is_recyclable: z.boolean().default(false),
  /**
   * Ortogonal ao outcome: dispensa os campos obrigatórios da campanha no
   * modal do operador. Passado direto ao backend (fica em `rest`).
   */
  skip_required_fields: z.boolean().default(false),
});
```

E no objeto `dispositionDefaults`, adicionar:

```ts
export const dispositionDefaults: Partial<DispositionFormValues> = {
  name: "",
  description: "",
  outcome: "RETRY",
  is_recyclable: false,
  skip_required_fields: false,
};
```

- [ ] **Step 3: Adicionar o `<Switch>` ao form admin**

Em `disposition-form.tsx`, logo após o `<Switch name="is_recyclable" ... />` (antes de fechar `</Form>`):

```tsx
      <Switch
        name="is_recyclable"
        label="Reciclável"
        infoText="Leads tabulados assim podem ser reciclados (rediscados) numa nova rodada de reciclagem."
      />

      <Switch
        name="skip_required_fields"
        label="Dispensar campos obrigatórios"
        infoText="O operador pode salvar esta tabulação sem preencher os campos obrigatórios da campanha (ex.: Agendamento)."
      />
    </Form>
```

- [ ] **Step 4: Semear o default no modo edit (dialog)**

Em `disposition-dialog.tsx`, no objeto `formDefaults` (modo edit), adicionar a linha após `is_recyclable`:

```tsx
  const formDefaults = disposition
    ? {
        name: disposition.name,
        description: disposition.description ?? "",
        outcome: flagsToOutcome(disposition),
        is_recyclable: disposition.is_recyclable ?? false,
        skip_required_fields: disposition.skip_required_fields ?? false,
      }
    : undefined;
```

> Não é preciso mudar o `handleSubmit`: `const { outcome, ...rest } = data` já carrega `skip_required_fields` em `rest`, que vai direto ao backend (igual ao `is_recyclable`).

- [ ] **Step 5: TypeScript limpo (gate obrigatório)**

Run: `cd ez-call-frontend && npx tsc --noEmit`
Expected: sem erros.

- [ ] **Step 6: Lint**

Run: `cd ez-call-frontend && npx eslint src/modules/dialer/campaign-detail/disposition-form.tsx src/modules/dialer/campaign-detail/disposition-dialog.tsx src/modules/dialer/campaign-detail/disposition-validation.ts src/types/dialer.ts`
Expected: sem erros.

- [ ] **Step 7: Commit (repo ez-call-frontend)**

```bash
cd ez-call-frontend
git add src/types/dialer.ts src/modules/dialer/campaign-detail/disposition-validation.ts src/modules/dialer/campaign-detail/disposition-form.tsx src/modules/dialer/campaign-detail/disposition-dialog.tsx
git commit -m "feat(dialer): switch 'Dispensar campos obrigatórios' na config da tabulação"
```

---

## Task 5: Frontend operador — relaxar `required` quando a tabulação dispensa

**Files:**
- Modify: `ez-call-frontend/src/types/dialer.ts:648-656` (`TabulationDisposition`)
- Modify: `ez-call-frontend/src/modules/operator/tabulation-fields.tsx`
- Modify: `ez-call-frontend/src/modules/operator/tabulation-modal.tsx`

- [ ] **Step 1: Adicionar a flag à interface `TabulationDisposition`**

Em `src/types/dialer.ts`, dentro de `TabulationDisposition`, após `blocks_phone`:

```ts
export interface TabulationDisposition {
  id: number;
  name: string;
  is_success: boolean;
  is_final: boolean;
  requires_callback: boolean;
  blocks_lead: boolean;
  blocks_phone: boolean;
  /** Quando true, o modal não exige os campos obrigatórios da campanha. */
  skip_required_fields?: boolean;
}
```

- [ ] **Step 2: `TabulationFieldControl` aceita `skipRequired` e relaxa o `required`**

Em `tabulation-fields.tsx`, alterar a assinatura e o `common`:

```tsx
export function TabulationFieldControl({
  field,
  skipRequired = false,
}: {
  field: TabulationField;
  skipRequired?: boolean;
}) {
  if (!field.visible) return null;

  const name = `field_${field.id}`;
  const common = {
    name,
    label: field.label,
    required: skipRequired ? false : field.required,
    disabled: !field.editable,
  } as const;
```

(O resto do `switch` permanece igual.)

- [ ] **Step 3: Modal resolve `skipRequired` e repassa aos campos**

Em `tabulation-modal.tsx`, dentro de `TabulationFormBody`, logo após a linha `const showCallback = !!selected?.requires_callback;` adicionar:

```tsx
  const showCallback = !!selected?.requires_callback;
  const skipRequired = !!selected?.skip_required_fields;
```

E no map dos campos (onde hoje está `<TabulationFieldControl field={f} />`), passar o prop:

```tsx
                <TabulationFieldControl field={f} skipRequired={skipRequired} />
```

- [ ] **Step 4: TypeScript limpo (gate obrigatório)**

Run: `cd ez-call-frontend && npx tsc --noEmit`
Expected: sem erros.

- [ ] **Step 5: Lint**

Run: `cd ez-call-frontend && npx eslint src/types/dialer.ts src/modules/operator/tabulation-fields.tsx src/modules/operator/tabulation-modal.tsx`
Expected: sem erros.

- [ ] **Step 6: Commit (repo ez-call-frontend)**

```bash
cd ez-call-frontend
git add src/types/dialer.ts src/modules/operator/tabulation-fields.tsx src/modules/operator/tabulation-modal.tsx
git commit -m "feat(dialer): modal do operador dispensa obrigatórios quando a tabulação tem skip_required_fields"
```

---

## Task 6: Verificação fim-a-fim (manual, via UI)

> Requer o stack dev de pé (`./docker-compose-dev.sh up -d` + front em `localhost:3000`, acessado via `localhost:88`) e o dialer rodando. Live E2E é "pendente do Docker" se o ambiente não estiver disponível — neste caso, registrar como pendente (padrão do repo).

- [ ] **Step 1: Admin liga o switch numa tabulação**

Numa campanha do discador, criar/editar uma tabulação (ex.: "Agendamento") e ligar **"Dispensar campos obrigatórios"**. Salvar.
Expected: salva sem erro; reabrir a tabulação mostra o switch ligado (default persistido).

- [ ] **Step 2: Confirmar persistência no banco**

Run:
```bash
docker exec ez-call-mysql sh -lc 'mysql -uroot -p"$MYSQL_ROOT_PASSWORD" ezcall -e "SELECT id,name,skip_required_fields FROM dialer_campaign_dispositions WHERE skip_required_fields=1;"'
```
Expected: a tabulação editada aparece com `skip_required_fields=1`.

- [ ] **Step 3: Operador tabula com formulário vazio usando a tabulação dispensada**

No painel do operador, ao tabular uma chamada da campanha (com pelo menos 1 campo obrigatório), selecionar a tabulação "Agendamento", deixar o(s) campo(s) obrigatório(s) vazio(s) e clicar "Tabular".
Expected: salva com sucesso (toast "Tabulação registrada — agente liberado"); sem asterisco/erro de obrigatório.

- [ ] **Step 4: Regressão — tabulação normal continua exigindo**

Repetir tabulando com uma tabulação SEM a flag e campo obrigatório vazio.
Expected: bloqueia / 422 ("Campo obrigatório não preenchido: ..."), igual ao comportamento atual.

- [ ] **Step 5: Registrar resultado**

Se todos os passos passarem: feature validada. Caso o ambiente Docker não esteja disponível, anotar "E2E ao vivo pendente do Docker" (consistente com o repo) — os gates de código (php -l, tsc, eslint) já passaram nas tasks anteriores.

---

## Self-Review (cobertura da spec)

- **Flag `skip_required_fields` (DB, default 0):** Task 1. ✅
- **Model `$fillable`/`$casts`:** Task 2 (steps 1-2). ✅
- **CRUD admin (`$flags`):** Task 2 (step 3). ✅
- **GET serializa a flag (whitelist linha 103):** Task 3 (step 1). ✅
- **POST bypass (gate real, linhas 181-187):** Task 3 (step 2). ✅
- **Front admin: tipo + Zod + Switch + dialog default:** Task 4. ✅
- **Front operador: tipo + relaxar `required`:** Task 5. ✅
- **Comportamento (agendamento salva vazio; normal bloqueia; existentes intactas):** Task 6 (steps 3-4) + default 0 na Task 1. ✅
- **Não-objetivos (sem toggle por chamada; sem mudar outcome; sem regra por-campo):** respeitado — nenhuma task altera outcome/status nem adiciona granularidade por campo. ✅

Consistência de nomes: `skip_required_fields` usado idêntico em SQL, PHP (`$fillable`/`$casts`/`$flags`/`->get([...])`/`$disposition->skip_required_fields`), TS (`Disposition`, `TabulationDisposition`), Zod e o prop `skipRequired` (camelCase só no nível de prop do componente). ✅
