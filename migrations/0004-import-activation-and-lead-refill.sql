-- 0004 — Streaming refill (plano B): ativação do import + ponteiro de enfileiramento do lead.
--
-- Mudanças (todas additive, sem breakage):
--
-- 1) dialer_campaign_imports ganha activated_at/activated_by.
--    Distingue "processado pelo worker" (status=COMPLETED) de "ativado pelo admin"
--    (activated_at != NULL). O dialer só promove leads de imports ATIVADOS.
--
-- 2) dialer_campaign_leads ganha priority + queued_at.
--    - priority: ordem global de discagem entre leads (maior primeiro).
--    - queued_at: ponteiro "este lead já tem uma entrada PENDING na dial_queue".
--      Refill streaming filtra WHERE status='READY' AND queued_at IS NULL.
--      Reset para NULL quando o lead esgota telefones (vira INVALID) — permite reativar
--      se telefones forem reimportados depois.
--
-- 3) Índice composto p/ a query do refill: (campaign_id, status, queued_at).
--    Casa exatamente com WHERE do step 00-refill-dial-queue.
--
-- 4) Sobre o status "esgotado": REUSAMOS o valor 'INVALID' que já existe no
--    catálogo da coluna (varchar(30); enum textual). Semântica: "sistema esgotou
--    todas as opções de discagem" — vizinho de BLOCKED ('supervisor bloqueou').
--    NÃO inventar 'EXHAUSTED' — reduz vocabulário do time.

ALTER TABLE dialer_campaign_imports
  ADD COLUMN activated_at DATETIME(3) NULL AFTER finished_at,
  ADD COLUMN activated_by INT NULL COMMENT 'FK lógica -> users.id (admin que ativou)' AFTER activated_at;

ALTER TABLE dialer_campaign_leads
  ADD COLUMN priority   INT NOT NULL DEFAULT 0 COMMENT 'ordem global no refill (maior=primeiro)' AFTER status,
  ADD COLUMN queued_at  DATETIME(3) NULL COMMENT 'ponteiro: preenchido pelo refill ao criar entrada em dial_queue; NULL = aguardando entrar na fila' AFTER priority;

CREATE INDEX idx_dialer_campaign_leads_refill
  ON dialer_campaign_leads (campaign_id, status, queued_at);
