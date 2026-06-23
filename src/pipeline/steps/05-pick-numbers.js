/**
 * Step 05 — Busca números a discar (até `toDial`).
 *
 * Input:
 *   - campaign.pacing.toDial
 *   - tick.deps.numberPicker (mock no MVP; será NumberRepository depois)
 *
 * Output:
 *   - campaign.numbers: Array<{ leadId, number }>
 *
 * Curto-circuito: se toDial === 0, nem chama o picker.
 */
async function pickNumbers(tick, campaign) {
  const { log, numberPicker } = tick.deps;
  const toDial = campaign.pacing.toDial;

  if (toDial <= 0) {
    campaign.numbers = [];
    log.info(`[step 05] pickNumbers: 0 (nada a discar)`);
    return campaign;
  }

  campaign.numbers = await numberPicker.pick(campaign.config, toDial);
  log.info(`[step 05] pickNumbers(${toDial}): ${campaign.numbers.map((n) => n.number).join(", ") || "(vazio)"}`);
  return campaign;
}

module.exports = pickNumbers;
