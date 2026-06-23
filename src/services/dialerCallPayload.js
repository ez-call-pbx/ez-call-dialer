/**
 * dialerCallPayload
 *
 * Construtores PUROS dos 3 payloads do canal Redis `dialer-call` (toque/atendimento/
 * cancelamento). Mantém o DialerService fino e os shapes testáveis sem AMI/Redis/banco.
 * `displayFields` é o array genérico exibido no card de toque — Fase 1 é FIXA
 * (Telefone/Nome/Campanha); a Fase 2 (campos configuráveis) só troca QUEM preenche,
 * sem mudar este contrato.
 *
 * @module services/dialerCallPayload
 */

/** Monta os campos exibidos no card de toque (label→valor). Inclui só valores presentes; o telefone vem sempre na prática (omitido se ausente em vez de renderizar "undefined"). */
function buildDisplayFields({ phoneNumber, leadName, campaignName }) {
  const fields = [];
  if (phoneNumber) fields.push({ label: "Telefone", value: String(phoneNumber) });
  if (leadName) fields.push({ label: "Nome", value: String(leadName) });
  if (campaignName) fields.push({ label: "Campanha", value: String(campaignName) });
  return fields;
}

/** Payload da fase `ringing` (toque no ramal). `extension` no topo = roteamento do agent-ws. */
function buildRingingPayload({ attemptId, leadId, campaignId, campaignName, agentExtension, number, lead }) {
  return {
    extension: agentExtension,
    content: {
      phase: "ringing",
      extension: agentExtension,
      attemptId,
      leadId,
      campaignId,
      campaignName: campaignName || null,
      phoneNumber: number,
      lead: lead
        ? { id: Number(lead.id), name: lead.name, externalReference: lead.external_reference }
        : { id: Number(leadId) },
      displayFields: buildDisplayFields({
        phoneNumber: number,
        leadName: lead ? lead.name : null,
        campaignName,
      }),
    },
  };
}

/** Payload da fase `cancelled` (ramal parou de tocar sem atender). Mínimo — só p/ fechar o card. */
function buildCancelledPayload({ attemptId, extension }) {
  return {
    extension,
    content: { phase: "cancelled", extension, attemptId },
  };
}

module.exports = { buildDisplayFields, buildRingingPayload, buildCancelledPayload };
