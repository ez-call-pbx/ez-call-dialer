/**
 * Step 07 — Origina as chamadas no Asterisk e persiste a tentativa.
 *
 * Delega o Originate ao `CallOriginatorService.callQueue` — mesmo método usado pelas
 * rotas HTTP (`/call/queue`). Isso garante que toda chamada saída pelo dialer respeite
 * a convenção CDR do v2 (`cdr.src = DISC_<campaignId>`, ver memória
 * `reference_dialer_cdr_convention`), em UM único lugar de verdade.
 *
 * O step ainda é responsável por:
 *   - gerar o `actionId` ANTES do Originate (write-ahead: precisa do mesmo id no banco
 *     e no tracker para correlacionar a OriginateResponse depois);
 *   - persistir o attempt em `dialer_attempts` (via `callAttemptRepository`);
 *   - registrar a chamada no `CallTracker` em memória (para o monitor + handlers AMI);
 *   - chamar `callOriginator.callQueue({..., actionId, fireAndForget: true})` — o serviço
 *     monta channel/context/callerid corretos e dispara sem bloquear o tick.
 *
 * DRY_RUN=true  → NÃO chama AMI e NÃO grava attempt no banco (só loga + CallTracker em memória).
 * DRY_RUN=false → write-ahead: grava o attempt (status ORIGINATED, fila→DIALING) ANTES de
 *                 disparar o Originate; se o dialer crashar, a tentativa não fica "perdida".
 *
 * Output (escreve em `campaign`):
 *   - campaign.originateResults: Array<{ leadId, number, phoneId, dialQueueId, actionId, attemptId?, status, error? }>
 *
 * Cada Originate é independente: erro num número NÃO trava os outros.
 */
async function originate(tick, campaign) {
  const { log, amiClient, dryRun, callTracker, callAttemptRepository, callOriginator } = tick.deps;
  campaign.originateResults = [];

  if (!campaign.numbers || campaign.numbers.length === 0) return campaign;

  const campaignId = campaign.config.id;
  const queueName = campaign.config.queueName;
  const dialContext = campaign.config.dialContext;

  for (const item of campaign.numbers) {
    const { leadId, number, phoneId, dialQueueId } = item;
    const actionId = amiClient.newActionId();

    if (dryRun) {
      if (callTracker) {
        callTracker.register({ actionId, campaignId, leadId, number, phoneId });
      }
      log.info(
        `[step 07] originate [DRY-RUN] queue=${queueName} number=${number} ` +
          `dialContext=${dialContext} actionId=${actionId} (sem persistir attempt)`
      );
      campaign.originateResults.push({ leadId, number, phoneId, dialQueueId, actionId, status: "DRY_RUN" });
      continue;
    }

    try {
      // 1) Write-ahead: grava attempt + move fila/lead/phone para DIALING.
      let attemptId = null;
      if (callAttemptRepository) {
        const attempt = await callAttemptRepository.createAttempt({
          campaignId,
          leadId,
          phoneId,
          dialQueueId,
          number,
          actionId,
        });
        attemptId = Number(attempt.id);
      }

      // 2) Correlação em memória (CallTracker) ANTES do AMI, para casar OriginateResponse rápida.
      //    phoneId é tracked para que o onAttemptFailed (Plano B) possa promover o PRÓXIMO phone.
      if (callTracker) {
        callTracker.register({ actionId, campaignId, leadId, number, phoneId, attemptId, dialQueueId });
      }

      // 3) Dispara o Originate via centro de verdade. Passa `actionId` (já registrado no
      //    tracker/banco acima) e `fireAndForget: true` (tick não bloqueia esperando a
      //    OriginateResponse — ela chega depois pelos handlers AMI, correlacionada via actionId).
      callOriginator.callQueue({
        number,
        queueName,
        dialContext,
        tracking: { campaignId, leadId },
        actionId,
        fireAndForget: true,
      });

      log.info(`[step 07] originate queue=${queueName} number=${number} actionId=${actionId} attempt=${attemptId}`);
      campaign.originateResults.push({ leadId, number, phoneId, dialQueueId, actionId, attemptId, status: "ORIGINATED" });
    } catch (err) {
      log.error(`[step 07] originate ERRO number=${number}: ${err.message}`);
      campaign.originateResults.push({ leadId, number, phoneId, dialQueueId, actionId, status: "ERROR", error: err.message });
    }
  }

  return campaign;
}

module.exports = originate;
