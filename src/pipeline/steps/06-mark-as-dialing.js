/**
 * Step 06 — Marca números como DIALING ANTES de chamar AMI.
 *
 * Opção 1/3: no fluxo REAL, a transição para DIALING (fila + lead + phone) acontece de
 * forma transacional dentro de `CallAttemptRepository.createAttempt()` no step 07, junto
 * com a criação do attempt (write-ahead atômico). Por isso este step ficou informativo:
 * chama updateBulk (no-op no repositório real) só para preservar a interface enquanto
 * existir, mantendo o pipeline com os 8 steps numerados.
 *
 * O item já vem reservado (status RESERVED) do claim (step 05), então não há risco de
 * outro worker pegar o mesmo item entre 05 e 07.
 *
 * Input:  campaign.numbers (do step 05) — shape { leadId, number, phoneId, dialQueueId }
 * Output: sem mutação no context.
 */
async function markAsDialing(tick, campaign) {
  const { log, numberStatus } = tick.deps;
  if (!campaign.numbers || campaign.numbers.length === 0) return campaign;

  if (numberStatus && typeof numberStatus.updateBulk === "function") {
    const updates = campaign.numbers.map((n) => ({
      leadId: n.leadId,
      number: n.number,
      status: "DIALING",
      extra: { campaignId: campaign.config.id, tickNumber: tick.number, phoneId: n.phoneId, dialQueueId: n.dialQueueId },
    }));
    await numberStatus.updateBulk(updates);
  }

  log.info(`[step 06] markAsDialing: ${campaign.numbers.length} item(ns) (transição real ocorre no step 07)`);
  return campaign;
}

module.exports = markAsDialing;
