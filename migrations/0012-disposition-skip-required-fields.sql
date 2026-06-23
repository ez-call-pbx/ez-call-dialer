-- Flag de tabulação que dispensa o preenchimento dos campos obrigatórios da campanha.
-- Caso de uso: "Agendamento" — se o operador agendou, é porque não colheu os dados;
-- então permite salvar a tabulação com o formulário vazio.
-- Sem .down.sql (migrator faz glob; down viraria fantasma).
-- Reversão manual: ALTER TABLE dialer_campaign_dispositions DROP COLUMN skip_required_fields;

ALTER TABLE dialer_campaign_dispositions
  ADD COLUMN skip_required_fields TINYINT(1) NOT NULL DEFAULT 0 AFTER is_recyclable;
