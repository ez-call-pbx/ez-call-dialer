const { test } = require("node:test");
const assert = require("node:assert/strict");
const PhonePromotionService = require("../src/services/PhonePromotionService");

// Gap C: no NO_ANSWER, o promoteNextPhone marcava o lead INVALID quando NÃO havia OUTRO
// telefone — ignorando que o telefone que falhou ainda tinha retentativas (que o
// _failOrReschedule reagendou). Resultado: lead de 1 telefone morria na 1ª de 3 tentativas.
// Fix: só promover/esgotar quando o telefone que falhou ESTÁ esgotado (attempts_count >= max).

function makeService({ maxAttempts = 3, failedAttempts, nextPhone = null }) {
  const leadUpdates = []; // {sql, replacements}
  const inserts = [];
  const sequelize = {
    async transaction(cb) {
      return cb({});
    },
    async query(sql, opts) {
      if (/max_attempts_per_phone/.test(sql)) return [{ max_attempts_per_phone: maxAttempts }];
      if (/attempts_count\s+FROM\s+dialer_campaign_dial_queue/i.test(sql)) return [{ attempts_count: failedAttempts }];
      if (/FROM\s+dialer_campaign_lead_phones/i.test(sql)) return nextPhone ? [nextPhone] : [];
      if (/SELECT\s+priority\s+FROM\s+dialer_campaign_leads/i.test(sql)) return [{ priority: 0 }];
      if (/INSERT\s+INTO\s+dialer_campaign_dial_queue/i.test(sql)) {
        inserts.push(opts.replacements);
        return [];
      }
      if (/UPDATE\s+dialer_campaign_leads/i.test(sql)) {
        leadUpdates.push({ sql, replacements: opts.replacements });
        return [];
      }
      return [];
    },
  };
  const svc = new PhonePromotionService({ sequelize, log: { info() {}, warn() {}, error() {}, debug() {} } });
  return { svc, leadUpdates, inserts };
}

// Checa o SET (não o WHERE — o UPDATE de READY tem `NOT IN (...,'INVALID')` no guard).
const invalidated = (us) => us.some((u) => /SET\s+status\s*=\s*'INVALID'/i.test(u.sql));
const readied = (us) => us.some((u) => /SET\s+status\s*=\s*'READY'/i.test(u.sql));

test("Gap C: telefone que falhou AINDA tem retentativas (1/3) + sem outro fone → NÃO esgota o lead", async () => {
  const { svc, leadUpdates } = makeService({ maxAttempts: 3, failedAttempts: 1, nextPhone: null });
  const res = await svc.promoteNextPhone({ attemptId: 11, leadId: 9, phoneId: 9, campaignId: 1 });

  assert.equal(res.exhausted, false, "não pode esgotar — o fone tem 2 retentativas restantes");
  assert.ok(!invalidated(leadUpdates), "NÃO pode marcar o lead INVALID");
  assert.ok(readied(leadUpdates), "deve manter o lead READY (estado p/ o claim pegar a retentativa)");
});

test("Gap C: telefone que falhou ESGOTADO (3/3) + sem outro fone → lead INVALID (esgotamento real)", async () => {
  const { svc, leadUpdates } = makeService({ maxAttempts: 3, failedAttempts: 3, nextPhone: null });
  const res = await svc.promoteNextPhone({ attemptId: 11, leadId: 9, phoneId: 9, campaignId: 1 });

  assert.equal(res.exhausted, true);
  assert.ok(invalidated(leadUpdates), "fone esgotado e sem outro → INVALID é correto");
});

test("Gap C: telefone ESGOTADO (3/3) + HÁ outro fone → promove o próximo (não esgota)", async () => {
  const { svc, leadUpdates, inserts } = makeService({
    maxAttempts: 3,
    failedAttempts: 3,
    nextPhone: { id: 20, priority_order: 2 },
  });
  const res = await svc.promoteNextPhone({ attemptId: 11, leadId: 9, phoneId: 9, campaignId: 1 });

  assert.equal(res.exhausted, false);
  assert.equal(res.promoted_phone_id, 20);
  assert.ok(!invalidated(leadUpdates), "há próximo fone → não pode INVALID");
  assert.equal(inserts.length, 1, "deve enfileirar o próximo telefone");
  assert.equal(inserts[0].phoneId, 20);
});
