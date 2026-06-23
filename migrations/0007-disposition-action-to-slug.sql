-- Renomeia e alarga dialer_campaign_dispositions.action -> slug.
-- `slug` é derivado do `name` (kebab, sem acento) — chave de agrupamento p/ relatórios.
-- O backfill do valor é feito pelo console command PHP `dialer:backfill-disposition-slugs`
-- (não dá p/ slugificar acentos em SQL puro de forma confiável).
-- NOTA: não há par .down.sql de propósito — o migrator faz glob de *.sql e trataria o
-- .down.sql como migração separada. Reversão manual: CHANGE slug action VARCHAR(40).
ALTER TABLE dialer_campaign_dispositions
  CHANGE COLUMN action slug VARCHAR(150) NOT NULL DEFAULT 'none'
  COMMENT 'slug derivado do name (kebab, sem acento) - agrupamento p/ relatorio';
