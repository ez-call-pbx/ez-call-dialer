-- =============================================================================
-- EzCall v2 - Discador Preditivo - Frente B (wrap-up forçado)
-- Migration 0003: parâmetro pause_all_queues em dialer_campaign_settings
-- =============================================================================
--
-- Controla, ao travar o agente para tabulação (QueuePause via AMI), se ele é pausado em
-- TODAS as filas que atende (=1, wrap-up típico, isolamento total) ou só na fila da campanha
-- que originou a chamada (=0, respeita multi-campanha/receptivo).
--
-- Default 1 (todas) — comportamento mais seguro contra a chamada-fantasma.
-- Idempotente via INFORMATION_SCHEMA + PREPARE. Cada statement termina em ';' (runner divide por ';').
-- =============================================================================

SET @col_exists := (
  SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS
  WHERE TABLE_SCHEMA = 'ezcall' AND TABLE_NAME = 'dialer_campaign_settings'
    AND COLUMN_NAME = 'pause_all_queues'
);

SET @sql := IF(@col_exists = 0,
  'ALTER TABLE dialer_campaign_settings ADD COLUMN pause_all_queues TINYINT(1) NOT NULL DEFAULT 1 AFTER min_available_agents',
  'SELECT 1'
);

PREPARE stmt FROM @sql;

EXECUTE stmt;

DEALLOCATE PREPARE stmt;
