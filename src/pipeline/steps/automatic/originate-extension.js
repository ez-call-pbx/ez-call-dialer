/**
 * Step (automático) — origina 1 chamada por agente livre via callExtension.
 *
 * Pareia índice-a-índice campaign.numbers[i] (lead claimado em 05) com
 * campaign.availability.availableExtensions[i] (ramal livre). callExtension toca o
 * ramal primeiro e, ao atender, disca o lead em `context` = campaign.dialContext
 * (= setting pbx/extension_context, default "EZSOFT" — o DialerPipeline injeta por tick;
 * é o contexto de saída que roteia o número pelo tronco com prefixo). Sem marcador DISC_*
 * (decisão de produto): cdr.src = ramal; o rastreio fica no attempt (com extension).
 *
 * Write-ahead (attempt + CallTracker) ANTES do Originate; fireAndForget não bloqueia o tick.
 * Escreve campaign.originateResults (mesmo shape do step 07 de fila).
 */
async function originateExtension(tick, campaign) {
  const { log, amiClient, dryRun, callTracker, callAttemptRepository, callOriginator } = tick.deps;
  campaign.originateResults = [];

  const numbers = campaign.numbers || [];
  const exts = (campaign.availability && campaign.availability.availableExtensions) || [];
  if (numbers.length === 0) return campaign;

  const campaignId = campaign.config.id;
  const context = campaign.config.dialContext || "EZSOFT";

  for (let i = 0; i < numbers.length; i++) {
    const { leadId, number, phoneId, dialQueueId } = numbers[i];
    const extension = exts[i];

    if (!extension) {
      log.warn(`[auto:originate] sem ramal livre para lead ${leadId} (number=${number}) — pulando`);
      campaign.originateResults.push({ leadId, number, phoneId, dialQueueId, status: "SKIPPED_NO_AGENT" });
      continue;
    }

    const actionId = amiClient.newActionId();

    if (dryRun) {
      if (callTracker) callTracker.register({ actionId, campaignId, leadId, number, phoneId, agentExtension: extension, directExtension: true });
      log.info(`[auto:originate] [DRY-RUN] ext=${extension} number=${number} actionId=${actionId}`);
      campaign.originateResults.push({ leadId, number, phoneId, dialQueueId, actionId, extension, status: "DRY_RUN" });
      continue;
    }

    try {
      let attemptId = null;
      if (callAttemptRepository) {
        const attempt = await callAttemptRepository.createAttempt({
          campaignId, leadId, phoneId, dialQueueId, number, actionId, extension,
        });
        attemptId = Number(attempt.id);
      }
      if (callTracker) {
        callTracker.register({ actionId, campaignId, leadId, number, phoneId, attemptId, dialQueueId, agentExtension: extension, directExtension: true });
      }
      callOriginator.callExtension({ extension, number, context, actionId, fireAndForget: true });

      log.info(`[auto:originate] ext=${extension} number=${number} actionId=${actionId} attempt=${attemptId}`);
      campaign.originateResults.push({ leadId, number, phoneId, dialQueueId, actionId, attemptId, extension, status: "ORIGINATED" });
    } catch (err) {
      log.error(`[auto:originate] ERRO ext=${extension} number=${number}: ${err.message}`);
      campaign.originateResults.push({ leadId, number, phoneId, dialQueueId, actionId, extension, status: "ERROR", error: err.message });
    }
  }

  return campaign;
}

module.exports = originateExtension;
