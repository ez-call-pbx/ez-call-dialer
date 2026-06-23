# Tabulação que dispensa campos obrigatórios — design

> Data: 2026-06-09 · Domínio: Discador (dialer) · Serviços: ez-call-dialer (migration), ez-call-api (PHP), ez-call-frontend (Next.js)

## Problema

Hoje, ao tabular uma chamada no painel do operador, os campos da campanha marcados como
`is_required_on_tabulation` são **obrigatórios** — o backend devolve `422` se algum vier vazio.

Há tabulações em que isso não faz sentido. Exemplo canônico: **"Agendamento"**. Se o operador
agendou um retorno, foi justamente porque **não** conseguiu colher os dados da campanha naquele
momento. Forçar o preenchimento dos obrigatórios trava a tabulação legítima.

Queremos uma forma de marcar **certas tabulações** como "dispensam os campos obrigatórios", de modo
que o operador que escolher aquela tabulação possa **salvar com o formulário vazio**.

## Decisão de produto (confirmada)

- O switch é **propriedade da tabulação**, configurado pelo **admin** no modal de
  criar/editar tabulação (não é um toggle por chamada que o operador liga). Igual em forma ao
  `is_recyclable`.
- O **efeito** acontece no **modal do painel do operador** (`tabulation-modal.tsx`, "Tabular chamada"):
  quando o operador seleciona uma tabulação com a flag ligada, o modal **deixa de exigir** os
  campos obrigatórios da campanha e o backend **não** retorna o 422.

## Flag

| Aspecto | Valor |
|---|---|
| Coluna / campo (DB, model, API, JSON) | `skip_required_fields` |
| Tipo | `TINYINT(1)` / `boolean`, default `0` / `false` |
| Rótulo no admin (PT-BR) | **"Dispensar campos obrigatórios"** |
| Texto de ajuda (infoText) | "Operador pode tabular sem preencher os campos obrigatórios da campanha (ex.: Agendamento)." |
| Escopo do bypass | Apenas os campos `is_required_on_tabulation` da campanha. **Não** altera lead/callback (já opcionais) nem o desfecho (outcome) da chamada. |

É uma flag **ortogonal** — fica ao lado de `is_recyclable`, **fora** do mapeamento de `outcome`
(success/final/callback/block…). Não governa transição de status do lead.

## Arquitetura: onde se configura × onde faz efeito

```text
ADMIN (config)                                  OPERADOR (efeito)
─────────────────                               ────────────────────
disposition-form.tsx                            tabulation-modal.tsx
  <Switch skip_required_fields>                   seleciona disposition
        │                                                 │
        ▼ PUT/POST                                        │ lê dispositions[].skip_required_fields
DialerCampaignDispositionController                       ▼
  $flags += skip_required_fields                  TabulationFieldControl
        │                                           required = skip ? false : field.required
        ▼                                                 │
dialer_campaign_dispositions.skip_required_fields ────────┘ (mesma fonte)
        │                                                 ▼ POST tabulation
        └──────────────────────────────────────► DialerTabulationController::save
                                                    if ($disposition->skip_required_fields) continue;  ← gate real
```

A flag trafega do banco até o operador via o **GET** que monta a tela de tabulação
(`DialerTabulationController::show`), cuja whitelist de colunas precisa incluí-la.

## Mudanças por camada

### 1. Migration (ez-call-dialer)

Nova migration sequencial **`0012-add-skip-required-fields-to-dispositions.sql`** (a última hoje é
`0011-drop-settings-is-enabled.sql`):

```sql
ALTER TABLE dialer_campaign_dispositions
  ADD COLUMN skip_required_fields TINYINT(1) NOT NULL DEFAULT 0 AFTER is_recyclable;
```

Linhas existentes mantêm o comportamento atual (default `0`). Confirmar o runner de migrations do
dialer pega o novo arquivo numerado (mesmo mecanismo que aplicou 0010/0011).

### 2. Model (ez-call-api) — `App/Model/Dialer/DialerCampaignDisposition.php`

- `$fillable`: adicionar `'skip_required_fields'`.
- `$casts`: adicionar `'skip_required_fields' => 'boolean'`.

### 3. CRUD admin (ez-call-api) — `App/Controller/DialerCampaignDispositionController.php`

- Adicionar `'skip_required_fields'` ao array `$flags` (linha ~21). O `buildAttributes()` já trata
  create/update/bulk uniformemente — nenhuma outra mudança no controller.

### 4. Tela de tabulação (ez-call-api) — `App/Controller/DialerTabulationController.php`

**GET `show` (serialização para o operador), linha ~103:** incluir a coluna na whitelist:

```php
->get(['id', 'name', 'is_success', 'is_final', 'requires_callback',
       'blocks_lead', 'blocks_phone', 'skip_required_fields']);
```

**POST `save` (gate real), loop de obrigatórios linhas ~181-187:** `$disposition` já está carregado
(linha 165). Adicionar o bypass antes da checagem de vazio:

```php
foreach ($fieldsById as $id => $f) {
    if (!$f->is_required_on_tabulation) continue;
    if ($disposition->skip_required_fields) continue;   // NOVO: tabulação dispensa obrigatórios
    $val = $fieldValues[$id] ?? null;
    if ($val === null || $val === '') {
        return $this->err($response, 422, "Campo obrigatório não preenchido: '{$f->field_label}'");
    }
}
```

> Runtime PHP 7.4 (container) — `continue;` + acesso a propriedade são seguros; sem sintaxe 8.x.

### 5. Frontend admin (clone do `is_recyclable`)

- **Tipo** `Disposition` (`src/types/dialer.ts`): `skip_required_fields?: boolean;`.
- **Zod** (`src/modules/dialer/campaign-detail/disposition-validation.ts`):
  `skip_required_fields: z.boolean().default(false)`.
- **Form** (`src/modules/dialer/campaign-detail/disposition-form.tsx`): novo `<Switch
  name="skip_required_fields" label="Dispensar campos obrigatórios" infoText="…">` ao lado do switch
  de reciclável.
- **Dialog** (`src/modules/dialer/campaign-detail/disposition-dialog.tsx`): semear default a partir
  da disposition carregada (`skip_required_fields: disposition.skip_required_fields ?? false`); a
  flag trafega no `rest` do payload para o backend, igual ao `is_recyclable`.

### 6. Frontend operador (efeito) — relaxar `required`, sem schema Zod

O modal do operador **não tem schema Zod** — a obrigatoriedade vem do prop `required` de cada campo.

- **Tipo** `TabulationDisposition` (`src/types/dialer.ts`): `skip_required_fields?: boolean;`.
- **`tabulation-modal.tsx`**: o modal já observa `dispositionId`. Resolver a disposition selecionada
  e derivar `const skipRequired = selectedDisposition?.skip_required_fields ?? false;`. Passar isso
  para os campos dinâmicos.
- **`tabulation-fields.tsx`** (`TabulationFieldControl`): aceitar `skipRequired` e aplicar
  `required={skipRequired ? false : field.required}` (e não mostrar asterisco/obrigatoriedade).
  Trocar para uma disposition normal reativamente re-aplica a obrigatoriedade.

## Comportamento esperado

1. Admin marca a tabulação "Agendamento" com "Dispensar campos obrigatórios". → grava
   `skip_required_fields=1`.
2. Operador atende, abre o modal, seleciona "Agendamento". → os campos obrigatórios deixam de
   bloquear; pode salvar vazio. POST retorna 200.
3. Operador seleciona uma tabulação normal. → obrigatórios voltam a valer; vazio → 422 (igual hoje).
4. Disposições já existentes (sem a flag) → comportamento idêntico ao atual.

## Não-objetivos (YAGNI)

- Não é toggle por chamada do operador.
- Não muda o outcome/transição de status do lead.
- Não torna campos opcionais "obrigatórios"; só **relaxa** os já obrigatórios.
- Não há regra por campo ("dispensa só o campo X") — é tudo-ou-nada por tabulação.

## Testes / validação

- **Backend:** com disposition `skip_required_fields=1`, POST com obrigatório vazio → 200; com
  disposition normal, obrigatório vazio → 422 (regressão).
- **Frontend:** admin cria "Agendamento" com switch ligado; operador tabula deixando obrigatório
  vazio → salva; tabulação normal continua bloqueando.
- **E2E ao vivo (Docker):** pendente do ambiente, como de praxe neste repo.

## Riscos / atenção

- **Whitelist do GET (linha 103)** é fácil de esquecer — sem incluir a coluna, o front nunca
  recebe a flag e o efeito "não funciona" silenciosamente.
- **Cache de dispositions no front** (endpoint `dispositions`) — se houver cache, garantir que o
  novo campo apareça (limpar/validar após deploy).
- **PHP 7.4** no container — não introduzir sintaxe 8.x ao editar os controllers.
- **Migration** precisa rodar antes do código que lê a coluna; em prod, garantir ordem de deploy.
```