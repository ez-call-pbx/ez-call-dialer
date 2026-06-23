-- Reciclagem de leads sem-sucesso. Sem .down.sql (migrator faz glob; down viraria fantasma).
-- Reversão manual: DROP TABLE dialer_campaign_recycles; DROP COLUMN is_recyclable/current_recycle_id/recycle_id.

CREATE TABLE IF NOT EXISTS dialer_campaign_recycles (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
    campaign_id BIGINT UNSIGNED NOT NULL,
    criteria JSON NULL COMMENT 'desfechos/dispositions selecionados na operação',
    leads_count INT UNSIGNED NOT NULL DEFAULT 0 COMMENT 'leads re-ativados (estático)',
    created_by INT NULL COMMENT 'FK lógica -> admin users.id',
    created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    PRIMARY KEY (id),
    INDEX idx_dialer_campaign_recycles_campaign (campaign_id, created_at),
    CONSTRAINT fk_dialer_campaign_recycles_campaign
        FOREIGN KEY (campaign_id) REFERENCES dialer_campaigns(id)
        ON DELETE RESTRICT ON UPDATE CASCADE
);

ALTER TABLE dialer_campaign_dispositions
  ADD COLUMN is_recyclable TINYINT(1) NOT NULL DEFAULT 0 AFTER requires_callback;

ALTER TABLE dialer_campaign_leads
  ADD COLUMN current_recycle_id BIGINT UNSIGNED NULL DEFAULT NULL AFTER current_disposition_id;

ALTER TABLE dialer_campaign_call_attempts
  ADD COLUMN recycle_id BIGINT UNSIGNED NULL DEFAULT NULL AFTER disposition_id;

CREATE INDEX idx_dialer_campaign_call_attempts_recycle
  ON dialer_campaign_call_attempts (recycle_id);
