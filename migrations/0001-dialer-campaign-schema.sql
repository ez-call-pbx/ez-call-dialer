-- =============================================================================
-- EzCall v2 - Discador Preditivo - Fase 1 - Schema operacional
-- Migration 0001: cria as 18 tabelas dialer_campaign_*
-- Target: MySQL 8.0+ / InnoDB / utf8mb4
-- =============================================================================
--
-- Ajustes vs handoff original (ver memória project_dialer_campaign_schema_phase1):
--   - Prefixo dialer_campaign_* (handoff usava campaign_*).
--   - dialer_campaign_dialer_settings -> dialer_campaign_settings.
--   - PKs próprias BIGINT UNSIGNED; project_id/agent_id INT (signed) para casar
--     com projects.id/agents.id existentes (que são INT signed).
--   - Sem FK física para projects/agents — só FK lógica.
--   - Timestamps geridos pelo banco (DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE).
--
-- Limitação do runner: NÃO usar DELIMITER/procedures/triggers aqui (o split de
-- statements do migrator quebra em ';'). Só DDL simples (CREATE/ALTER TABLE).
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. Campanhas
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS dialer_campaigns (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
    project_id INT NOT NULL COMMENT 'FK lógica -> projects.id (INT signed; sem constraint física)',
    name VARCHAR(200) NOT NULL,
    description TEXT NULL,
    queue_name VARCHAR(80) NULL,
    integration_url VARCHAR(500) NULL,
    integration_enabled TINYINT(1) NOT NULL DEFAULT 0,
    status VARCHAR(30) NOT NULL DEFAULT 'DRAFT'
        COMMENT 'DRAFT, ACTIVE, PAUSED, FINISHED, ARCHIVED',
    starts_at DATETIME(3) NULL,
    ends_at DATETIME(3) NULL,
    created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3)
        ON UPDATE CURRENT_TIMESTAMP(3),
    PRIMARY KEY (id),
    INDEX idx_dialer_campaigns_project_status (project_id, status),
    INDEX idx_dialer_campaigns_operational (status, starts_at, ends_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- -----------------------------------------------------------------------------
-- 2. Configuração de discagem: relação 1:1 com campanha
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS dialer_campaign_settings (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
    campaign_id BIGINT UNSIGNED NOT NULL,
    dialer_type VARCHAR(30) NOT NULL DEFAULT 'PREDICTIVE'
        COMMENT 'PREVIEW, POWER, PREDICTIVE',
    aggressiveness_level DECIMAL(5,2) NOT NULL DEFAULT 1.00
        COMMENT 'Multiplicador inicial de chamadas por agente disponível',
    max_attempts_per_phone SMALLINT UNSIGNED NOT NULL DEFAULT 3,
    retry_interval_minutes INT UNSIGNED NOT NULL DEFAULT 60,
    call_timeout_seconds INT UNSIGNED NOT NULL DEFAULT 30,
    wrapup_time_seconds INT UNSIGNED NOT NULL DEFAULT 0,
    max_parallel_calls INT UNSIGNED NULL,
    min_available_agents INT UNSIGNED NOT NULL DEFAULT 1,
    callbacks_priority INT NOT NULL DEFAULT 1000,
    regular_priority INT NOT NULL DEFAULT 100,
    is_enabled TINYINT(1) NOT NULL DEFAULT 1,
    created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3)
        ON UPDATE CURRENT_TIMESTAMP(3),
    PRIMARY KEY (id),
    UNIQUE KEY uk_dialer_campaign_settings_campaign (campaign_id),
    CONSTRAINT fk_dialer_campaign_settings_campaign
        FOREIGN KEY (campaign_id) REFERENCES dialer_campaigns(id)
        ON DELETE RESTRICT ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- -----------------------------------------------------------------------------
-- 3. Listas / mailings
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS dialer_campaign_lists (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
    campaign_id BIGINT UNSIGNED NOT NULL,
    name VARCHAR(200) NOT NULL,
    original_filename VARCHAR(255) NULL,
    status VARCHAR(30) NOT NULL DEFAULT 'PENDING'
        COMMENT 'PENDING, PROCESSING, READY, PAUSED, FINISHED, FAILED, ARCHIVED',
    total_rows INT UNSIGNED NOT NULL DEFAULT 0,
    valid_rows INT UNSIGNED NOT NULL DEFAULT 0,
    invalid_rows INT UNSIGNED NOT NULL DEFAULT 0,
    created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3)
        ON UPDATE CURRENT_TIMESTAMP(3),
    PRIMARY KEY (id),
    INDEX idx_dialer_campaign_lists_campaign_status (campaign_id, status),
    CONSTRAINT fk_dialer_campaign_lists_campaign
        FOREIGN KEY (campaign_id) REFERENCES dialer_campaigns(id)
        ON DELETE RESTRICT ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS dialer_campaign_imports (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
    campaign_id BIGINT UNSIGNED NOT NULL,
    list_id BIGINT UNSIGNED NOT NULL,
    filename VARCHAR(255) NOT NULL,
    file_reference VARCHAR(500) NULL
        COMMENT 'Caminho/storage key caso upload seja implementado',
    status VARCHAR(30) NOT NULL DEFAULT 'UPLOADED'
        COMMENT 'UPLOADED, MAPPED, PROCESSING, COMPLETED, FAILED, CANCELED',
    mapping_config JSON NULL,
    total_rows INT UNSIGNED NOT NULL DEFAULT 0,
    processed_rows INT UNSIGNED NOT NULL DEFAULT 0,
    valid_rows INT UNSIGNED NOT NULL DEFAULT 0,
    invalid_rows INT UNSIGNED NOT NULL DEFAULT 0,
    started_at DATETIME(3) NULL,
    finished_at DATETIME(3) NULL,
    created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3)
        ON UPDATE CURRENT_TIMESTAMP(3),
    PRIMARY KEY (id),
    INDEX idx_dialer_campaign_imports_list_status (list_id, status),
    INDEX idx_dialer_campaign_imports_campaign_created (campaign_id, created_at),
    CONSTRAINT fk_dialer_campaign_imports_campaign
        FOREIGN KEY (campaign_id) REFERENCES dialer_campaigns(id)
        ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT fk_dialer_campaign_imports_list
        FOREIGN KEY (list_id) REFERENCES dialer_campaign_lists(id)
        ON DELETE RESTRICT ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS dialer_campaign_import_columns (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
    import_id BIGINT UNSIGNED NOT NULL,
    original_column_name VARCHAR(200) NOT NULL,
    mapped_as VARCHAR(40) NOT NULL
        COMMENT 'NAME, DOCUMENT, EMAIL, PHONE, EXTERNAL_REFERENCE, CUSTOM_FIELD, IGNORE',
    mapped_field_key VARCHAR(100) NULL,
    phone_priority SMALLINT UNSIGNED NULL,
    is_required TINYINT(1) NOT NULL DEFAULT 0,
    column_order INT UNSIGNED NOT NULL DEFAULT 0,
    created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    PRIMARY KEY (id),
    UNIQUE KEY uk_dialer_campaign_import_column (import_id, original_column_name),
    INDEX idx_dialer_campaign_import_columns_mapping (import_id, mapped_as),
    CONSTRAINT fk_dialer_campaign_import_columns_import
        FOREIGN KEY (import_id) REFERENCES dialer_campaign_imports(id)
        ON DELETE CASCADE ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS dialer_campaign_import_errors (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
    import_id BIGINT UNSIGNED NOT NULL,
    `row_number` INT UNSIGNED NULL,
    error_type VARCHAR(40) NOT NULL
        COMMENT 'MISSING_PHONE, INVALID_PHONE, INVALID_FIELD, DUPLICATE_ROW, UNKNOWN',
    error_message VARCHAR(500) NOT NULL,
    raw_data JSON NULL,
    created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    PRIMARY KEY (id),
    INDEX idx_dialer_campaign_import_errors_import_type (import_id, error_type),
    CONSTRAINT fk_dialer_campaign_import_errors_import
        FOREIGN KEY (import_id) REFERENCES dialer_campaign_imports(id)
        ON DELETE CASCADE ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- -----------------------------------------------------------------------------
-- 4. Leads operacionais e telefones
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS dialer_campaign_leads (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
    campaign_id BIGINT UNSIGNED NOT NULL,
    list_id BIGINT UNSIGNED NOT NULL,
    import_id BIGINT UNSIGNED NULL,
    external_reference VARCHAR(150) NULL,
    name VARCHAR(200) NULL,
    document VARCHAR(30) NULL,
    document_normalized VARCHAR(30) NULL,
    email VARCHAR(150) NULL,
    status VARCHAR(30) NOT NULL DEFAULT 'IMPORTED'
        COMMENT 'IMPORTED, READY, DIALING, IN_ATTENDANCE, SCHEDULED, COMPLETED, BLOCKED, INVALID',
    current_disposition_id BIGINT UNSIGNED NULL,
    successful_phone_id BIGINT UNSIGNED NULL,
    successful_attempt_id BIGINT UNSIGNED NULL,
    successful_at DATETIME(3) NULL,
    attempts_count INT UNSIGNED NOT NULL DEFAULT 0,
    last_attempt_at DATETIME(3) NULL,
    next_attempt_at DATETIME(3) NULL,
    completed_at DATETIME(3) NULL,
    created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3)
        ON UPDATE CURRENT_TIMESTAMP(3),
    PRIMARY KEY (id),
    INDEX idx_dialer_campaign_leads_campaign_status (campaign_id, status),
    INDEX idx_dialer_campaign_leads_list_status (list_id, status),
    INDEX idx_dialer_campaign_leads_document (campaign_id, document_normalized),
    INDEX idx_dialer_campaign_leads_external_ref (campaign_id, external_reference),
    INDEX idx_dialer_campaign_leads_next_attempt (campaign_id, status, next_attempt_at),
    CONSTRAINT fk_dialer_campaign_leads_campaign
        FOREIGN KEY (campaign_id) REFERENCES dialer_campaigns(id)
        ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT fk_dialer_campaign_leads_list
        FOREIGN KEY (list_id) REFERENCES dialer_campaign_lists(id)
        ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT fk_dialer_campaign_leads_import
        FOREIGN KEY (import_id) REFERENCES dialer_campaign_imports(id)
        ON DELETE SET NULL ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS dialer_campaign_lead_phones (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
    lead_id BIGINT UNSIGNED NOT NULL,
    phone VARCHAR(30) NOT NULL,
    phone_normalized VARCHAR(30) NOT NULL,
    phone_type VARCHAR(20) NOT NULL DEFAULT 'UNKNOWN'
        COMMENT 'MOBILE, LANDLINE, WHATSAPP, UNKNOWN',
    priority_order SMALLINT UNSIGNED NOT NULL DEFAULT 1,
    status VARCHAR(30) NOT NULL DEFAULT 'AVAILABLE'
        COMMENT 'AVAILABLE, DIALING, ANSWERED, NO_ANSWER, BUSY, FAILED, INVALID, BLOCKED, SKIPPED',
    is_valid TINYINT(1) NOT NULL DEFAULT 1,
    is_blocked TINYINT(1) NOT NULL DEFAULT 0,
    attempts_count INT UNSIGNED NOT NULL DEFAULT 0,
    last_attempt_at DATETIME(3) NULL,
    next_attempt_at DATETIME(3) NULL,
    successful_at DATETIME(3) NULL,
    created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3)
        ON UPDATE CURRENT_TIMESTAMP(3),
    PRIMARY KEY (id),
    UNIQUE KEY uk_dialer_campaign_lead_phone (lead_id, phone_normalized),
    INDEX idx_dialer_campaign_lead_phones_lead_priority (lead_id, priority_order),
    INDEX idx_dialer_campaign_lead_phones_available (lead_id, status, is_valid, is_blocked, next_attempt_at),
    INDEX idx_dialer_campaign_lead_phones_number (phone_normalized),
    CONSTRAINT fk_dialer_campaign_lead_phones_lead
        FOREIGN KEY (lead_id) REFERENCES dialer_campaign_leads(id)
        ON DELETE RESTRICT ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- -----------------------------------------------------------------------------
-- 5. Campos dinâmicos da campanha e valores importados
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS dialer_campaign_fields (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
    campaign_id BIGINT UNSIGNED NOT NULL,
    field_key VARCHAR(100) NOT NULL,
    field_label VARCHAR(150) NOT NULL,
    field_type VARCHAR(30) NOT NULL DEFAULT 'TEXT'
        COMMENT 'TEXT, NUMBER, DATE, DATETIME, BOOLEAN, EMAIL, DOCUMENT, SELECT, TEXTAREA',
    source VARCHAR(20) NOT NULL DEFAULT 'CUSTOM'
        COMMENT 'IMPORTED, CUSTOM',
    options JSON NULL,
    is_visible_to_agent TINYINT(1) NOT NULL DEFAULT 1,
    is_editable_by_agent TINYINT(1) NOT NULL DEFAULT 1,
    is_required_on_tabulation TINYINT(1) NOT NULL DEFAULT 0,
    field_order INT UNSIGNED NOT NULL DEFAULT 0,
    status VARCHAR(20) NOT NULL DEFAULT 'ACTIVE'
        COMMENT 'ACTIVE, INACTIVE, REMOVED',
    created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3)
        ON UPDATE CURRENT_TIMESTAMP(3),
    PRIMARY KEY (id),
    UNIQUE KEY uk_dialer_campaign_fields_key (campaign_id, field_key),
    INDEX idx_dialer_campaign_fields_agent_view (campaign_id, status, is_visible_to_agent, field_order),
    CONSTRAINT fk_dialer_campaign_fields_campaign
        FOREIGN KEY (campaign_id) REFERENCES dialer_campaigns(id)
        ON DELETE RESTRICT ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS dialer_campaign_field_values (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
    lead_id BIGINT UNSIGNED NOT NULL,
    field_id BIGINT UNSIGNED NOT NULL,
    value_text TEXT NULL,
    value_number DECIMAL(15,4) NULL,
    value_date DATE NULL,
    value_datetime DATETIME(3) NULL,
    value_boolean TINYINT(1) NULL,
    source VARCHAR(20) NOT NULL DEFAULT 'IMPORT'
        COMMENT 'IMPORT, ADMIN, SYSTEM',
    created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3)
        ON UPDATE CURRENT_TIMESTAMP(3),
    PRIMARY KEY (id),
    UNIQUE KEY uk_dialer_campaign_field_value (lead_id, field_id),
    INDEX idx_dialer_campaign_field_values_field (field_id),
    CONSTRAINT fk_dialer_campaign_field_values_lead
        FOREIGN KEY (lead_id) REFERENCES dialer_campaign_leads(id)
        ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT fk_dialer_campaign_field_values_field
        FOREIGN KEY (field_id) REFERENCES dialer_campaign_fields(id)
        ON DELETE RESTRICT ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- -----------------------------------------------------------------------------
-- 6. Qualificações/tabulações e agentes
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS dialer_campaign_dispositions (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
    campaign_id BIGINT UNSIGNED NOT NULL,
    name VARCHAR(150) NOT NULL,
    action VARCHAR(40) NOT NULL DEFAULT 'NONE'
        COMMENT 'NONE, SUCCESS, FINISH, CALLBACK, RETRY_NEXT_PHONE, BLOCK_LEAD, BLOCK_PHONE, INVALID_NUMBER',
    is_success TINYINT(1) NOT NULL DEFAULT 0,
    is_final TINYINT(1) NOT NULL DEFAULT 0,
    requires_callback TINYINT(1) NOT NULL DEFAULT 0,
    blocks_lead TINYINT(1) NOT NULL DEFAULT 0,
    blocks_phone TINYINT(1) NOT NULL DEFAULT 0,
    status VARCHAR(20) NOT NULL DEFAULT 'ACTIVE'
        COMMENT 'ACTIVE, INACTIVE',
    display_order INT UNSIGNED NOT NULL DEFAULT 0,
    created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3)
        ON UPDATE CURRENT_TIMESTAMP(3),
    PRIMARY KEY (id),
    INDEX idx_dialer_campaign_dispositions_available (campaign_id, status, display_order),
    CONSTRAINT fk_dialer_campaign_dispositions_campaign
        FOREIGN KEY (campaign_id) REFERENCES dialer_campaigns(id)
        ON DELETE RESTRICT ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS dialer_campaign_agents (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
    campaign_id BIGINT UNSIGNED NOT NULL,
    agent_id INT NOT NULL COMMENT 'FK lógica -> agents.id (INT signed; sem constraint física)',
    extension VARCHAR(20) NULL,
    status VARCHAR(20) NOT NULL DEFAULT 'ACTIVE'
        COMMENT 'ACTIVE, PAUSED, INACTIVE',
    created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3)
        ON UPDATE CURRENT_TIMESTAMP(3),
    PRIMARY KEY (id),
    UNIQUE KEY uk_dialer_campaign_agents_agent (campaign_id, agent_id),
    INDEX idx_dialer_campaign_agents_active (campaign_id, status, extension),
    CONSTRAINT fk_dialer_campaign_agents_campaign
        FOREIGN KEY (campaign_id) REFERENCES dialer_campaigns(id)
        ON DELETE RESTRICT ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- -----------------------------------------------------------------------------
-- 7. Callbacks/agendamentos
-- Criada antes da fila para permitir callback_id na fila.
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS dialer_campaign_callbacks (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
    campaign_id BIGINT UNSIGNED NOT NULL,
    lead_id BIGINT UNSIGNED NOT NULL,
    phone_id BIGINT UNSIGNED NULL,
    attendance_id BIGINT UNSIGNED NULL,
    disposition_id BIGINT UNSIGNED NULL,
    agent_id INT NULL COMMENT 'FK lógica -> agents.id',
    extension VARCHAR(20) NULL,
    scheduled_at DATETIME(3) NOT NULL,
    status VARCHAR(30) NOT NULL DEFAULT 'PENDING'
        COMMENT 'PENDING, QUEUED, DIALING, COMPLETED, CANCELED, EXPIRED',
    notes TEXT NULL,
    completed_at DATETIME(3) NULL,
    created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3)
        ON UPDATE CURRENT_TIMESTAMP(3),
    PRIMARY KEY (id),
    INDEX idx_dialer_campaign_callbacks_due (campaign_id, status, scheduled_at),
    INDEX idx_dialer_campaign_callbacks_agent_due (agent_id, status, scheduled_at),
    INDEX idx_dialer_campaign_callbacks_lead (lead_id, status),
    CONSTRAINT fk_dialer_campaign_callbacks_campaign
        FOREIGN KEY (campaign_id) REFERENCES dialer_campaigns(id)
        ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT fk_dialer_campaign_callbacks_lead
        FOREIGN KEY (lead_id) REFERENCES dialer_campaign_leads(id)
        ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT fk_dialer_campaign_callbacks_phone
        FOREIGN KEY (phone_id) REFERENCES dialer_campaign_lead_phones(id)
        ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT fk_dialer_campaign_callbacks_disposition
        FOREIGN KEY (disposition_id) REFERENCES dialer_campaign_dispositions(id)
        ON DELETE SET NULL ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- -----------------------------------------------------------------------------
-- 8. Fila operacional do discador
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS dialer_campaign_dial_queue (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
    campaign_id BIGINT UNSIGNED NOT NULL,
    lead_id BIGINT UNSIGNED NOT NULL,
    phone_id BIGINT UNSIGNED NOT NULL,
    callback_id BIGINT UNSIGNED NULL,
    callback_key BIGINT UNSIGNED GENERATED ALWAYS AS (COALESCE(callback_id, 0)) STORED
        COMMENT 'Usado para impedir duplicidade de item regular quando callback_id é NULL',
    priority INT NOT NULL DEFAULT 100
        COMMENT 'Maior número = maior prioridade; callbacks devem ter prioridade elevada',
    status VARCHAR(30) NOT NULL DEFAULT 'PENDING'
        COMMENT 'PENDING, RESERVED, DIALING, ANSWERED, FAILED, COMPLETED, CANCELED, SKIPPED',
    available_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    attempts_count INT UNSIGNED NOT NULL DEFAULT 0,
    max_attempts INT UNSIGNED NOT NULL DEFAULT 3,
    reserved_by VARCHAR(100) NULL,
    reserved_at DATETIME(3) NULL,
    reservation_expires_at DATETIME(3) NULL,
    last_attempt_id BIGINT UNSIGNED NULL,
    last_disposition_id BIGINT UNSIGNED NULL,
    created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3)
        ON UPDATE CURRENT_TIMESTAMP(3),
    PRIMARY KEY (id),
    UNIQUE KEY uk_dialer_campaign_dial_queue_phone_callback (campaign_id, lead_id, phone_id, callback_key),
    INDEX idx_dialer_campaign_dial_queue_next (campaign_id, status, available_at, priority, id),
    INDEX idx_dialer_campaign_dial_queue_reserved (status, reservation_expires_at),
    INDEX idx_dialer_campaign_dial_queue_lead_status (lead_id, status, available_at),
    INDEX idx_dialer_campaign_dial_queue_phone_status (phone_id, status),
    CONSTRAINT fk_dialer_campaign_dial_queue_campaign
        FOREIGN KEY (campaign_id) REFERENCES dialer_campaigns(id)
        ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT fk_dialer_campaign_dial_queue_lead
        FOREIGN KEY (lead_id) REFERENCES dialer_campaign_leads(id)
        ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT fk_dialer_campaign_dial_queue_phone
        FOREIGN KEY (phone_id) REFERENCES dialer_campaign_lead_phones(id)
        ON DELETE RESTRICT ON UPDATE CASCADE,
    -- callback_id é base da coluna gerada callback_key (COALESCE(callback_id,0) STORED).
    -- MySQL proíbe ON DELETE SET NULL / ON UPDATE CASCADE sobre coluna base de generated
    -- column (erro 1215). RESTRICT/RESTRICT também é semanticamente mais seguro aqui:
    -- não se apaga um callback que ainda tem item vivo na fila — cancela-se o item antes.
    CONSTRAINT fk_dialer_campaign_dial_queue_callback
        FOREIGN KEY (callback_id) REFERENCES dialer_campaign_callbacks(id)
        ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT fk_dialer_campaign_dial_queue_disposition
        FOREIGN KEY (last_disposition_id) REFERENCES dialer_campaign_dispositions(id)
        ON DELETE SET NULL ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- -----------------------------------------------------------------------------
-- 9. Tentativas originadas pelo motor
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS dialer_campaign_call_attempts (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
    campaign_id BIGINT UNSIGNED NOT NULL,
    lead_id BIGINT UNSIGNED NOT NULL,
    phone_id BIGINT UNSIGNED NOT NULL,
    dial_queue_id BIGINT UNSIGNED NOT NULL,
    callback_id BIGINT UNSIGNED NULL,
    agent_id INT NULL COMMENT 'FK lógica -> agents.id',
    extension VARCHAR(20) NULL,
    phone VARCHAR(30) NOT NULL,
    phone_normalized VARCHAR(30) NOT NULL,
    asterisk_action_id VARCHAR(100) NULL,
    asterisk_uniqueid VARCHAR(80) NULL,
    asterisk_linkedid VARCHAR(80) NULL,
    status VARCHAR(30) NOT NULL DEFAULT 'CREATED'
        COMMENT 'CREATED, ORIGINATED, RINGING, ANSWERED, BRIDGED, NO_ANSWER, BUSY, CONGESTION, FAILED, CANCELED, FINISHED',
    started_at DATETIME(3) NULL,
    ringing_at DATETIME(3) NULL,
    answered_at DATETIME(3) NULL,
    bridged_at DATETIME(3) NULL,
    ended_at DATETIME(3) NULL,
    ring_seconds INT UNSIGNED NOT NULL DEFAULT 0,
    talk_seconds INT UNSIGNED NOT NULL DEFAULT 0,
    total_seconds INT UNSIGNED NOT NULL DEFAULT 0,
    hangup_cause VARCHAR(100) NULL,
    failure_reason VARCHAR(255) NULL,
    disposition_id BIGINT UNSIGNED NULL,
    raw_payload JSON NULL,
    created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3)
        ON UPDATE CURRENT_TIMESTAMP(3),
    PRIMARY KEY (id),
    INDEX idx_dialer_campaign_call_attempts_campaign_created (campaign_id, created_at),
    INDEX idx_dialer_campaign_call_attempts_lead_created (lead_id, created_at),
    INDEX idx_dialer_campaign_call_attempts_queue (dial_queue_id, created_at),
    INDEX idx_dialer_campaign_call_attempts_uniqueid (asterisk_uniqueid),
    INDEX idx_dialer_campaign_call_attempts_linkedid (asterisk_linkedid),
    INDEX idx_dialer_campaign_call_attempts_status (campaign_id, status, created_at),
    CONSTRAINT fk_dialer_campaign_call_attempts_campaign
        FOREIGN KEY (campaign_id) REFERENCES dialer_campaigns(id)
        ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT fk_dialer_campaign_call_attempts_lead
        FOREIGN KEY (lead_id) REFERENCES dialer_campaign_leads(id)
        ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT fk_dialer_campaign_call_attempts_phone
        FOREIGN KEY (phone_id) REFERENCES dialer_campaign_lead_phones(id)
        ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT fk_dialer_campaign_call_attempts_queue
        FOREIGN KEY (dial_queue_id) REFERENCES dialer_campaign_dial_queue(id)
        ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT fk_dialer_campaign_call_attempts_callback
        FOREIGN KEY (callback_id) REFERENCES dialer_campaign_callbacks(id)
        ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT fk_dialer_campaign_call_attempts_disposition
        FOREIGN KEY (disposition_id) REFERENCES dialer_campaign_dispositions(id)
        ON DELETE SET NULL ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- -----------------------------------------------------------------------------
-- 10. Atendimento entregue ao agente e tabulação
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS dialer_campaign_attendances (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
    campaign_id BIGINT UNSIGNED NOT NULL,
    lead_id BIGINT UNSIGNED NOT NULL,
    phone_id BIGINT UNSIGNED NOT NULL,
    attempt_id BIGINT UNSIGNED NOT NULL,
    agent_id INT NOT NULL COMMENT 'FK lógica -> agents.id',
    extension VARCHAR(20) NULL,
    status VARCHAR(30) NOT NULL DEFAULT 'DELIVERED'
        COMMENT 'DELIVERED, IN_PROGRESS, TABULATING, COMPLETED, CANCELED',
    delivered_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    started_at DATETIME(3) NULL,
    tabulation_started_at DATETIME(3) NULL,
    finished_at DATETIME(3) NULL,
    created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3)
        ON UPDATE CURRENT_TIMESTAMP(3),
    PRIMARY KEY (id),
    UNIQUE KEY uk_dialer_campaign_attendances_attempt (attempt_id),
    INDEX idx_dialer_campaign_attendances_agent_status (agent_id, status, created_at),
    INDEX idx_dialer_campaign_attendances_campaign_status (campaign_id, status, created_at),
    INDEX idx_dialer_campaign_attendances_lead (lead_id, created_at),
    CONSTRAINT fk_dialer_campaign_attendances_campaign
        FOREIGN KEY (campaign_id) REFERENCES dialer_campaigns(id)
        ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT fk_dialer_campaign_attendances_lead
        FOREIGN KEY (lead_id) REFERENCES dialer_campaign_leads(id)
        ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT fk_dialer_campaign_attendances_phone
        FOREIGN KEY (phone_id) REFERENCES dialer_campaign_lead_phones(id)
        ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT fk_dialer_campaign_attendances_attempt
        FOREIGN KEY (attempt_id) REFERENCES dialer_campaign_call_attempts(id)
        ON DELETE RESTRICT ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS dialer_campaign_attendance_field_values (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
    attendance_id BIGINT UNSIGNED NOT NULL,
    field_id BIGINT UNSIGNED NOT NULL,
    value_text TEXT NULL,
    value_number DECIMAL(15,4) NULL,
    value_date DATE NULL,
    value_datetime DATETIME(3) NULL,
    value_boolean TINYINT(1) NULL,
    created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3)
        ON UPDATE CURRENT_TIMESTAMP(3),
    PRIMARY KEY (id),
    UNIQUE KEY uk_dialer_attendance_field_value (attendance_id, field_id),
    INDEX idx_dialer_attendance_field_values_field (field_id),
    CONSTRAINT fk_dialer_attendance_field_values_attendance
        FOREIGN KEY (attendance_id) REFERENCES dialer_campaign_attendances(id)
        ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT fk_dialer_attendance_field_values_field
        FOREIGN KEY (field_id) REFERENCES dialer_campaign_fields(id)
        ON DELETE RESTRICT ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS dialer_campaign_disposition_history (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
    campaign_id BIGINT UNSIGNED NOT NULL,
    lead_id BIGINT UNSIGNED NOT NULL,
    phone_id BIGINT UNSIGNED NULL,
    attempt_id BIGINT UNSIGNED NULL,
    attendance_id BIGINT UNSIGNED NULL,
    disposition_id BIGINT UNSIGNED NOT NULL,
    agent_id INT NULL COMMENT 'FK lógica -> agents.id',
    extension VARCHAR(20) NULL,
    notes TEXT NULL,
    created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    PRIMARY KEY (id),
    INDEX idx_dialer_disposition_history_campaign_created (campaign_id, created_at),
    INDEX idx_dialer_disposition_history_lead_created (lead_id, created_at),
    INDEX idx_dialer_disposition_history_agent_created (agent_id, created_at),
    INDEX idx_dialer_disposition_history_disposition_created (disposition_id, created_at),
    CONSTRAINT fk_dialer_disposition_history_campaign
        FOREIGN KEY (campaign_id) REFERENCES dialer_campaigns(id)
        ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT fk_dialer_disposition_history_lead
        FOREIGN KEY (lead_id) REFERENCES dialer_campaign_leads(id)
        ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT fk_dialer_disposition_history_phone
        FOREIGN KEY (phone_id) REFERENCES dialer_campaign_lead_phones(id)
        ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT fk_dialer_disposition_history_attempt
        FOREIGN KEY (attempt_id) REFERENCES dialer_campaign_call_attempts(id)
        ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT fk_dialer_disposition_history_attendance
        FOREIGN KEY (attendance_id) REFERENCES dialer_campaign_attendances(id)
        ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT fk_dialer_disposition_history_disposition
        FOREIGN KEY (disposition_id) REFERENCES dialer_campaign_dispositions(id)
        ON DELETE RESTRICT ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- -----------------------------------------------------------------------------
-- 11. Foreign keys tardias para referências circulares / ponteiros de estado
-- -----------------------------------------------------------------------------
ALTER TABLE dialer_campaign_leads
    ADD CONSTRAINT fk_dialer_campaign_leads_current_disposition
        FOREIGN KEY (current_disposition_id) REFERENCES dialer_campaign_dispositions(id)
        ON DELETE SET NULL ON UPDATE CASCADE,
    ADD CONSTRAINT fk_dialer_campaign_leads_successful_phone
        FOREIGN KEY (successful_phone_id) REFERENCES dialer_campaign_lead_phones(id)
        ON DELETE SET NULL ON UPDATE CASCADE,
    ADD CONSTRAINT fk_dialer_campaign_leads_successful_attempt
        FOREIGN KEY (successful_attempt_id) REFERENCES dialer_campaign_call_attempts(id)
        ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE dialer_campaign_dial_queue
    ADD CONSTRAINT fk_dialer_campaign_dial_queue_last_attempt
        FOREIGN KEY (last_attempt_id) REFERENCES dialer_campaign_call_attempts(id)
        ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE dialer_campaign_callbacks
    ADD CONSTRAINT fk_dialer_campaign_callbacks_attendance
        FOREIGN KEY (attendance_id) REFERENCES dialer_campaign_attendances(id)
        ON DELETE SET NULL ON UPDATE CASCADE;
