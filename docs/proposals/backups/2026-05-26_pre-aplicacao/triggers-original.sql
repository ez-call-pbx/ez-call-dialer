-- Backup das triggers Tgr_Cdr_After_Insert e Tgr_Logs_Recent
-- Gerado em 2026-05-26T14:46:17Z — pre-aplicacao das propostas
-- Para rollback: rode este arquivo inteiro via mysql client

DELIMITER //

DROP TRIGGER IF EXISTS `asteriskcdrdb`.`Tgr_Cdr_After_Insert`//

CREATE DEFINER=`root`@`localhost` TRIGGER `Tgr_Cdr_After_Insert` AFTER INSERT ON `cdr` FOR EACH ROW BEGIN
    IF LEFT(NEW.src, 4) != 'DISC' THEN
INSERT INTO `asteriskcdrdb`.`cdr_logs` (`id`, `calldate`,`clid`,`src`,`dst`,`dcontext`,`channel`,`dstchannel`,`lastapp`,`lastdata`,`duration`,`billsec`,`disposition`,`amaflags`,`accountcode`,`peeraccount`,`uniqueid`,`userfield`,`did`,`linkedid`,`sequence`,`recordingfile`,`cnum`,`cnam`,`outbound_cnum`,`outbound_cnam`,`dst_cnam`,`eventdate`) VALUES (NULL, NEW.calldate,NEW.clid,NEW.src,NEW.dst,NEW.dcontext,NEW.channel,NEW.dstchannel,NEW.lastapp,NEW.lastdata,NEW.duration,NEW.billsec,NEW.disposition,NEW.amaflags,NEW.accountcode,NEW.peeraccount,NEW.uniqueid,NEW.userfield,NEW.did,NEW.linkedid,NEW.sequence,NEW.recordingfile,NEW.cnum,NEW.cnam,NEW.outbound_cnum,NEW.outbound_cnam,NEW.dst_cnam,NEW.eventdate);
    END IF;

END
//

DROP TRIGGER IF EXISTS `asteriskcdrdb`.`Tgr_Logs_Recent`//

CREATE DEFINER=`root`@`localhost` TRIGGER `Tgr_Logs_Recent` AFTER INSERT ON `cdr_logs` FOR EACH ROW BEGIN
    IF LEFT(NEW.src, 4) != 'DISC' THEN
INSERT INTO `asteriskcdrdb`.`cdr_recents` (`id`, `calldate`,`clid`,`src`,`dst`,`dcontext`,`channel`,`dstchannel`,`lastapp`,`lastdata`,`duration`,`billsec`,`disposition`,`amaflags`,`accountcode`,`peeraccount`,`uniqueid`,`userfield`,`did`,`linkedid`,`sequence`,`recordingfile`,`cnum`,`cnam`,`outbound_cnum`,`outbound_cnam`,`dst_cnam`,`eventdate`) VALUES (NULL, NEW.calldate,NEW.clid,NEW.src,NEW.dst,NEW.dcontext,NEW.channel,NEW.dstchannel,NEW.lastapp,NEW.lastdata,NEW.duration,NEW.billsec,NEW.disposition,NEW.amaflags,NEW.accountcode,NEW.peeraccount,NEW.uniqueid,NEW.userfield,NEW.did,NEW.linkedid,NEW.sequence,NEW.recordingfile,NEW.cnum,NEW.cnam,NEW.outbound_cnum,NEW.outbound_cnam,NEW.dst_cnam,NEW.eventdate);
    END IF;

END
//

DELIMITER ;
