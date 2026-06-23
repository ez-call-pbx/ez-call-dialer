-- =============================================================================
-- EzCall v2 - Discador Preditivo - Fase 1 - SEED de teste manual (dados reais)
-- =============================================================================
-- Dados reais do ambiente (confirmados no banco em 2026-05-27):
--   - project_id = 1  (Suporte)
--   - agent_id   = 2  / extension = '6666'  (Ramal 6666, active e ONLINE/IDLE)
--   - queue_name = '100'  (fila do Asterisk de homologação)
--   - telefone REAL autorizado p/ discar = 34991922846 (lead 1, prioridade 1)
--   - demais telefones são placeholders (não discar) p/ os Cenários B/C futuros
--
-- Reexecutável: deleta a campanha de teste anterior (pelo external nome) antes de inserir.
-- =============================================================================

SET NAMES utf8mb4;
SET time_zone = '-03:00';

START TRANSACTION;

-- Limpeza idempotente da campanha de teste anterior (cascateia? NÃO — FKs são RESTRICT).
-- Removemos na ordem inversa de dependência, filtrando pela campanha de teste.
SET @old_campaign := (SELECT id FROM dialer_campaigns WHERE name = 'Teste Manual - Discador Preditivo' LIMIT 1);

DELETE cca FROM dialer_campaign_call_attempts cca WHERE cca.campaign_id = @old_campaign;
DELETE dq  FROM dialer_campaign_dial_queue dq     WHERE dq.campaign_id = @old_campaign;
DELETE cfv FROM dialer_campaign_field_values cfv
    INNER JOIN dialer_campaign_leads l ON l.id = cfv.lead_id WHERE l.campaign_id = @old_campaign;
DELETE clp FROM dialer_campaign_lead_phones clp
    INNER JOIN dialer_campaign_leads l ON l.id = clp.lead_id WHERE l.campaign_id = @old_campaign;
DELETE cl  FROM dialer_campaign_leads cl          WHERE cl.campaign_id = @old_campaign;
DELETE cf  FROM dialer_campaign_fields cf         WHERE cf.campaign_id = @old_campaign;
DELETE ci  FROM dialer_campaign_import_columns ci
    INNER JOIN dialer_campaign_imports imp ON imp.id = ci.import_id WHERE imp.campaign_id = @old_campaign;
DELETE imp FROM dialer_campaign_imports imp       WHERE imp.campaign_id = @old_campaign;
DELETE cli FROM dialer_campaign_lists cli         WHERE cli.campaign_id = @old_campaign;
DELETE cd  FROM dialer_campaign_dispositions cd   WHERE cd.campaign_id = @old_campaign;
DELETE ca  FROM dialer_campaign_agents ca         WHERE ca.campaign_id = @old_campaign;
DELETE cs  FROM dialer_campaign_settings cs       WHERE cs.campaign_id = @old_campaign;
DELETE c   FROM dialer_campaigns c                WHERE c.id = @old_campaign;

-- -----------------------------------------------------------------------------
-- Campanha preditiva ATIVA no projeto 1 (Suporte), fila 100
-- -----------------------------------------------------------------------------
INSERT INTO dialer_campaigns (project_id, name, description, queue_name, status, starts_at)
VALUES (1, 'Teste Manual - Discador Preditivo',
        'Campanha inserida manualmente para validar o engine (Fase 1)', '100', 'ACTIVE', NOW(3));
SET @campaign_id := LAST_INSERT_ID();

INSERT INTO dialer_campaign_settings (
    campaign_id, dialer_type, aggressiveness_level, max_attempts_per_phone,
    retry_interval_minutes, call_timeout_seconds, wrapup_time_seconds,
    max_parallel_calls, min_available_agents
) VALUES (@campaign_id, 'PREDICTIVE', 1.00, 2, 1, 30, 0, 2, 1);

INSERT INTO dialer_campaign_dispositions (
    campaign_id, name, action, is_success, is_final, requires_callback, blocks_lead, blocks_phone, status, display_order
) VALUES
    (@campaign_id, 'Contato realizado com sucesso', 'SUCCESS',          1, 1, 0, 0, 0, 'ACTIVE', 1),
    (@campaign_id, 'Agendar retorno',               'CALLBACK',         0, 0, 1, 0, 0, 'ACTIVE', 2),
    (@campaign_id, 'Não atende',                    'RETRY_NEXT_PHONE', 0, 0, 0, 0, 0, 'ACTIVE', 3),
    (@campaign_id, 'Número inválido',               'INVALID_NUMBER',   0, 0, 0, 0, 1, 'ACTIVE', 4),
    (@campaign_id, 'Sem interesse',                 'FINISH',           0, 1, 0, 0, 0, 'ACTIVE', 5);

-- Agente REAL: id 2 / ramal 6666 (online/IDLE)
INSERT INTO dialer_campaign_agents (campaign_id, agent_id, extension, status)
VALUES (@campaign_id, 2, '6666', 'ACTIVE');

INSERT INTO dialer_campaign_lists (campaign_id, name, original_filename, status, total_rows, valid_rows, invalid_rows)
VALUES (@campaign_id, 'Lista Inserção Manual', 'manual_seed.sql', 'READY', 2, 2, 0);
SET @list_id := LAST_INSERT_ID();

INSERT INTO dialer_campaign_fields (
    campaign_id, field_key, field_label, field_type, source,
    is_visible_to_agent, is_editable_by_agent, is_required_on_tabulation, field_order, status
) VALUES
    (@campaign_id, 'cidade', 'Cidade', 'TEXT', 'IMPORTED', 1, 0, 0, 1, 'ACTIVE'),
    (@campaign_id, 'observacao_atendente', 'Observação do atendente', 'TEXTAREA', 'CUSTOM', 1, 1, 0, 2, 'ACTIVE');
SET @field_city := (SELECT id FROM dialer_campaign_fields WHERE campaign_id = @campaign_id AND field_key = 'cidade');

-- -----------------------------------------------------------------------------
-- Lead 1 — DOIS telefones. Prioridade 1 = NÚMERO REAL autorizado (34991922846).
-- -----------------------------------------------------------------------------
INSERT INTO dialer_campaign_leads (campaign_id, list_id, external_reference, name, status)
VALUES (@campaign_id, @list_id, 'MANUAL-001', 'Lead Teste Um', 'READY');
SET @lead_1 := LAST_INSERT_ID();

INSERT INTO dialer_campaign_lead_phones (lead_id, phone, phone_normalized, phone_type, priority_order, status, is_valid)
VALUES
    (@lead_1, '34991922846', '34991922846', 'MOBILE', 1, 'AVAILABLE', 1),  -- REAL
    (@lead_1, '34000000002', '34000000002', 'MOBILE', 2, 'AVAILABLE', 1);  -- placeholder (Cenário B/C)
SET @lead_1_phone_1 := (SELECT id FROM dialer_campaign_lead_phones WHERE lead_id = @lead_1 AND priority_order = 1);
SET @lead_1_phone_2 := (SELECT id FROM dialer_campaign_lead_phones WHERE lead_id = @lead_1 AND priority_order = 2);

INSERT INTO dialer_campaign_field_values (lead_id, field_id, value_text, source)
VALUES (@lead_1, @field_city, 'Uberlândia', 'IMPORT');

-- -----------------------------------------------------------------------------
-- Lead 2 — UM telefone (placeholder, não discar nesta validação inicial).
-- -----------------------------------------------------------------------------
INSERT INTO dialer_campaign_leads (campaign_id, list_id, external_reference, name, status)
VALUES (@campaign_id, @list_id, 'MANUAL-002', 'Lead Teste Dois', 'READY');
SET @lead_2 := LAST_INSERT_ID();

INSERT INTO dialer_campaign_lead_phones (lead_id, phone, phone_normalized, phone_type, priority_order, status, is_valid)
VALUES (@lead_2, '34000000003', '34000000003', 'MOBILE', 1, 'AVAILABLE', 1);
SET @lead_2_phone_1 := (SELECT id FROM dialer_campaign_lead_phones WHERE lead_id = @lead_2 AND priority_order = 1);

INSERT INTO dialer_campaign_field_values (lead_id, field_id, value_text, source)
VALUES (@lead_2, @field_city, 'Araguari', 'IMPORT');

-- -----------------------------------------------------------------------------
-- Fila: uma entrada por telefone. O engine reserva 1 por lead por vez.
-- -----------------------------------------------------------------------------
INSERT INTO dialer_campaign_dial_queue (campaign_id, lead_id, phone_id, priority, status, available_at, attempts_count, max_attempts)
VALUES
    (@campaign_id, @lead_1, @lead_1_phone_1, 100, 'PENDING', NOW(3), 0, 2),
    (@campaign_id, @lead_1, @lead_1_phone_2, 100, 'PENDING', NOW(3), 0, 2),
    (@campaign_id, @lead_2, @lead_2_phone_1, 100, 'PENDING', NOW(3), 0, 2);

COMMIT;

-- Conferência
SELECT id, project_id, name, queue_name, status FROM dialer_campaigns WHERE id = @campaign_id;
SELECT id, lead_id, phone_normalized, priority_order, status FROM dialer_campaign_lead_phones
    WHERE lead_id IN (@lead_1, @lead_2) ORDER BY lead_id, priority_order;
SELECT id, campaign_id, lead_id, phone_id, status, priority FROM dialer_campaign_dial_queue
    WHERE campaign_id = @campaign_id ORDER BY lead_id, id;
