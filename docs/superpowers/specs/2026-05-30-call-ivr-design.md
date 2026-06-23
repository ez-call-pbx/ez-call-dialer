# Design — `callIvr`: originar chamada externa para URA/IVR

> **Data:** 2026-05-30
> **Serviço:** `ez-call-dialer`
> **Status:** aprovado (aguardando review do spec antes do plano de implementação)

## Problema

O `ez-call-dialer` hoje expõe dois "shapes" de Originate via AMI, ambos centralizados em
`CallOriginatorService`:

- `callExtension` — toca o ramal do operador (`SIP/<ext>`) e, ao atender, disca `<number>`.
- `callQueue` — disca o externo via `Local/<number>@EZSOFT` e, ao atender, joga numa fila.

Falta um **terceiro tipo de chamada**: discar um número externo e, quando a pessoa atende,
**cair numa URA/IVR** (mensagem automatizada / menu). É o padrão "URA ativa / voice broadcast".

Um teste manual já foi validado em produção (CDR real abaixo), o que fixa o endereço da URA
e o comportamento esperado:

```
id=13932  calldate=2026-05-30 10:15:28
clid="34991922846" <34991922846>  src=34991922846  dst=s
dcontext=ivr-1  channel=SIP/TARIFADOR-00000d42
lastapp=BackGround  lastdata=custom/URA-teste
duration=3  billsec=3  disposition=ANSWERED
uniqueid=1780146928.37947  linkedid=1780146928.37947
```

Leitura do CDR:
- A URA vive no contexto **`ivr-1`**, iniciada no exten **`s`** → alvo `ivr-1,s,1`.
- O externo saiu pelo tronco **TARIFADOR** (o mesmo que o roteamento `EZSOFT` usa).
- A URA é um `Background(custom/URA-teste)` — confirma que a chamada chegou à URA e tocou áudio.
- `src` ficou com o **número real** (sem marcador `DISC_*`).

## Decisões (todas confirmadas com o usuário)

| # | Decisão | Valor escolhido | Por quê |
|---|---|---|---|
| 1 | Direção da chamada | Disca o externo → externo atende → cai na URA | Padrão "URA ativa" |
| 2 | Endereço da URA | `Context: ivr-1`, `Exten: s`, `Priority: 1` (configuráveis) | Lido do CDR de teste validado |
| 3 | CallerID / `cdr.src` | `"<number> <number>"` → `src` = número real (sem marcador) | Igual ao teste validado; aparece como saída normal, não como discador |
| 4 | Forma do canal externo | `Local/<number>@EZSOFT` | Reusa o roteamento de saída do `callQueue`; **não** hardcoda o nome do tronco; consistente com o resto do dialer |

## Contrato AMI (confirmado na doc oficial)

Fonte: <https://docs.asterisk.org/Latest_API/API_Documentation/AMI_Actions/Originate/>

- `Exten` exige **`Context` e `Priority` juntos** — o trio roteia a chamada atendida **pelo dialplan**,
  executando `ivr-1,s,1` e seu `Background()`. (A alternativa `Application`/`Data` ignora o dialplan
  e não serve aqui, pois a URA *é* lógica de dialplan.)
- `Timeout` = "quanto esperar a chamada ser atendida (ms)".
- `CallerID` = "Caller ID a setar no canal de saída" — o Asterisk parseia `"name <number>"`;
  o `number` é o que vai pro `cdr.src`. Por isso `"<number> <number>"` resulta em `src = number`.
- `Async: true` (já default no `AmiClient.originate`) permite Originates concorrentes correlacionados
  por `ActionID`.

## Solução

### 1. Novo método `CallOriginatorService.callIvr(...)`

Assinatura:

```js
callIvr({
  number,                 // obrigatório — número externo a discar
  ivrContext = "ivr-1",   // contexto da URA no dialplan
  ivrExten   = "s",       // exten inicial da URA
  dialContext = "EZSOFT", // contexto de roteamento de saída (Local channel)
  callerId,               // opcional — override completo do CallerID
  timeoutMs  = 30000,     // espera de atendimento (ms)
  fireAndForget = false,  // simetria com callQueue; uso futuro na pipeline
})
```

Validação: `number` obrigatório (lança `badRequest("number é obrigatório")`, status 422), espelhando
o padrão dos outros métodos.

Parâmetros do Originate montados:

| Campo AMI | Valor |
|---|---|
| `Channel` | `Local/<number>@<dialContext>` |
| `Context` | `<ivrContext>` (default `ivr-1`) |
| `Exten` | `<ivrExten>` (default `s`) |
| `Priority` | `1` |
| `CallerId` | `callerId` ou `"<number> <number>"` |
| `Timeout` | `timeoutMs` (default `30000`) |
| `ActionID` | gerado por `amiClient.newActionId()` (prefixo `dialer-`) |

Comportamento:
- **Modo `await` (default):** envia via `amiClient.originate(params, defaultTimeoutMs)`, aguarda a
  `OriginateResponse` correlacionada por `ActionID` e retorna `summarize(res)` =
  `{ actionId, response, reason, uniqueid }`.
- **Modo `fireAndForget`:** dispara sem `await`, loga erros como warn, retorna
  `{ actionId, response: "Pending", reason: null, uniqueid: null }` imediatamente.
- **NÃO registra no `CallTracker`** — não é uma tentativa de fila/agente; é chamada automatizada
  para URA. Mantém o monitor do discador limpo. (Reversível se quisermos rastrear URA depois.)
- Log: `this.log.info("callIvr: <channel> → ivr=<ctx>,<exten> callerid=\"<callerid>\"")`.

### 2. Novo endpoint `POST /call/ivr`

Espelha `/call/queue` em `src/http/routes/call.js`. Body:

```json
{
  "number": "34991922846",
  "ivrContext": "ivr-1",
  "ivrExten": "s",
  "dialContext": "EZSOFT",
  "callerId": "...",
  "timeoutMs": 30000
}
```

Só `number` é obrigatório; o resto cai nos defaults. Handler usa `await` (não passa `fireAndForget`),
igual às demais rotas HTTP. Resposta padrão:

```json
{ "success": true, "message": "Chamada para URA originada", "result": { "actionId": "...", "response": "Success", "reason": "...", "uniqueid": "..." } }
```

Erros reaproveitam o middleware existente (`BAD_REQUEST` 422, `AMI_DISCONNECTED` 503, `TIMEOUT` 504).

### 3. Documentação (`ez-call-dialer/CLAUDE.md`)

Atualizar a seção "HTTP API (estágio 5)":
- + linha na tabela de endpoints (`POST /call/ivr`).
- + bloco "Como o request chega ao Asterisk" para `/call/ivr`.
- + curl de teste na seção "Como testar".
- Nota explícita: `/call/ivr` **não** usa marcador `DISC_*` (src = número real) — diferente de
  `/call/queue` —, de propósito.

## Arquivos alterados

| Arquivo | Mudança |
|---|---|
| `src/services/CallOriginatorService.js` | + método `callIvr()` (entre `callQueue` e `hangupExtension`) |
| `src/http/routes/call.js` | + rota `POST /ivr` + desestruturação do body |
| `CLAUDE.md` | + endpoint na doc HTTP API |

Nenhum arquivo novo de código; nenhuma mudança em schema, Redis, pipeline ou models.

## Como testar / validar

```bash
# defaults: ivrContext=ivr-1, ivrExten=s, dialContext=EZSOFT, timeoutMs=30000
curl -X POST http://localhost:3030/call/ivr \
  -H "Content-Type: application/json" \
  -d '{"number":"34991922846"}' | jq
```

Critérios de aceite:
1. O telefone discado toca e, ao atender, ouve-se a `URA-teste`.
2. Nasce uma linha no `asteriskcdrdb` com `dcontext=ivr-1`, `dst=s`, `src=34991922846`,
   `lastapp=BackGround` — equivalente à linha de teste validada.
3. A resposta HTTP retorna `success: true` com `response: "Success"`.

> Inspeção do `asteriskcdrdb`: usar o cliente MySQL **dentro do container** `ez-call-mysql`
> (o mysql do host não conecta no auth plugin antigo) — ver memória
> `feedback_callerid_marker_in_originate`.

## Riscos / pontos de atenção

- **Bug da chamada-fantasma não se aplica:** como não há agente, o problema "agente atende o vazio"
  do `callQueue` não existe aqui. A URA começa o `Background` na perna `;1`, mas o áudio só chega ao
  externo após o bridge (pós-atendimento) — exatamente como no teste de 3s.
- **`timeout` default 30s** (≠ `callQueue`, que usa `0`/ilimitado): evita discar eternamente um número
  que não atende. Configurável no body.
- **Escopo MVP = teste manual via HTTP.** Disparo automático de URA por campanha (integração com a
  pipeline) fica para depois — `fireAndForget` já deixa o método pronto para esse uso futuro.

## Fora de escopo (YAGNI)

- Integração com pipeline/campanha (disparo autônomo de URA).
- Marcador de CDR dedicado (`URA_*`) e ajustes de relatório para reconhecê-lo.
- Registro de tentativas de URA no `CallTracker`/banco.
- Detecção de answering machine (AMD) antes de tocar a URA.

## Revisão 2026-05-30 (pós-teste): `Local/@EZSOFT` → tronco direto

**Sintoma no teste real:** o `Channel: Local/<number>@EZSOFT` gerava **2 registros** no CDR
por chamada — um "de saída" e um "da URA". Causa raiz: o canal `Local` nasce com duas pernas
(`;1` cai em `ivr-1,s,1` = URA; `;2` executa `<number>@EZSOFT` = `Dial(SIP/TARIFADOR/...)` = saída),
e o Asterisk grava um CDR por perna.

**Decisão revisada (#4):** discar o **tronco direto** — `Channel: <trunk>/<number>`
(default `SIP/TARIFADOR/<number>`) — mantendo `Context/Exten/Priority = ivr-1/s/1`. É **um único
canal → um único CDR**, exatamente o que o CDR de teste validado mostrava
(`channel=SIP/TARIFADOR`, `dcontext=ivr-1`, `dst=s`). O nome do tronco vira parâmetro
`trunk` (body) com default `SIP/TARIFADOR` — resolve os 2 registros sem reintroduzir hardcode.

**Impacto na assinatura:** `dialContext` (que servia ao canal `Local`) foi **substituído por
`trunk`**. Demais params inalterados.

**Trade-off aceito:** o tronco direto bypassa a manipulação de número/CID do contexto
`EZSOFT`. Ver revisão seguinte — esse trade-off se materializou no teste real.

## Revisão 2026-05-30 (2ª rodada): `trunkPrefix` — número precisava de prefixo de operadora

**Sintoma:** com o tronco direto, o CDR saiu **1 linha** (✅ objetivo cumprido), mas o **telefone
não tocou** — CDR `ANSWERED billsec=2`, URA tocando pro vazio.

**Causa raiz (confirmada via `dialplan show`):** discar `SIP/TARIFADOR/34991922846` direto pula o
`EZSOFT` → `encaminhamento-local`, que é quem **prepende o prefixo de operadora**. Para esse número
(`_349XXXXXXXX`), o dialplan faz `Dial(SIP/TARIFADOR/55360120${EXTEN})` — ou seja, o tronco precisa
de `5536012034991922846`. Sem o prefixo, a operadora atende-falso em ~2s sem tocar. O prefixo
**varia por tipo de número**: celular local → `55360120`; fixo local → `505003`; outros DDDs →
`encaminhamento-ddd` (outras regras).

**Decisão (Caminho 1 — formatar no Node via parâmetro):** novo param **`trunkPrefix`** (default `""`).
O canal vira `<trunk>/<trunkPrefix><number>`; o CallerID continua `"<number> <number>"` (→ `cdr.src`
= número real, sem prefixo). O caller informa o prefixo conforme o tipo de número.

**Alternativa descartada nesta rodada (Caminho 2):** contexto de dialplan dedicado
(`[dialer-ura-out]` com `Set(CDR(disable)=1)` + `Goto(encaminhamento-local,...)`) faria o dialplan
formatar qualquer número automaticamente (fonte única de verdade), ao custo de uma edição no
`extensions_custom.conf` e de validar o nº de CDRs com canal Local. **Fica registrada como evolução**
se/quando a cobertura multi-DDD virar necessária (campanhas com números de vários DDDs) — replicar a
tabela de prefixos no Node não escala.

## Revisão 2026-05-30 (3ª rodada): coluna `did` — paridade com inbound

**Pedido:** chamadas inbound (cliente disca o número da empresa, ex.: `32187099`) gravam `cdr.did`
preenchido pela rota de entrada; chamadas de URA (saída, originadas) vêm com `did` vazio. Igualar.

**Mecanismo:** o AMI `Originate` aceita `Variable:`; o `asterisk-manager` serializa `variable` (objeto)
como `Variable: chave=valor` (`lib/ami.js:273-274`). `CDR(did)` é a função gravável que escreve a
coluna. Logo: `variable: { "CDR(did)": <did> }` → `Variable: CDR(did)=<did>` no canal originado.

**Decisão (escopo = só `callIvr` por enquanto):**
- Novo param opcional `did` no `callIvr`; e `defaultDid` no construtor do service, vindo de
  `DIALER_DEFAULT_DID` (env). Efetivo = `did ?? this.defaultDid`. Vazio = **não carimba** (no-op,
  coluna fica vazia como antes — zero mudança para quem não configurar).
- `did` entra SÓ como `Variable` — **não** toca no CallerID, então `cdr.src` segue o número real.
- `callIvr` é canal único (`SIP/TARIFADOR/...`) → a variável cai com certeza no CDR daquela linha.

**Não aplicado a `callQueue` (canal `Local` de 2 pernas):** setar `CDR(did)` na perna `Local` pode
não propagar para a perna `ext-queues` (a linha que interessa). Estender exige validar ao vivo em qual
perna cai (possível precisar `__FROM_DID` herdável + cooperação do dialplan). Adiado de propósito.

**Validado ao vivo (2026-06-01):** `did=32187099` gravado na perna raiz (`ext-queues`, `src` = número
real), **paridade total com uma chamada inbound de referência** — inclusive a perna do agente (`Dial`)
fica vazia nos dois (é o padrão correto, não defeito). Mecanismo `Variable: CDR(did)=…` confirmado num
canal único `SIP/TARIFADOR` (funciona mesmo apontando `ivrContext`/`ivrExten` para uma fila). Caminho do
`body` (`did`) provado; caminho do `env` (`DIALER_DEFAULT_DID`) exige reiniciar o dialer (log mostra
`did=<valor>` por chamada para conferir o que foi carregado).
