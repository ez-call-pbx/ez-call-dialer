-- =============================================================================
-- EzCall v2 - Discador Preditivo - Frente A (instrumentação temporal)
-- Migration 0002: colunas de TEMPO NA FILA em dialer_campaign_call_attempts
-- =============================================================================
--
-- Mede quanto tempo o caller ficou na fila antes de ser atendido ou abandonar — base do
-- "tempo médio de abandono" e "tempo médio de espera atendida" (KPIs de qualidade).
--
--   queue_joined_at    = momento do QueueCallerJoin (caller entrou na fila)
--   queue_wait_seconds = tempo entre entrar na fila e sair dela (atendimento OU abandono)
--
-- As demais métricas temporais (ring_seconds, total_seconds, bridged_at, hangup_cause) usam
-- colunas que JÁ existiam na 0001 — não precisam de migration.
--
-- Idempotente via INFORMATION_SCHEMA + PREPARE (MySQL 8 não tem ADD COLUMN IF NOT EXISTS).
-- NB: cada statement TERMINA em ';' — o runner (splitStatements) divide por ';'.
-- =============================================================================

SET @col_exists := (
  SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS
  WHERE TABLE_SCHEMA = 'ezcall' AND TABLE_NAME = 'dialer_campaign_call_attempts'
    AND COLUMN_NAME = 'queue_joined_at'
);

SET @sql := IF(@col_exists = 0,
  'ALTER TABLE dialer_campaign_call_attempts ADD COLUMN queue_joined_at DATETIME(3) NULL AFTER answered_at',
  'SELECT 1'
);

PREPARE stmt FROM @sql;

EXECUTE stmt;

DEALLOCATE PREPARE stmt;

SET @col2_exists := (
  SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS
  WHERE TABLE_SCHEMA = 'ezcall' AND TABLE_NAME = 'dialer_campaign_call_attempts'
    AND COLUMN_NAME = 'queue_wait_seconds'
);

SET @sql2 := IF(@col2_exists = 0,
  'ALTER TABLE dialer_campaign_call_attempts ADD COLUMN queue_wait_seconds INT UNSIGNED NULL AFTER ring_seconds',
  'SELECT 1'
);

PREPARE stmt2 FROM @sql2;

EXECUTE stmt2;

DEALLOCATE PREPARE stmt2;
