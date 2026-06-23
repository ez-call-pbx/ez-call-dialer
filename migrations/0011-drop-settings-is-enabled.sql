-- 0011-drop-settings-is-enabled.sql
-- Remove a coluna `is_enabled` de dialer_campaign_settings.
--
-- Motivo: `is_enabled` era um 2º gate de discagem (findActive exigia status='ACTIVE' E is_enabled=1),
-- redundante e invisível na UI — gerava "pause silencioso" (campanha ACTIVE que não discava, sem
-- indicação na listagem/dashboard/header). Unificado em `campaign.status` como gate ÚNICO de
-- "está discando?" (PAUSED é a forma de parar). O filtro is_enabled foi removido do findActive e a
-- coluna deixou de ser lida/escrita por qualquer serviço (dialer/api/front) — ver memória
-- reference-dialer-status-single-gate.
ALTER TABLE dialer_campaign_settings DROP COLUMN is_enabled;
