const { test } = require("node:test");
const assert = require("node:assert/strict");
const {
  buildDisplayFields,
  buildRingingPayload,
  buildCancelledPayload,
} = require("../src/services/dialerCallPayload");

test("buildDisplayFields: Fase 1 fixa (telefone, nome, campanha)", () => {
  const fields = buildDisplayFields({
    phoneNumber: "34999998888",
    leadName: "João Silva",
    campaignName: "Cobrança Maio",
  });
  assert.deepEqual(fields, [
    { label: "Telefone", value: "34999998888" },
    { label: "Nome", value: "João Silva" },
    { label: "Campanha", value: "Cobrança Maio" },
  ]);
});

test("buildDisplayFields: omite valores vazios (exceto telefone sempre)", () => {
  const fields = buildDisplayFields({
    phoneNumber: "34999998888",
    leadName: null,
    campaignName: "",
  });
  assert.deepEqual(fields, [{ label: "Telefone", value: "34999998888" }]);
});

test("buildRingingPayload: roteia pelo ramal + content phase=ringing com displayFields", () => {
  const p = buildRingingPayload({
    attemptId: 4567,
    leadId: 890,
    campaignId: 12,
    campaignName: "Cobrança Maio",
    agentExtension: "1001",
    number: "34999998888",
    lead: { id: 890, name: "João Silva", external_reference: "CTR-77" },
  });
  assert.equal(p.extension, "1001");
  assert.equal(p.content.phase, "ringing");
  assert.equal(p.content.attemptId, 4567);
  assert.equal(p.content.phoneNumber, "34999998888");
  assert.deepEqual(p.content.lead, {
    id: 890,
    name: "João Silva",
    externalReference: "CTR-77",
  });
  assert.equal(p.content.displayFields.length, 3);
  assert.deepEqual(p.content.displayFields[1], { label: "Nome", value: "João Silva" });
});

test("buildRingingPayload: lead ausente cai em { id: leadId }", () => {
  const p = buildRingingPayload({
    attemptId: 1,
    leadId: 2,
    campaignId: 3,
    campaignName: null,
    agentExtension: "1001",
    number: "34988887777",
    lead: null,
  });
  assert.deepEqual(p.content.lead, { id: 2 });
  assert.equal(p.content.displayFields.length, 1); // só telefone
  assert.equal(p.content.campaignName, null); // campaignName: null normalizado p/ null
});

test("buildDisplayFields: coage valores não-string (telefone numérico) p/ string", () => {
  const fields = buildDisplayFields({ phoneNumber: 34999998888, leadName: null, campaignName: null });
  assert.deepEqual(fields, [{ label: "Telefone", value: "34999998888" }]);
});

test("buildCancelledPayload: payload mínimo phase=cancelled", () => {
  const p = buildCancelledPayload({ attemptId: 4567, extension: "1001" });
  assert.deepEqual(p, {
    extension: "1001",
    content: { phase: "cancelled", extension: "1001", attemptId: 4567 },
  });
});
