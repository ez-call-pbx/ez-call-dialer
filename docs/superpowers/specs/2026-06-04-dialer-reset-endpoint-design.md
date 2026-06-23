# Discador — Endpoint de reset total (admin) — Design

> **Status:** aprovado (2026-06-04), aguardando plano de implementação.
> **Escopo:** `ez-call-api` apenas (rota + controller). **Sem migração de schema. Sem frontend.** Operação de manutenção destrutiva e **irreversível**.

## Problema / objetivo

Durante homologação é preciso "zerar" repetidamente todo o estado do discador para recomeçar de um slate limpo (recriar campanhas, mailings, leads do zero) sem ter de apagar tabela a tabela à mão (o que esbarra em FKs circulares). Hoje só existe o delete **por campanha** (`DELETE /dialer/campaigns/{id}`), e mesmo esse só é permitido quando a campanha nunca discou (`call_attempts = 0`) — não serve para limpar uma base já discada.

**Meta:** um único endpoint admin que apaga **todos** os dados do discador (MySQL + Redis de dados + arquivos de mailing), preservando o schema e o controle de migrações.

## Decisões (tomadas no brainstorming)

1. **Escopo = slate limpo (MySQL + Redis + arquivos).** Trunca todas as tabelas `dialer_campaign_*`, limpa as chaves Redis de **dados** do dialer e apaga os arquivos de mailing em disco. Estado equivalente a recém-instalado.
2. **Guardrails = só permissão admin.** Sem token de confirmação no body e sem bloqueio por ambiente. (Decisão explícita do usuário; o risco está registrado em "Riscos" abaixo.)
3. **Campanha ativa = recusa.** Se existir qualquer campanha com `status='ACTIVE'`, o endpoint retorna **409** e não apaga nada — força pausar antes, evitando órfãos de chamada viva e logs de erro no dialer Node.
4. **Estratégia de wipe = `FOREIGN_KEY_CHECKS=0` + `TRUNCATE`.** Contorna as FKs circulares de uma vez, zera `AUTO_INCREMENT` (IDs voltam a 1) e é idempotente. (Ver "Por quê TRUNCATE".)

## Por quê TRUNCATE (e não DELETE topológico)

As tabelas do discador têm **FKs circulares** — `dialer_campaign_dial_queue.last_attempt_id → call_attempts` enquanto `call_attempts.dial_queue_id → dial_queue`; idem `leads ↔ call_attempts` e `attendances ↔ call_attempts/callbacks`. Não existe ordem topológica pura de `DELETE`. O delete por-campanha contorna isso só porque exige `call_attempts = 0` (as tabelas circulares estão vazias nesse caso). Um reset de base já discada não tem esse luxo.

Solução padrão de "apagar dados preservando schema": `SET FOREIGN_KEY_CHECKS=0` → `TRUNCATE` cada tabela → `SET FOREIGN_KEY_CHECKS=1`. `TRUNCATE` também **reseta o `AUTO_INCREMENT`** (um "zera" de verdade) e é mais rápido que `DELETE`. Não é transacional (`TRUNCATE` faz commit implícito de DDL), mas isso é irrelevante aqui: o destino é "tudo vazio", então re-executar após uma falha parcial simplesmente termina o trabalho (idempotente).

`DELETE` em transação foi descartado: não reseta IDs (continuam subindo), é mais lento, e a atomicidade rende pouco quando o alvo é o estado vazio.

## Arquitetura

**Rota:** `POST /dialer/reset`, registrada num grupo próprio com `PermissionMiddleware('admin')` — **não** dentro do grupo `/dialer` existente (que usa `PermissionMiddleware('dialer')`). A permissão fica no middleware da rota.

**Controller:** novo `App/Controller/DialerResetController.php`, método `reset($request, $response, $args)`. Controller dedicado (single responsibility) que concentra o conhecimento das tabelas/chaves Redis/diretório do discador. Fica no namespace `App/Controller/Dialer*` como os demais; só a permissão (admin, via middleware) difere do grupo dialer.

**Descoberta de tabelas:** dinâmica via
```sql
SELECT table_name FROM information_schema.tables
WHERE table_schema = DATABASE()
  AND table_name LIKE 'dialer\_%' ESCAPE '\'
  AND table_name <> 'dialer_migrations'
```
Cobre as **19 tabelas** atuais (`dialer_campaigns` + 18 `dialer_campaign_*`, incluindo `dialer_campaign_recycles`) + quaisquer futuras `dialer_*`. **Atenção ao padrão:** a tabela principal é `dialer_campaigns` (sem `_` após "campaign"), então `LIKE 'dialer_campaign_%'` NÃO serve (e, pior, o `_` do `LIKE` é wildcard de 1 caractere → casa por acaso). Usar `LIKE 'dialer\_%' ESCAPE '\'` (underscore **literal**) + exclusão explícita de `dialer_migrations` (controle de migrações do dialer Node — NUNCA truncar).

## Fluxo do `reset()`

```
POST /dialer/reset   (admin)
├── 1. Guarda: SELECT id,name FROM dialer_campaigns WHERE status='ACTIVE'
│        └── se houver → 409 { message, active_campaigns:[{id,name}] }  (aborta, nada apagado)
├── 2. MySQL (DB::connection('default')->statement(...)):
│        SET FOREIGN_KEY_CHECKS=0
│        para cada tabela LIKE 'dialer\_%' ESCAPE '\' (≠ dialer_migrations): TRUNCATE TABLE `x`
│        SET FOREIGN_KEY_CHECKS=1
├── 3. Redis (Predis client direto, SEM prefixo app: — como DialerDashboardController.readDialerSnapshot):
│        DEL dialer:debug:snapshot
│        SCAN + DEL dialstate:ringing:*
│        (NÃO toca bull:dialer:* — infra do tick; com o banco vazio fica inofensiva)
│        best-effort: falha aqui loga warn e segue
├── 4. Arquivos: esvazia shared/files/dialer/ (apaga arquivos, mantém o diretório)
│        best-effort: falha por arquivo loga warn e segue
└── 5. 200 { success:true, truncated_tables:[...], redis_keys_cleared:N, files_deleted:N }
```

## Tratamento de erros / edge cases

- **409** se houver campanha `ACTIVE` (passo 1) — único bloqueio funcional; nada é apagado.
- **500** apenas se o `TRUNCATE` (núcleo) falhar. Em caso de falha parcial, `FOREIGN_KEY_CHECKS` deve ser religado num bloco `finally`/`try-finally` para não deixar a conexão com a checagem desligada.
- **Redis e arquivos são best-effort:** falhas são logadas e entram no relatório do 200 (contadores refletem o que foi feito). O MySQL é a fonte de verdade do reset.
- **Idempotente:** chamar de novo numa base já vazia é no-op seguro (TRUNCATE de tabela vazia, DEL de chave ausente, diretório já limpo).
- **Sem campanhas:** base já vazia → 200 com contadores zerados.

## Limite consciente (cross-service, documentado — sem código)

O PHP zera MySQL + Redis de dados + disco, mas **não** limpa o estado em memória do `ez-call-dialer` Node (`CallTracker`, `PendingDialsTracker`, `AgentStateService`). Esse estado se **auto-resolve por TTL** em minutos (entradas referenciam linhas que não existem mais → updates viram no-op/erro logado; trackers expiram). Como o passo 1 **recusa com campanha ACTIVE**, não há discagem nova em curso no momento do reset. Um restart do dialer Node garante slate em memória, mas está **fora do escopo** deste endpoint (que é, por pedido, "apenas uma rota na api"). O job recorrente do tick em `bull:dialer:*` é preservado de propósito — sem ele o dialer pararia de tickar até reiniciar.

## Riscos (registrados por decisão de produto)

- **Irreversível e sem confirmação.** Admin-only, sem token no body nem bloqueio de ambiente (decisão explícita). Um `curl` autenticado de admin — ou um clique equivocado em qualquer cliente que tenha a permissão `admin` — **zera tudo na hora, em qualquer ambiente** onde essa permissão exista. Não há undo. Quem operar precisa ter ciência. (Evoluções possíveis no futuro, se desejado: exigir `{confirm:"RESET"}` no body; bloquear quando `PRODUCTION=true`. Não implementadas agora.)

## Testes / validação

A `ez-call-api` (PHP 7.4) não tem suíte automatizada → validação por **smoke manual** (admin/123123, `localhost:88`):

1. Semear: criar campanha + mailing/leads (ou usar a base atual de homolog).
2. `POST /dialer/reset` → **200**; conferir:
   - as 19 tabelas (`dialer_campaigns` + 18 `dialer_campaign_*`) **vazias**;
   - `AUTO_INCREMENT` resetado (próximo insert → id 1);
   - `dialer:debug:snapshot` ausente e `dialstate:ringing:*` zerados no Redis;
   - `shared/files/dialer/` sem arquivos;
   - `dialer_migrations` **intacta** (8 linhas);
   - `bull:dialer:*` **preservado** (dialer continua tickando).
3. Com uma campanha `status='ACTIVE'`: `POST /dialer/reset` → **409**, nada apagado.
4. Re-executar numa base já vazia → **200** idempotente.

## Arquivos afetados

**Criar (`ez-call-api`):**
- `App/Controller/DialerResetController.php` — método `reset()` (guarda ACTIVE + truncate dinâmico + limpeza Redis/arquivos + relatório).

**Modificar (`ez-call-api`):**
- `App/Config/routes.php` — `POST /dialer/reset` num grupo com `PermissionMiddleware('admin')`.

## Não-objetivos (YAGNI)

- Reset por-campanha (já existe via `DELETE /dialer/campaigns/{id}` + arquivar).
- Token de confirmação / bloqueio de produção (decisão atual: só admin).
- Reiniciar o dialer Node ou limpar seu estado em memória.
- Backup/exportação antes do wipe.
- UI no frontend (só a rota).
- Tocar `bull:dialer:*` ou `dialer_migrations`.
