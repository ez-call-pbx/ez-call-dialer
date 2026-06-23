-- Remove field_key dos campos dinâmicos: identidade passa a ser field_id.
-- NOTA: sem par .down.sql de propósito (o migrator faz glob *.sql e trataria o down como
-- migração separada). Reversão é manual (recriar field_key + re-derivar).
-- 1) nova FK no mapeamento de importação
ALTER TABLE dialer_campaign_import_columns
  ADD COLUMN mapped_field_id BIGINT UNSIGNED NULL AFTER mapped_field_key;
-- 2) backfill determinístico (mapped_field_key + campanha do import -> field.id)
UPDATE dialer_campaign_import_columns ic
  JOIN dialer_campaign_imports im ON im.id = ic.import_id
  JOIN dialer_campaign_fields f
    ON f.campaign_id = im.campaign_id AND f.field_key = ic.mapped_field_key
  SET ic.mapped_field_id = f.id
  WHERE ic.mapped_as = 'CUSTOM_FIELD' AND ic.mapped_field_key IS NOT NULL;
-- 3) FK + drop da coluna textual
ALTER TABLE dialer_campaign_import_columns
  ADD CONSTRAINT fk_dialer_import_columns_field
  FOREIGN KEY (mapped_field_id) REFERENCES dialer_campaign_fields(id)
  ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE dialer_campaign_import_columns DROP COLUMN mapped_field_key;
-- 4) remove field_key da tabela de campos
ALTER TABLE dialer_campaign_fields DROP INDEX uk_dialer_campaign_fields_key;
ALTER TABLE dialer_campaign_fields DROP COLUMN field_key;
