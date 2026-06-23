-- =============================================================================
-- EzCall v2 - Discador - Migration 0006: janela de operação (dayparting)
-- =============================================================================
-- Adiciona schedule (JSON) em dialer_campaign_settings: { enabled, days[], start, end }.
-- Governa QUANDO a campanha pode discar (dias da semana + janela de horário, mesmo dia).
-- NULL/enabled=false => sem restrição (24/7, comportamento atual).
-- Idempotente via INFORMATION_SCHEMA + PREPARE. Cada statement termina em ';'
-- (o runner umzug divide por ';'). Schema fixo 'ezcall'. MariaDB: JSON = LONGTEXT.
-- =============================================================================

SET @col_exists := (
  SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS
  WHERE TABLE_SCHEMA = 'ezcall' AND TABLE_NAME = 'dialer_campaign_settings'
    AND COLUMN_NAME = 'schedule'
);

SET @sql := IF(@col_exists = 0,
  'ALTER TABLE dialer_campaign_settings ADD COLUMN schedule JSON NULL AFTER type_config',
  'SELECT 1'
);

PREPARE stmt FROM @sql;

EXECUTE stmt;

DEALLOCATE PREPARE stmt;
