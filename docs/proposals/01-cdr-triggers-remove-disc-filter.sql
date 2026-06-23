-- ════════════════════════════════════════════════════════════════════════════
-- Proposta 01 — Remover filtro DISC das triggers de cdr → cdr_logs → cdr_recents
-- ════════════════════════════════════════════════════════════════════════════
--
-- Contexto:
--   As triggers `Tgr_Cdr_After_Insert` (em cdr) e `Tgr_Logs_Recent` (em cdr_logs)
--   filtram `IF LEFT(NEW.src, 4) != 'DISC' THEN INSERT ...`. Esse filtro é
--   vestígio de um discador antigo que NÃO está mais em uso. O Asterisk atual
--   também NÃO tem extension/canal DISCARD. O filtro hoje apenas impede que
--   chamadas do dialer NOVO (que usa `DISC_<campaign_id>` como marcador) cheguem
--   em cdr_logs/cdr_recents.
--
-- O que muda:
--   - cdr_logs passa a ser cópia integral de cdr (todas as colunas, todas as linhas)
--   - cdr_recents passa a ser cópia integral de cdr_logs
--   - Chamadas do dialer NOVO ficam visíveis aos relatórios que leem de cdr_logs
--
-- O que NÃO muda:
--   - Lógica de filtros nos Models PHP (será ajustada em proposta separada)
--   - Tabela cdr permanece igual
--   - Estrutura/colunas de cdr_logs e cdr_recents idênticas
--
-- Risco / rollback:
--   - Volume de inserts em cdr_logs aumenta marginalmente (só pernas com src=DISC*)
--   - Rollback: restaurar o `IF LEFT(NEW.src, 4) != 'DISC' THEN ... END IF;`
--   - Não há dependências conhecidas no filtro (validado por análise — nada usa)
--
-- Dependências:
--   - Esta mudança deve ser feita ANTES dos diffs nos Models PHP (proposta 02/03/04)
--   - Após aplicar, as chamadas DISC_* novas aparecerão em relatórios atuais sem
--     filtro — vide propostas 02-04 para tratamento correto
-- ════════════════════════════════════════════════════════════════════════════

DELIMITER //

-- ─────────────────────────────────────────────────────────────
-- Tgr_Cdr_After_Insert (cdr → cdr_logs)
-- ─────────────────────────────────────────────────────────────
DROP TRIGGER IF EXISTS `asteriskcdrdb`.`Tgr_Cdr_After_Insert`//

CREATE TRIGGER `asteriskcdrdb`.`Tgr_Cdr_After_Insert`
AFTER INSERT ON `asteriskcdrdb`.`cdr`
FOR EACH ROW
BEGIN
    -- Filtro DISC removido: era vestígio de discador antigo sem uso atual.
    -- Chamadas com src LIKE 'DISC_*' (discador novo) agora propagam normalmente.
    INSERT INTO `asteriskcdrdb`.`cdr_logs` (
        `id`, `calldate`, `clid`, `src`, `dst`, `dcontext`, `channel`, `dstchannel`,
        `lastapp`, `lastdata`, `duration`, `billsec`, `disposition`, `amaflags`,
        `accountcode`, `peeraccount`, `uniqueid`, `userfield`, `did`, `linkedid`,
        `sequence`, `recordingfile`, `cnum`, `cnam`, `outbound_cnum`, `outbound_cnam`,
        `dst_cnam`, `eventdate`
    ) VALUES (
        NULL, NEW.calldate, NEW.clid, NEW.src, NEW.dst, NEW.dcontext, NEW.channel,
        NEW.dstchannel, NEW.lastapp, NEW.lastdata, NEW.duration, NEW.billsec,
        NEW.disposition, NEW.amaflags, NEW.accountcode, NEW.peeraccount, NEW.uniqueid,
        NEW.userfield, NEW.did, NEW.linkedid, NEW.sequence, NEW.recordingfile,
        NEW.cnum, NEW.cnam, NEW.outbound_cnum, NEW.outbound_cnam, NEW.dst_cnam,
        NEW.eventdate
    );
END//

-- ─────────────────────────────────────────────────────────────
-- Tgr_Logs_Recent (cdr_logs → cdr_recents)
-- ─────────────────────────────────────────────────────────────
DROP TRIGGER IF EXISTS `asteriskcdrdb`.`Tgr_Logs_Recent`//

CREATE TRIGGER `asteriskcdrdb`.`Tgr_Logs_Recent`
AFTER INSERT ON `asteriskcdrdb`.`cdr_logs`
FOR EACH ROW
BEGIN
    -- Filtro DISC removido — mesmo motivo da Tgr_Cdr_After_Insert.
    INSERT INTO `asteriskcdrdb`.`cdr_recents` (
        `id`, `calldate`, `clid`, `src`, `dst`, `dcontext`, `channel`, `dstchannel`,
        `lastapp`, `lastdata`, `duration`, `billsec`, `disposition`, `amaflags`,
        `accountcode`, `peeraccount`, `uniqueid`, `userfield`, `did`, `linkedid`,
        `sequence`, `recordingfile`, `cnum`, `cnam`, `outbound_cnum`, `outbound_cnam`,
        `dst_cnam`, `eventdate`
    ) VALUES (
        NULL, NEW.calldate, NEW.clid, NEW.src, NEW.dst, NEW.dcontext, NEW.channel,
        NEW.dstchannel, NEW.lastapp, NEW.lastdata, NEW.duration, NEW.billsec,
        NEW.disposition, NEW.amaflags, NEW.accountcode, NEW.peeraccount, NEW.uniqueid,
        NEW.userfield, NEW.did, NEW.linkedid, NEW.sequence, NEW.recordingfile,
        NEW.cnum, NEW.cnam, NEW.outbound_cnum, NEW.outbound_cnam, NEW.dst_cnam,
        NEW.eventdate
    );
END//

DELIMITER ;

-- ════════════════════════════════════════════════════════════════════════════
-- Validação pós-aplicação:
--   1) SHOW CREATE TRIGGER asteriskcdrdb.Tgr_Cdr_After_Insert\G
--      → não deve mais conter `IF LEFT(NEW.src, 4) != 'DISC'`
--   2) Disparar uma chamada do dialer com DISC_TEST_<algo>
--   3) SELECT COUNT(*) FROM cdr_logs WHERE src LIKE 'DISC\\_%';
--      → deve retornar > 0
--   4) Mesmo SELECT em cdr_recents → também > 0
--
-- Rollback rápido:
--   Restaurar a condição `IF LEFT(NEW.src, 4) != 'DISC' THEN ... END IF;`
--   ao redor do INSERT em ambas as triggers.
-- ════════════════════════════════════════════════════════════════════════════
