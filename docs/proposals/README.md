# Propostas — alinhamento de relatórios com chamadas do `ez-call-dialer`

> **Status:** SIMULADAS, ainda não aplicadas. Resultado de análise empírica
> contra `asteriskcdrdb` real em 2026-05-26, com 5 chamadas-piloto do dialer.

## Contexto

O `ez-call-dialer` origina chamadas com marcador no `src` (linha-raiz do CDR).
Hoje as triggers `cdr → cdr_logs → cdr_recents` filtram `LEFT(src,4)='DISC'`
(vestígio histórico — discador antigo e canal técnico DISCARD do Asterisk,
ambos descontinuados). Os Models PHP de relatório também têm filtros que tratam
chamadas do dialer de forma inconsistente:

- `AnsweredInQueueCall` — **EXCLUI** dialer (filtro `dcontext = 'ext-queues'`)
- `AbandonedInQueueCall` — INCLUI dialer (sem filtro de dcontext), mas o critério
  de exclusão de atendidas usa `cr.src = cd.src` que casa acidentalmente em
  chamadas do dialer
- `OutgoingCall` — **POLUI** com pernas de chamadas do dialer (perna `encaminhamento-local`
  tem `src=<ramal_agente>` que passa em todos os filtros)
- `IncomingCall` / `InternalOutCall` — não impactados

**Decisão tomada (Carlos, 2026-05-26):**

- Manter prefixo `DISC_<campaign_id>` como convenção (alinhado com v3 BI)
- Remover filtro DISC das triggers (sem propósito atual)
- Incluir chamadas do dialer em `AnsweredInQueueCall` e `AbandonedInQueueCall`
- Excluir chamadas do dialer de `OutgoingCall`
- Espelhamento em `ez-call-report-generate` e `ez-call-stats` fica como dívida
  técnica registrada (vide memória `divida_tecnica_dialer_espelhamento`)

## Ordem de aplicação recomendada

1. **`01-cdr-triggers-remove-disc-filter.sql`** — banco. Remove filtro DISC das 2 triggers.
2. **`02-outgoing-call-php.diff`** — limpa OUTGOING (mais crítico — relatório do agente
   estava poluído).
3. **`03-answered-in-queue-php.diff`** — inclui dialer em Atendidas.
4. **`04-abandoned-in-queue-php.diff`** — robustece Abandonadas (também passa a
   funcionar consistentemente).
5. **`05-call-originator-default-marker.diff`** — muda default no dialer para
   `DISC_<campaign_id>` (até aqui, dialer usa `TESTE_XXX` que passa na trigger
   por coincidência — começa por T, não por D).

## Validação empírica feita

Antes destas propostas, rodamos as queries dos Models PHP **EXATAS** (sem modificar)
contra `cdr` (com DISC) e `cdr_logs` (sem DISC), para entender o comportamento
real. Os achados estão registrados nos comentários de cada diff.

Cenários piloto:
- `1779740976.34996` — dialer ANSWERED (TESTE_XXX)
- `1779798401.35053` — dialer NO ANSWER (TESTE_XXX)
- `1779798543.35150` — dialer ANSWERED (TESTE_XXX)
- `1779799055.35215` — inbound real ANSWERED (controle)

Após aplicação, esses linkedids devem aparecer:
- `1779740976`, `1779798401`, `1779798543`: em `AnsweredInQueueCall` (os 2 atendidos)
  + `AbandonedInQueueCall` (o não-atendido) + **NÃO** em `OutgoingCall`
- `1779799055`: em `AnsweredInQueueCall` apenas (igual hoje)

## Dependências cruzadas

- **02/03/04 dependem de 01**: sem trigger ajustada, chamadas DISC não chegam em
  `cdr_logs` e os filtros novos não casam.
- **05 é independente** mas só faz sentido junto com 01.
- **02/03/04 são independentes entre si** após 01.

## Rollback

- 01: restaurar `IF LEFT(NEW.src, 4) != 'DISC' THEN ... END IF;` nas 2 triggers
- 02/03/04: `git revert` do PHP
- 05: `git revert` do JS
