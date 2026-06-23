/**
 * Step 02 — Snapshot da fila no Asterisk via AMI.
 *
 * Input do campaign context:
 *   - campaign.config (Campaign)
 *   - tick.deps.queueService
 *
 * O que faz:
 *   - chama `queueService.getSnapshot(queue)` que dispara Action: QueueStatus e
 *     agrega QueueParams/Member/Entry/Complete em um objeto estruturado
 *
 * Output (escreve em `campaign`):
 *   - campaign.snapshot: { params, members, entries, counts, takenAt }
 *
 * Falha aqui (timeout AMI, fila inexistente) deve abortar SÓ a campanha atual.
 */
async function fetchQueueState(tick, campaign) {
  const { log, queueService, queueRosterService } = tick.deps;
  const queueName = campaign.config.queueName;

  campaign.snapshot = await queueService.getSnapshot(queueName);
  const { counts } = campaign.snapshot;

  // Aproveita o QueueStatus que acabamos de fazer para atualizar o roster (fila → ramais).
  // Isso mantém o roster fresco a cada 5s (cadência do tick), tornando a calibração de 60s
  // do QueueRosterService apenas um backup para filas inativas que não passam por aqui.
  if (queueRosterService) {
    queueRosterService.updateFromSnapshot(campaign.snapshot);
  }

  log.info(
    `[step 02] queueState: queue=${queueName} members=${counts.totalMembers} ` +
    `logged=${counts.loggedMembers} paused=${counts.pausedMembers} ` +
    `busy=${counts.busyMembers} waiting=${counts.waiting}`
  );

  return campaign;
}

module.exports = fetchQueueState;
