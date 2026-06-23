/**
 * Step (URA) — origina 1 callIvr por lead claimado (disca o externo → cai na URA).
 *
 * Params vêm do type_config: ivr_id → ivrContext "ivr-<id>" (callIvr default ivr-1/s),
 * trunk_prefix e did. Sem agente/marcador — write-ahead do attempt (sem extension) +
 * CallTracker + fireAndForget. Mesmo shape de originateResults dos outros steps de originate.
 */
async function uraOriginate(tick, campaign) {
  const { log, amiClient, dryRun, callTracker, callAttemptRepository, callOriginator } = tick.deps;
  campaign.originateResults = [];

  const numbers = campaign.numbers || [];
  if (numbers.length === 0) return campaign;

  const cfg = campaign.config;
  const tc = cfg.typeConfig || {};
  const ivrContext = tc.ivr_id != null ? `ivr-${tc.ivr_id}` : undefined;
  // trunk_prefix/did agora são config GLOBAL (Configurações → Discador), carregada 1×/tick
  // no DialerPipeline e exposta em tick.deps.dialerConfig (não mais no type_config da campanha).
  const dialerConfig = tick.deps.dialerConfig || {};
  const trunkPrefix = dialerConfig.trunkPrefix || undefined;
  const did = dialerConfig.did || undefined;
  const campaignId = cfg.id;

  for (const item of numbers) {
    const { leadId, number, phoneId, dialQueueId } = item;
    const actionId = amiClient.newActionId();

    if (dryRun) {
      if (callTracker) callTracker.register({ actionId, campaignId, leadId, number, phoneId, kind: "URA" });
      log.info(`[ura:originate] [DRY-RUN] ivr=${ivrContext || "ivr-1"} number=${number} actionId=${actionId}`);
      campaign.originateResults.push({ leadId, number, phoneId, dialQueueId, actionId, status: "DRY_RUN" });
      continue;
    }

    try {
      let attemptId = null;
      if (callAttemptRepository) {
        const attempt = await callAttemptRepository.createAttempt({
          campaignId, leadId, phoneId, dialQueueId, number, actionId,
        });
        attemptId = Number(attempt.id);
      }
      if (callTracker) {
        callTracker.register({ actionId, campaignId, leadId, number, phoneId, attemptId, dialQueueId, kind: "URA" });
      }
      callOriginator.callIvr({ number, ivrContext, trunkPrefix, did, actionId, fireAndForget: true });

      log.info(`[ura:originate] ivr=${ivrContext || "ivr-1"} number=${number} actionId=${actionId} attempt=${attemptId}`);
      campaign.originateResults.push({ leadId, number, phoneId, dialQueueId, actionId, attemptId, status: "ORIGINATED" });
    } catch (err) {
      log.error(`[ura:originate] ERRO number=${number}: ${err.message}`);
      campaign.originateResults.push({ leadId, number, phoneId, dialQueueId, actionId, status: "ERROR", error: err.message });
    }
  }

  return campaign;
}

module.exports = uraOriginate;
