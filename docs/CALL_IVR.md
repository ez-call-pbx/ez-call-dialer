# Chamada para URA/IVR (`callIvr` / `POST /call/ivr`)

> Origina uma chamada de **saída** para um número externo e, quando a pessoa atende, **cai numa URA/IVR** (mensagem automatizada / menu). Padrão "URA ativa / voice broadcast".
>
> Validado em produção em 2026-05-30/06-01. Código: [`src/services/CallOriginatorService.js`](../src/services/CallOriginatorService.js) (`callIvr`) + [`src/http/routes/call.js`](../src/http/routes/call.js). Histórico de design: [`docs/superpowers/specs/2026-05-30-call-ivr-design.md`](superpowers/specs/2026-05-30-call-ivr-design.md).

## Para que serve

Discar um número e entregar a ele uma URA — confirmação automática, recado, menu de opções (DTMF), pesquisa, etc. É o **terceiro tipo de Originate** do dialer, irmão de `callQueue` (saída → fila) e `callExtension` (ramal → número). A URA em si é lógica de **dialplan** no Asterisk; o dialer só dispara a ligação e a "joga" no contexto da URA.

## Endpoint

```
POST /call/ivr
{
  "number":      "34991922846",   // obrigatório — número externo (sem prefixo de operadora)
  "trunkPrefix": "55360120",      // prefixo de operadora (ver "trunkPrefix" abaixo)
  "trunk":       "SIP/TARIFADOR", // opcional (default SIP/TARIFADOR)
  "ivrContext":  "ivr-1",         // opcional (default ivr-1) — contexto da URA no dialplan
  "ivrExten":    "s",             // opcional (default s)
  "did":         "32187099",      // opcional — carimba a coluna `did` do CDR (ver "did" abaixo)
  "callerId":    "...",           // opcional — override completo do CallerID
  "timeoutMs":   30000            // opcional (default 30000)
}
```

Resposta padrão: `{ success, message, result: { actionId, response, reason, uniqueid } }`.

## Como o request vira chamada no Asterisk

```
Action: Originate
Channel:  <trunk>/<trunkPrefix><number>     ex.: SIP/TARIFADOR/5536012034991922846
Context:  <ivrContext>                       ex.: ivr-1
Exten:    <ivrExten>                          ex.: s
Priority: 1
CallerId: <callerId | "<number> <number>">
Variable: CDR(did)=<did>                      (só quando há valor)
Timeout:  <timeoutMs>
```

O canal único (`SIP/TARIFADOR/...`) disca o número; quando atende, **esse mesmo canal** executa `ivr-1,s,1` (a URA, ex.: `Background(custom/URA-teste)`).

## As 3 decisões que fazem isso funcionar (e os porquês)

### 1. Tronco DIRETO (1 CDR), não `Local/<n>@EZSOFT` (2 CDRs)

Um canal `Local/<n>@EZSOFT` nasce com **duas pernas** (`;1` na URA + `;2` discando o tronco) → o Asterisk grava **um CDR por perna** = 2 registros confusos ("um de saída" + "um da URA"). O canal **direto no tronco** é **um canal só → um único CDR**.

> Trade-off: o tronco direto pula o roteamento do dialplan — daí a necessidade do `trunkPrefix` (próximo item).

### 2. `trunkPrefix` — obrigatório para a ligada TOCAR de verdade

Discar o tronco direto pula o roteamento `EZSOFT → encaminhamento-local`, que é quem **prepende o prefixo de operadora** exigido para a chamada completar. **Sem o prefixo correto, a operadora dá um "atendimento falso"** (CDR `ANSWERED`, mas o telefone não toca) e a URA toca para o vazio.

O prefixo **varia por tipo de número** (descoberto em `asterisk -rx "dialplan show encaminhamento-local"`):

| Tipo de número | Padrão no dialplan | Prefixo |
|---|---|---|
| Celular local (DDD 34) | `_349XXXXXXXX` | `55360120` |
| Fixo local (DDD 34) | `_34[2-6]XXXXXXX` | `505003` |
| Outros DDDs | caem em `encaminhamento-ddd` | regras próprias |

O prefixo entra **só no canal discado**; o CallerID continua o número real, então `cdr.src` fica limpo (número real, não `<prefixo><number>`).

### 3. `did` — paridade de relatório com chamadas inbound

Chamada de URA é **saída** → não tem "DID de entrada", e a coluna `did` do CDR fica vazia (≠ chamada que ENTRA pelo número da empresa, ex.: `32187099`, onde a rota de entrada preenche o `did`). Para igualar nos relatórios, carimba-se um DID via `Variable: CDR(did)=<valor>`.

- Fonte do valor: param `did` no body (override pontual) → senão env **`DIALER_DEFAULT_DID`** → senão **não carimba** (no-op).
- O `did` entra **só como variável** — não afeta `cdr.src`.
- Cai na **perna raiz** do CDR (a linha com `src` = número externo). A perna do agente fica vazia — **igual a uma chamada inbound real** (validado lado a lado).
- **Escopo atual: só `callIvr`.** Em `callQueue` (canal `Local` de 2 pernas) não foi aplicado — setar `CDR(did)` ali pode não cair na perna certa; estender exige validação (possível `__FROM_DID`).

## Diagnóstico rápido pelo CDR

`duration − billsec` = **tempo de toque** antes do atendimento:

| `duration`/`billsec` | Leitura |
|---|---|
| iguais (~0s de toque) | **atendimento falso** — não tocou (provável `trunkPrefix` errado/ausente) |
| `duration` > `billsec` (ex.: 8/3 = ~5s) | **tocou de verdade**, atendeu, URA rodou |

## Diferenças vs `/call/queue`

- **Não** usa marcador `DISC_*` — o CallerID `"<number> <number>"` deixa `cdr.src` com o número real (a chamada aparece como saída normal, decisão de produto).
- **Não** registra no `CallTracker` — ⚠️ **vale só para este endpoint HTTP `/call/ivr` manual** (chamada avulsa, sem campanha). A **URA via pipeline (campanha) REGISTRA** no `CallTracker` e roda o ciclo de vida (atendeu via **`Newstate=Up`** → `Hangup` → `COMPLETED`; sem Up → `NO_ANSWER` → retry). Ver [`docs/superpowers/specs/2026-06-03-ura-call-lifecycle-design.md`](superpowers/specs/2026-06-03-ura-call-lifecycle-design.md).

## Como testar

```bash
# Opção A — via env (set once): DIALER_DEFAULT_DID=32187099 no .env do dialer, reinicia, e:
curl -s -X POST http://localhost:3030/call/ivr -H "Content-Type: application/json" \
  -d '{"number":"34991922846","trunkPrefix":"55360120"}' | jq

# Opção B — tudo no body (sem reiniciar):
curl -s -X POST http://localhost:3030/call/ivr -H "Content-Type: application/json" \
  -d '{"number":"34991922846","trunkPrefix":"55360120","did":"32187099"}' | jq
```

Conferir no `asteriskcdrdb` (cliente mysql **dentro** do container `ez-call-mysql`):
```sql
SELECT src, dst, dcontext, channel, did, duration, billsec, disposition
FROM cdr WHERE dcontext='ivr-1' AND dst='s' ORDER BY calldate DESC LIMIT 3;
```
Esperado: **1 linha**, `src`=número real, `dcontext=ivr-1`, `dst=s`, `did`=valor carimbado, `duration`>`billsec` (tocou).

> O log do dialer imprime `callIvr: ... did=<valor> ...` por chamada — se vier `did=-`, a env `DIALER_DEFAULT_DID` não foi carregada (reinicie o serviço).

## Resultados validados ao vivo

- **URA (06-01):** `duration=8/billsec=3` (~5s de toque) → tocou, atendeu, `Background(custom/URA-teste)` rodou. 1 CDR, `src=34991922846`, `dcontext=ivr-1`, `dst=s`.
- **`did`:** `CDR(did)=32187099` gravado na perna raiz, **paridade total com uma chamada inbound de referência** (perna do agente vazia nos dois).

## Limitações conhecidas / evolução futura

- **Multi-DDD:** `trunkPrefix` é informado por quem chama. Para campanhas com números de vários DDDs, replicar a tabela de prefixos da operadora no Node **não escala**. Evolução: contexto de dialplan dedicado `[dialer-ura-out]` (com `Set(CDR(disable)=1)` + `Goto(encaminhamento-local,${EXTEN},1)`) que formata sozinho qualquer número e cai na URA — fonte única de verdade no dialplan. Custo: edição no `extensions_custom.conf` + validar nº de CDRs com canal Local.
  - **Stopgap em vigor (2026-06-03):** enquanto o `[dialer-ura-out]` não existe, o `trunk_prefix` é **obrigatório por campanha URA** (1 prefixo/campanha → só serve a números de 1 DDD/tipo). Enforçado no `ez-call-api` ao salvar (422), ao ativar (`status()`→ACTIVE bloqueado) e em runtime (`DialerPipeline` não disca URA sem prefixo). Ver `docs/superpowers/specs/2026-06-03-ura-call-lifecycle-design.md`.
- **`did` em `callQueue`:** não aplicado (canal Local de 2 pernas). Precisaria validar em qual perna cai (possível `__FROM_DID` herdável).
- **AMD (detecção de secretária eletrônica):** não implementado — a URA toca para quem/o que atender.

## Variável de ambiente

| Variável | Default | Para que |
|---|---|---|
| `DIALER_DEFAULT_DID` | — (não-setado) | DID carimbado nas chamadas de URA via `Variable: CDR(did)=<valor>`. Vazio = não carimba |
