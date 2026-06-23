-- =============================================================================
-- EzCall v2 - Discador - SEED de validação ao vivo das Fases 3b (AUTOMATIC) e 3c (URA)
-- =============================================================================
-- Cria 2 campanhas de teste, ambas em status='PAUSED' (NÃO discam até você ativar).
-- Valide UMA de cada vez: ACTIVE → testa → volta a PAUSED → ativa a outra.
-- (Senão as duas discam o MESMO número real 34991922846 ao mesmo tempo.)
--
-- Dados reais (iguais ao seed preditivo manual-test-seed.sql):
--   project_id=1 (Suporte) · agent_id=2 / extension '6666' · número REAL 34991922846
--   URA: ivr_id=1 (ivr-1, "URA-teste") · trunk_prefix '55360120' · did '32187099'
--
-- Reexecutável: deleta as 2 campanhas de teste (por nome) antes de inserir.
-- =============================================================================

SET NAMES utf8mb4;
SET time_zone = '-03:00';

START TRANSACTION;

-- ── Limpeza idempotente das 2 campanhas (FKs RESTRICT → ordem inversa) ──
DROP TEMPORARY TABLE IF EXISTS _seed_camps;
CREATE TEMPORARY TABLE _seed_camps (id BIGINT UNSIGNED);
INSERT INTO _seed_camps SELECT id FROM dialer_campaigns
  WHERE name IN ('Teste Manual - Automatico', 'Teste Manual - URA');

DELETE cca FROM dialer_campaign_call_attempts cca WHERE cca.campaign_id IN (SELECT id FROM _seed_camps);
DELETE dq  FROM dialer_campaign_dial_queue dq     WHERE dq.campaign_id IN (SELECT id FROM _seed_camps);
DELETE clp FROM dialer_campaign_lead_phones clp
    INNER JOIN dialer_campaign_leads l ON l.id = clp.lead_id WHERE l.campaign_id IN (SELECT id FROM _seed_camps);
DELETE cl  FROM dialer_campaign_leads cl          WHERE cl.campaign_id IN (SELECT id FROM _seed_camps);
DELETE cli FROM dialer_campaign_lists cli         WHERE cli.campaign_id IN (SELECT id FROM _seed_camps);
DELETE cd  FROM dialer_campaign_dispositions cd   WHERE cd.campaign_id IN (SELECT id FROM _seed_camps);
DELETE ca  FROM dialer_campaign_agents ca         WHERE ca.campaign_id IN (SELECT id FROM _seed_camps);
DELETE cs  FROM dialer_campaign_settings cs       WHERE cs.campaign_id IN (SELECT id FROM _seed_camps);
DELETE c   FROM dialer_campaigns c                WHERE c.id IN (SELECT id FROM _seed_camps);
DROP TEMPORARY TABLE _seed_camps;

-- =============================================================================
-- 1) AUTOMÁTICO — sem fila, disca o ramal do agente livre (callExtension 1:1)
-- =============================================================================
INSERT INTO dialer_campaigns (project_id, name, description, queue_name, status, starts_at)
VALUES (1, 'Teste Manual - Automatico', 'Validação 3b: discagem direta ao ramal', NULL, 'PAUSED', NOW(3));
SET @auto_id := LAST_INSERT_ID();

-- max_parallel_calls=1 (teto de segurança); roster = dialer_campaign_agents
INSERT INTO dialer_campaign_settings (
    campaign_id, dialer_type, aggressiveness_level, max_attempts_per_phone,
    retry_interval_minutes, call_timeout_seconds, wrapup_time_seconds,
    max_parallel_calls, min_available_agents
) VALUES (@auto_id, 'AUTOMATIC', 1.00, 2, 1, 30, 0, 1, 1);

-- Agente REAL 6666 (precisa estar LOGADO e IDLE no painel para o automático discar)
INSERT INTO dialer_campaign_agents (campaign_id, agent_id, extension, status)
VALUES (@auto_id, 2, '6666', 'ACTIVE');

INSERT INTO dialer_campaign_lists (campaign_id, name, original_filename, status, total_rows, valid_rows, invalid_rows)
VALUES (@auto_id, 'Lista Automatico', 'seed', 'READY', 1, 1, 0);
SET @auto_list := LAST_INSERT_ID();

INSERT INTO dialer_campaign_leads (campaign_id, list_id, external_reference, name, status)
VALUES (@auto_id, @auto_list, 'AUTO-001', 'Lead Automatico', 'READY');
SET @auto_lead := LAST_INSERT_ID();

INSERT INTO dialer_campaign_lead_phones (lead_id, phone, phone_normalized, phone_type, priority_order, status, is_valid)
VALUES (@auto_lead, '34991922846', '34991922846', 'MOBILE', 1, 'AVAILABLE', 1);
SET @auto_phone := (SELECT id FROM dialer_campaign_lead_phones WHERE lead_id = @auto_lead AND priority_order = 1);

INSERT INTO dialer_campaign_dial_queue (campaign_id, lead_id, phone_id, priority, status, available_at, attempts_count, max_attempts)
VALUES (@auto_id, @auto_lead, @auto_phone, 100, 'PENDING', NOW(3), 0, 2);

-- =============================================================================
-- 2) URA — sem fila, disca o número e cai na URA (callIvr); ritmo = max_parallel
-- =============================================================================
INSERT INTO dialer_campaigns (project_id, name, description, queue_name, status, starts_at)
VALUES (1, 'Teste Manual - URA', 'Validação 3c: discagem para URA (ivr-1)', NULL, 'PAUSED', NOW(3));
SET @ura_id := LAST_INSERT_ID();

-- max_parallel_calls=1 (cap de simultâneas); type_config: ivr_id/trunk_prefix/did; sem gate
INSERT INTO dialer_campaign_settings (
    campaign_id, dialer_type, aggressiveness_level, max_attempts_per_phone,
    retry_interval_minutes, call_timeout_seconds, wrapup_time_seconds,
    max_parallel_calls, min_available_agents, type_config
) VALUES (@ura_id, 'URA', 1.00, 2, 1, 30, 0, 1, 1,
    '{"ivr_id":1,"trunk_prefix":"55360120","did":"32187099","require_agents":false}');

INSERT INTO dialer_campaign_lists (campaign_id, name, original_filename, status, total_rows, valid_rows, invalid_rows)
VALUES (@ura_id, 'Lista URA', 'seed', 'READY', 1, 1, 0);
SET @ura_list := LAST_INSERT_ID();

INSERT INTO dialer_campaign_leads (campaign_id, list_id, external_reference, name, status)
VALUES (@ura_id, @ura_list, 'URA-001', 'Lead URA', 'READY');
SET @ura_lead := LAST_INSERT_ID();

INSERT INTO dialer_campaign_lead_phones (lead_id, phone, phone_normalized, phone_type, priority_order, status, is_valid)
VALUES (@ura_lead, '34991922846', '34991922846', 'MOBILE', 1, 'AVAILABLE', 1);
SET @ura_phone := (SELECT id FROM dialer_campaign_lead_phones WHERE lead_id = @ura_lead AND priority_order = 1);

INSERT INTO dialer_campaign_dial_queue (campaign_id, lead_id, phone_id, priority, status, available_at, attempts_count, max_attempts)
VALUES (@ura_id, @ura_lead, @ura_phone, 100, 'PENDING', NOW(3), 0, 2);

COMMIT;

-- =============================================================================
-- Ativar/desativar (UMA de cada vez):
--   UPDATE dialer_campaigns SET status='ACTIVE' WHERE name='Teste Manual - Automatico';
--   ... testa ...  UPDATE dialer_campaigns SET status='PAUSED' WHERE name='Teste Manual - Automatico';
--   UPDATE dialer_campaigns SET status='ACTIVE' WHERE name='Teste Manual - URA';
-- =============================================================================
