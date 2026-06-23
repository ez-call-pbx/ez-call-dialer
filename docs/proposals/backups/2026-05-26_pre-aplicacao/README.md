# Backup pré-aplicação das propostas — 2026-05-26

Snapshot do estado original antes de aplicar as 5 propostas em
`v2/ez-call-dialer/docs/proposals/`.

## Conteúdo

| Arquivo | Origem | Para que serve |
|---|---|---|
| `triggers-original.sql` | `SHOW CREATE TRIGGER` em `asteriskcdrdb` | Rollback das 2 triggers `Tgr_Cdr_After_Insert` e `Tgr_Logs_Recent` |
| `OutgoingCall.php` | `v2/ez-call-api/App/Model/Call/` | Cópia íntegra antes da Proposta 02 |
| `AnsweredInQueueCall.php` | idem | Cópia antes da Proposta 03 |
| `AbandonedInQueueCall.php` | idem | Cópia antes da Proposta 04 |
| `CallOriginatorService.js` | `v2/ez-call-dialer/src/services/` | Cópia antes da Proposta 05 |
| `cdr_logs-baseline-counts.txt` | Snapshot de contagens em `cdr`/`cdr_logs`/`cdr_recents` | Testemunha do impacto pós-aplicação |

## Hashes SHA-1 (sanidade do backup)

```text
9034f0f4ef95411f64677258a253b106cda3c159  AbandonedInQueueCall.php
21ad1eeff88f46b29d056009f3494188cdfe20aa  AnsweredInQueueCall.php
ef2bd8711852403bb2fdc507d96b662a12380cc3  OutgoingCall.php
88baf16e78dc122c964e9a45f2276a5381a38646  CallOriginatorService.js
```

Confirmar com `shasum *.php *.js` antes de qualquer rollback — garante que o
backup não foi corrompido.

## Como restaurar (rollback)

### Rollback proposta 01 (trigger)

```bash
PASS=$(grep "^ASTERISK_SERVER_DB_PASS=" /Users/carlos/root/ezcall/versions/producao/v2/.env-dev | cut -d= -f2-)
docker exec -i ez-call-mysql sh -c "mysql -h 10.4.0.23 -uroot -p'$PASS' asteriskcdrdb" \
  < triggers-original.sql

# Validar
docker exec ez-call-mysql sh -c "mysql -h 10.4.0.23 -uroot -p'$PASS' asteriskcdrdb -e \"SHOW CREATE TRIGGER Tgr_Cdr_After_Insert\G\""
# Deve conter: IF LEFT(NEW.src, 4) != 'DISC' THEN
```

### Rollback propostas 02/03/04 (PHP)

```bash
cp OutgoingCall.php          ../../../../../ez-call-api/App/Model/Call/
cp AnsweredInQueueCall.php   ../../../../../ez-call-api/App/Model/Call/
cp AbandonedInQueueCall.php  ../../../../../ez-call-api/App/Model/Call/

# Restart obrigatório (Slim 4 pode ter cache OPcache)
docker restart ez-call-api
```

### Rollback proposta 05 (JS)

```bash
cp CallOriginatorService.js ../../../../src/services/

# Se rodando em modo local (npm run dev:local), nodemon reinicia sozinho.
# Se em container, restart:
docker restart ez-call-dialer
```

## Como validar pós-rollback

Comparar contagens atuais com `cdr_logs-baseline-counts.txt`:

```bash
# Re-rodar mesmas queries do baseline e diff
PASS=$(grep "^ASTERISK_SERVER_DB_PASS=" /Users/carlos/root/ezcall/versions/producao/v2/.env-dev | cut -d= -f2-)
docker exec ez-call-mysql sh -c "mysql -h 10.4.0.23 -uroot -p'$PASS' asteriskcdrdb -e \"
  SELECT 'cdr_DISC_logs_pos_rollback' tab, COUNT(*) n FROM cdr_logs WHERE LEFT(src,4)='DISC';
\""
# Após rollback da proposta 01: deve voltar a ser 0
```

## Validade

Este backup é específico do momento de 2026-05-26 14:47 UTC. Se aplicar as
propostas em outro momento, regenerar o backup primeiro (algum arquivo pode
ter mudado por outro motivo no intervalo).
