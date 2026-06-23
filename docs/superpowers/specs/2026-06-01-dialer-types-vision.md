# Visão — Tipos de discador (Preditivo · Automático · URA)

> **Status:** VISÃO / design aprovado conceitualmente. **Não é plano de implementação e não há código.** Próximo passo (quando o usuário decidir) é detalhar em plano por fases.
> **Data:** 2026-06-01 · **Serviços afetados:** `ez-call-dialer` (runtime), `ez-call-api` (cadastro PHP), `ez-call-frontend` (UX).

## 1. Objetivo

Hoje o discador só faz **chamada para fila** (preditivo). Vamos generalizar para **3 tipos**, reaproveitando os 3 métodos de Originate **já homologados** (`callQueue`, `callExtension`, `callIvr`):

| Tipo | Roteamento (método) | Precisa fila? | O que controla o ritmo | Roster de agentes |
|---|---|---|---|---|
| **Preditivo** | `callQueue` (Local/@EZSOFT → fila) | ✅ escolhe 1 fila | fórmula preditiva (disponíveis × agressividade − pendentes) | membros da fila (QueueRoster) |
| **Automático** | `callExtension` (ramal 1º → disca nº) | ❌ | 1 chamada por agente disponível (1:1 progressivo) | `dialer_campaign_agents` |
| **URA** | `callIvr` (tronco direto → ivr-N,s) | ❌ | `max_parallel_calls` (máx. simultâneas) | nenhum (gate opcional usa `dialer_campaign_agents`) |

## 2. Decisões confirmadas (brainstorming 2026-06-01)

1. **Automático = `callExtension` (ramal primeiro)** — para cada agente disponível, toca o ramal e, ao atender, disca o lead. Reusa 100% do método homologado. Estilo progressivo 1:1.
2. **URA paceia por `max_parallel_calls`** — mantém até N chamadas de URA ativas, repõe conforme terminam.
3. **Gate de agentes da URA = opcional, default OFF, por agentes DISPONÍVEIS (idle)** — quando ON, só disca se houver ≥ `min_available_agents` livres (ex.: URA com "aperte 1 para falar com atendente").
4. **Organização do pipeline = Strategy por tipo** — `PredictiveStrategy` / `AutomaticStrategy` / `UraStrategy`; o pipeline fica fino e delega.
5. **Modelo de dados = comuns em colunas + type-specific em coluna JSON `type_config`** (decisão do usuário), **aditivo** (ver §4).
6. **URA é escolhida via dropdown** alimentado por `ivr_details` do `asterisk_db` (espelha o dropdown de fila). FreePBX: IVR id `N` → contexto `ivr-N`, exten `s`.
7. **Frontend**: tipo vira **aba**; **agentes NÃO** são associados no modal (seção própria já existente em `campaign-detail`); **sem emojis** — só ícones Lucide e componentes catalogados.

## 3. Estado atual (ponto de partida)

- `dialer_campaign_settings.dialer_type` **já existe** (hoje `PREVIEW|POWER|PREDICTIVE`) mas o pipeline **ignora** — sempre roda o fluxo de fila. O `CampaignRepository` nem lê o campo.
- `dialer_campaigns.queue_name` já é **nullable**.
- `dialer_campaign_agents` (campaign_id, agent_id, extension, status) **já existe** — será o roster sem-fila.
- `min_available_agents`, `max_parallel_calls`, `aggressiveness_level` já são colunas.
- Frontend: form de campanha mostra **todos** os campos sempre; tipo é um `select`.

## 4. Modelo de dados

**Comuns → colunas (como hoje):** `dialer_type`, `aggressiveness_level`, `max_parallel_calls`, `min_available_agents`, `max_attempts_per_phone`, `retry_interval_minutes`, `call_timeout_seconds`, `wrapup_time_seconds`, `callbacks_priority`, `regular_priority`, `pause_all_queues`, `is_enabled` + `dialer_campaigns.queue_name`.

**Type-specific → coluna JSON `type_config`** em `dialer_campaign_settings`, **ADITIVA** (só campos novos; as colunas existentes acima NÃO migram para JSON — evita churn no PHP/Sequelize/frontend já homologados).

Shape canônico do `type_config` por tipo:
```jsonc
// dialer_type = "URA"
{ "ivr_id": 1, "trunk_prefix": "55360120", "did": "32187099", "require_agents": false }
//   context/exten derivados de ivr_id: "ivr-<id>" / "s"
//   did default = env DIALER_DEFAULT_DID quando ausente
// dialer_type = "PREDICTIVE" | "AUTOMATIC": {} (nada type-specific novo hoje)
```

**Guardrails do JSON (porque o banco não valida e a tabela é co-lida por PHP + Node):**
- Shape canônico documentado (este doc é a fonte de verdade).
- Validação nas 3 camadas: Zod discriminado por `dialer_type` (frontend) · `$casts=['type_config'=>'array']` + regra de validação no save (PHP) · validação na strategy (Node falha alto se faltar campo).
- Defaults aplicados na app ao ler (merge com defaults por tipo).
- MariaDB guarda como `LONGTEXT` — declarar coluna `JSON`; `DataTypes.JSON` (Sequelize) e cast (Eloquent) cuidam de parse/stringify.

**Migração do enum:** `dialer_type` passa a `PREDICTIVE | AUTOMATIC | URA`. Dados existentes (seed/teste) mapeiam `PREVIEW/POWER/PROGRESSIVE → PREDICTIVE`. Frontend `DialerType` e validação Zod atualizados.

## 5. Pipeline (Strategy por tipo)

O tick continua orquestrando claim/persistência/tracking; o que muda por tipo é encapsulado numa strategy escolhida por `campaign.dialer_type`:

```text
para cada campanha ativa:
  strategy = pickStrategy(campaign.dialer_type)
  available = strategy.countAvailable(campaign)     // fila | dialer_campaign_agents | (gate)
  toDial    = strategy.calcToDial(campaign, available, pending)
  numbers   = pickNumbers(toDial)
  strategy.originate(campaign, numbers)              // callQueue | callExtension | callIvr
```

- **PredictiveStrategy:** availability via `QueueRosterService.getExtensions(queue)`; pacing = fórmula atual; originate = `callQueue`. (= comportamento de hoje, só extraído para a strategy.)
- **AutomaticStrategy:** availability via `dialer_campaign_agents` (ACTIVE) × `AgentStateService` (IDLE); `toDial = nº de agentes livres − pendentes`; originate = `callExtension` (ramal de cada agente livre → disca o lead).
- **UraStrategy:** `toDial = max_parallel_calls − ativas`; se `require_agents`, gate por agentes disponíveis (mesma fonte do Automático) antes de discar; originate = `callIvr` (deriva context/exten do `ivr_id`, aplica `trunk_prefix`/`did`).

**`AgentAvailabilityService`** ganha uma 2ª fonte de roster: além de "fila → ramais", "campanha → ramais" via `dialer_campaign_agents`. Mesmo cruzamento com `AgentStateService` (estado IDLE).

## 6. Backend novo (mínimo)

- **`ez-call-api` (PHP):** endpoint de listagem de URAs (ex.: `GET /ivrs/list` ou `/dialer/ivrs`) lendo `ivr_details` do `asterisk_db` — espelha `QueueController`/`App\Model\Asterisk\*`. Retorna `{value: id, label: name}` (padrão dos `/list`). Validação do `type_config` por tipo no save da campanha.
- **`ez-call-dialer` (Node):** `CampaignRepository` passa a ler `dialer_type` + `type_config` + (quando aplicável) os agentes da campanha. Wiring das 3 strategies. `step 07` delega à strategy (mantém o centro de verdade `CallOriginatorService`).

## 7. Frontend / UX

Modal **Nova/Editar Campanha** (alinhado ao front atual; componentes catalogados; **Lucide, sem emoji**):
- **Dados básicos:** Nome + Projeto (1 linha) · Descrição.
- **Aba = tipo** (`Tabs`): Preditivo · Automático · URA. Ícones Lucide (sugestão: `Gauge` · `Zap`/`PhoneOutgoing` · `Bot`/`AudioLines`).
- **Aba Preditivo:** Fila (`Select`, já existe) · agressividade · mín. agentes · máx. paralelas (opcional) · wrap-up · pausar-filas (`Switch`).
- **Aba Automático:** máx. paralelas (opcional) · wrap-up. Sem fila/URA/agressividade.
- **Aba URA:** **URA** (`Select` do `ivr_details`) · máx. simultâneas · gate (`Switch` "exigir agentes" → revela mín. agentes) · Avançado: prefixo de tronco, DID.
- **Comum (sempre):** tentativas · retry · timeout · prioridades · ativo.
- **Agentes:** NÃO entram no modal — seção própria em `campaign-detail`.
- Validação Zod discriminada por tipo (campos obrigatórios mudam: fila só no Preditivo, URA só no URA).

## 8. Limitações conhecidas / a estudar

- **`trunk_prefix` por campanha (URA)** cobre 1 padrão de número (ex.: celular DDD 34 → `55360120`). Mailing multi-DDD precisaria da evolução já registrada na doc do `callIvr` (contexto de dialplan dedicado que formata sozinho). Para a 1ª entrega, assumir campanhas de URA mono-padrão ou documentar a limitação.
- **Escalação URA → humano** ("aperte 1"): o gate garante que há agente livre, mas *como* a URA transfere para um agente (fila? ramal?) é lógica de dialplan da URA — fora do escopo do discador. Definir junto com quem desenha a URA.
- **Automático sem fila** não tem o "amortecedor" da fila: se o agente não atende o próprio ramal, a chamada do lead não acontece. Pacing 1:1 é conservador de propósito (sem over-dial).

## 9. Fases sugeridas (quando virar plano)

1. **Schema + cadastro:** migração do enum, coluna `type_config`, validação PHP, endpoint de URAs (`ivr_details`).
2. **Frontend:** modal em abas, dropdown de URA, campos condicionais, Zod discriminado.
3. **Runtime (dialer):** Strategy pattern + `AgentAvailability` por `dialer_campaign_agents`; ligar Automático e URA no tick.
4. **Gate da URA** + validação ponta-a-ponta dos 3 tipos.

## 10. Fora de escopo (agora)

- Seção de associação de agentes (já existe / evolui à parte).
- Multi-DDD automático no `trunk_prefix` (evolução de dialplan).
- Desenho da escalação URA→humano.
- Tipos clássicos preview/power/progressive (substituídos pelos 3 acima).
