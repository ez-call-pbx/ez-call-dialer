-- Adiciona archived_at (soft-delete) em dialer_campaign_lists.
-- Mailing arquivado some da listagem mas preserva todos os dados + auditoria.
-- NOTA: sem par .down.sql de propósito (o migrator faz glob *.sql; o down viraria
-- migração fantasma). Reversão manual: DROP COLUMN archived_at + DROP INDEX.
ALTER TABLE dialer_campaign_lists
  ADD COLUMN archived_at DATETIME(3) NULL DEFAULT NULL AFTER status;

CREATE INDEX idx_dialer_lists_archived
  ON dialer_campaign_lists (campaign_id, archived_at);
