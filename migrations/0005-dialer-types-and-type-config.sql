-- =============================================================================
-- EzCall v2 - Discador - Migration 0005: tipos de discador + type_config
-- =============================================================================
-- Remapeia dialer_type para PREDICTIVE|AUTOMATIC|URA e adiciona type_config (JSON)
-- em dialer_campaign_settings (config type-specific aditiva).
-- Idempotente via INFORMATION_SCHEMA + PREPARE. Cada statement termina em ';'
-- (o runner umzug divide por ';'). Schema fixo 'ezcall'. MariaDB: JSON = LONGTEXT.
-- =============================================================================

SET @col_exists := (
  SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS
  WHERE TABLE_SCHEMA = 'ezcall' AND TABLE_NAME = 'dialer_campaign_settings'
    AND COLUMN_NAME = 'type_config'
);

SET @sql := IF(@col_exists = 0,
  'ALTER TABLE dialer_campaign_settings ADD COLUMN type_config JSON NULL AFTER dialer_type',
  'SELECT 1'
);

PREPARE stmt FROM @sql;

EXECUTE stmt;

DEALLOCATE PREPARE stmt;

UPDATE dialer_campaign_settings
  SET dialer_type = 'PREDICTIVE'
  WHERE dialer_type NOT IN ('PREDICTIVE', 'AUTOMATIC', 'URA');

ALTER TABLE dialer_campaign_settings
  MODIFY COLUMN dialer_type VARCHAR(30) NOT NULL DEFAULT 'PREDICTIVE'
  COMMENT 'PREDICTIVE, AUTOMATIC, URA';
