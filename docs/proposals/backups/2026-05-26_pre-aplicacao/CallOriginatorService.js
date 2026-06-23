/**
 * CallOriginatorService
 *
 * Centraliza a lógica de "originar chamada" do dialer, espelhando o que o
 * `ez-call-api` (PHP) faz em `AgentPanelController::makeCall`, `makeCallByQueue`
 * e `hangupCall`. Diferenças relevantes em relação ao PHP:
 *
 *   1. Reusa a conexão AMI persistente do `AmiClient` (PHP abre/fecha por request).
 *   2. Retorna objeto estruturado (PHP retorna `getRawContent()` cru).
 *   3. Correlaciona OriginateResponse via ActionID (PHP simplesmente envia e ignora ack).
 *   4. Em `callQueue` registra o attempt no `CallTracker` automaticamente — é uma
 *      "chamada do discador" mesmo quando disparada manualmente via HTTP.
 *
 * As assinaturas em `callExtension`/`callQueue` ESPELHAM o que o `makeCall`/`makeCallByQueue`
 * recebem hoje (ainda que o PHP tire `extension/context/name` da sessão JWT — aqui virão
 * no body do HTTP).
 */
class CallOriginatorService {
  /**
   * @param {object} deps
   * @param {object} deps.amiClient
   * @param {object} deps.callTracker - opcional; quando presente, registra callQueue
   * @param {number} deps.defaultTimeoutMs
   * @param {object} deps.log
   */
  constructor({ amiClient, callTracker = null, defaultTimeoutMs = 35000, log }) {
    this.amiClient = amiClient;
    this.callTracker = callTracker;
    this.defaultTimeoutMs = defaultTimeoutMs;
    this.log = log;
  }

  /**
   * Origina chamada DIRETO PARA UM RAMAL (espelha makeCall do PHP).
   *
   * O Asterisk:
   *   1. Disca o ramal do operador (`SIP/<extension>`) — toca no telefone dele
   *   2. Quando o operador atende, disca `<number>` no contexto `<context>`
   *
   * Útil para o operador "fazer uma chamada saindo pelo próprio ramal" — caso de uso
   * de discagem manual pelo painel.
   *
   * @param {object} params
   * @param {string} params.extension - ramal do operador (ex: "200")
   * @param {string} params.number - número de destino
   * @param {string} params.context - contexto do dialplan onde o número será discado
   * @param {string} [params.callerName] - nome para o CallerID (default: extension)
   * @param {number} [params.timeoutMs] - timeout do Originate (default 30000)
   * @returns {Promise<{actionId, response, reason, uniqueid}>}
   */
  async callExtension({ extension, number, context, callerName, timeoutMs }) {
    if (!extension) throw badRequest("extension é obrigatório");
    if (!number) throw badRequest("number é obrigatório");
    if (!context) throw badRequest("context é obrigatório");

    const callerid = `${callerName || extension} <${extension}>`;
    const channel = `SIP/${extension}`;

    this.log.info(`callExtension: ${channel} → exten=${number} ctx=${context} callerid="${callerid}"`);

    const res = await this.amiClient.originate({
      channel,
      context,
      exten: number,
      priority: 1,
      callerid,
      timeout: timeoutMs ?? 30000,
    }, this.defaultTimeoutMs);

    return summarize(res);
  }

  /**
   * Origina chamada PARA FILA (espelha makeCallByQueue do PHP).
   *
   * O Asterisk:
   *   1. Disca o número EXTERNO via canal `Local/<number>@<dialContext>`
   *      (o contexto `EZSOFT` é o que sabe rotear o número pelo tronco)
   *   2. Quando o externo atende, joga na fila `<queueName>` — agente livre atende
   *
   * Caso de uso: discador preditivo distribuindo chamadas para a fila.
   *
   * CALLERID — IMPORTANTE: o PHP usa o formato `setCallerId("$toNumber <TESTE_XXX>")`,
   * o que o Asterisk parseia como `name=$toNumber, number=TESTE_XXX`. O resultado é que
   * o **número discado vira o `name` da bina e o marcador (`TESTE_XXX`) vira o `src` do CDR**.
   *
   * Esse comportamento é INTENCIONAL: o `src` do CDR é o que outros serviços usam para
   * filtrar "chamadas originadas pelo discador" (ex: `WHERE src LIKE 'DISC_%'` no v3,
   * `WHERE src = 'TESTE_XXX'` no v2 atual). Ver memória `reference_outgoing_query_canonical`.
   *
   * Por isso o param se chama `callerIdMarker` (não "name"/"number"): ele vai para o
   * lugar do **número** no CallerId, identificando a chamada como vinda do discador.
   *
   * @param {object} params
   * @param {string} params.number - número externo a discar
   * @param {string} params.queueName - fila destino (ex: "100")
   * @param {string} [params.dialContext] - contexto que sabe rotear o número (default "EZSOFT")
   * @param {string} [params.callerIdMarker] - marcador que vira `src` no CDR (default "TESTE_XXX",
   *        igual ao PHP). Use "DISC_<campanha>" para identificar campanhas no relatório.
   * @param {number} [params.timeoutMs] - timeout do Originate; default 0 (sem limite, igual PHP)
   * @param {object} [params.tracking] - {campaignId, leadId} se quiser correlacionar com campanha
   * @returns {Promise<{actionId, response, reason, uniqueid}>}
   */
  async callQueue({ number, queueName, dialContext, callerIdMarker, timeoutMs, tracking }) {
    if (!number) throw badRequest("number é obrigatório");
    if (!queueName) throw badRequest("queueName é obrigatório");

    const ctx = dialContext || "EZSOFT";
    // Espelha EXATAMENTE o PHP: "$toNumber <MARKER>".
    // → Asterisk parseia: name=$toNumber, number=MARKER. `src` no CDR = MARKER.
    const marker = callerIdMarker || "TESTE_XXX";
    const callerid = `${number} <${marker}>`;
    const channel = `Local/${number}@${ctx}`;

    this.log.info(`callQueue: ${channel} → queue=${queueName} callerid=${callerid}`);

    // Pre-registra no tracker ANTES do Originate. Assim, mesmo que a OriginateResponse
    // chegue muito rápido, o tracker já consegue casar via ActionID (via hook em AmiClient).
    let attemptId = null;
    if (this.callTracker) {
      // Gera o actionId aqui para usar tanto no tracker quanto no Originate.
      const actionId = this.amiClient.newActionId();
      attemptId = this.callTracker.register({
        actionId,
        campaignId: tracking?.campaignId || "HTTP-MANUAL",
        leadId: tracking?.leadId || `http-${Date.now()}`,
        number,
      });

      // Usamos versão "raw" do originate para preservar o actionId pré-gerado.
      const res = await this.amiClient.originate({
        channel,
        context: "from-internal",
        exten: queueName,
        priority: 1,
        callerid,
        timeout: timeoutMs ?? 0,
        actionid: actionId, // ⚠️ override do auto-gerado interno
      }, this.defaultTimeoutMs);

      return { ...summarize(res), attemptId };
    }

    // Sem tracker: simples
    const res = await this.amiClient.originate({
      channel,
      context: "from-internal",
      exten: queueName,
      priority: 1,
      callerid,
      timeout: timeoutMs ?? 0,
    }, this.defaultTimeoutMs);

    return summarize(res);
  }

  /**
   * Hangup do canal SIP do ramal informado (espelha terminateCall do PHP).
   *
   * @param {object} params
   * @param {string} params.extension - ramal a derrubar
   * @returns {Promise<{response, message}>}
   */
  async hangupExtension({ extension }) {
    if (!extension) throw badRequest("extension é obrigatório");
    const channel = `SIP/${extension}`;
    this.log.info(`hangup: ${channel}`);
    const res = await this.amiClient.hangup(channel);
    return {
      response: res?.response || "Unknown",
      message: res?.message || null,
    };
  }
}

// ─── helpers ────────────────────────────────────────────────────────────

function summarize(res) {
  return {
    actionId: res?.actionid || res?.ActionID || null,
    response: res?.response || null,
    reason: res?.reason || null,
    uniqueid: res?.uniqueid || null,
  };
}

function badRequest(msg) {
  const err = new Error(msg);
  err.code = "BAD_REQUEST";
  err.status = 422;
  return err;
}

module.exports = CallOriginatorService;
