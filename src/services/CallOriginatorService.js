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
   * @param {string|null} [deps.defaultDid] - DID padrão carimbado nas chamadas de URA (callIvr)
   *        quando o caller não passa `did`. Vem de `DIALER_DEFAULT_DID`. null = não carimba.
   * @param {object} deps.log
   */
  constructor({ amiClient, callTracker = null, defaultTimeoutMs = 35000, defaultDid = null, log }) {
    this.amiClient = amiClient;
    this.callTracker = callTracker;
    this.defaultTimeoutMs = defaultTimeoutMs;
    this.defaultDid = defaultDid;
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
  async callExtension({ extension, number, context, callerName, timeoutMs, actionId: providedActionId, fireAndForget }) {
    if (!extension) throw badRequest("extension é obrigatório");
    if (!number) throw badRequest("number é obrigatório");
    if (!context) throw badRequest("context é obrigatório");

    const callerid = `${callerName || extension} <${extension}>`;
    const channel = `SIP/${extension}`;
    const actionId = providedActionId || this.amiClient.newActionId();

    this.log.info(`callExtension: ${channel} → exten=${number} ctx=${context} callerid="${callerid}" actionId=${actionId}`);

    const originateParams = {
      channel,
      context,
      exten: number,
      priority: 1,
      callerid,
      // timeout no default; futuro: configurável nas configurações de SISTEMA (não por campanha).
      timeout: timeoutMs ?? 30000,
      actionid: actionId,
    };

    if (fireAndForget) {
      this.amiClient
        .originate(originateParams, this.defaultTimeoutMs)
        .catch((err) => this.log.warn(`callExtension fire-and-forget falhou actionId=${actionId}: ${err.message}`));
      return { actionId, response: "Pending", reason: null, uniqueid: null };
    }

    const res = await this.amiClient.originate(originateParams, this.defaultTimeoutMs);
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
   * CALLERID — LIMPO: enviamos só o número discado. O `src` do CDR fica com o número
   * real e a bina do agente mostra o número (não mais um marcador).
   *
   * A chamada é marcada como "do dialer" via `Variable: CDR(userfield)=DISC` no Originate
   * (cai na perna-raiz do CDR — validado ao vivo nos 3 tipos em 2026-06-17). ANTES o
   * marcador `DISC_*` ia no CallerID e poluía o `src` → aparecia no softphone e quebrava
   * a rediscagem manual. Os Models PHP (`ez-call-api`) e o `ez-call-report-generate`
   * filtram chamadas do dialer por `userfield='DISC'` (dual com `src LIKE 'DISC\\_%'`
   * durante a transição, p/ não regredir histórico). Design:
   * `docs/superpowers/specs/2026-06-17-dialer-userfield-marker-design.md`.
   *
   * `callerIdMarker` segue na assinatura por compatibilidade do contrato HTTP, mas
   * NÃO entra mais no CallerID (vestigial).
   *
   * @param {object} params
   * @param {string} params.number - número externo a discar
   * @param {string} params.queueName - fila destino (ex: "100")
   * @param {string} [params.dialContext] - contexto que sabe rotear o número (default "EZSOFT")
   * @param {string} [params.callerIdMarker] - VESTIGIAL (2026-06-17). Não entra mais no
   *        CallerID; a marcação do dialer agora é `Variable: CDR(userfield)=DISC`.
   * @param {number} [params.timeoutMs] - timeout do Originate; default 0 (sem limite, igual PHP)
   * @param {object} [params.tracking] - {campaignId, leadId} se quiser correlacionar com campanha
   * @param {string} [params.actionId] - actionId pré-gerado pelo caller. Quando fornecido,
   *        NÃO registra automaticamente no `callTracker` (assume que o caller já registrou
   *        com esse actionId — caso da pipeline, que faz write-ahead em banco antes).
   * @param {boolean} [params.fireAndForget] - quando true, dispara o Originate sem aguardar
   *        a `OriginateResponse` e retorna `{actionId, response: "Pending"}` imediatamente.
   *        Erros do AMI são apenas logados. Usado pela pipeline para não bloquear o tick.
   * @returns {Promise<{actionId, response, reason, uniqueid, attemptId?}>}
   */
  async callQueue({
    number,
    queueName,
    dialContext,
    callerIdMarker,
    timeoutMs,
    tracking,
    actionId: providedActionId,
    fireAndForget,
  }) {
    if (!number) throw badRequest("number é obrigatório");
    if (!queueName) throw badRequest("queueName é obrigatório");

    const ctx = dialContext || "EZSOFT";
    // CallerID LIMPO = só o número discado → `src` real no CDR + bina do agente com o
    // número (não mais um marcador). A marcação "do dialer" vai por Variable CDR(userfield)
    // no Originate (ver originateParams). `callerIdMarker` é vestigial (não usado).
    const callerid = `${number}`;
    const channel = `Local/${number}@${ctx}`;

    // actionId: usa o fornecido pelo caller (pipeline já registrou no tracker/banco)
    // ou gera um novo aqui (rota HTTP — registramos no tracker logo abaixo).
    const actionId = providedActionId || this.amiClient.newActionId();

    this.log.info(`callQueue: ${channel} → queue=${queueName} callerid=${callerid} actionId=${actionId}`);

    // Auto-registro no tracker: APENAS quando o caller NÃO forneceu actionId. Se forneceu,
    // assumimos que ele já registrou (cenário da pipeline, que faz write-ahead em banco e
    // tracker antes de chamar). Evita registro duplicado.
    let attemptId = null;
    if (this.callTracker && !providedActionId) {
      attemptId = this.callTracker.register({
        actionId,
        campaignId: tracking?.campaignId || "HTTP-MANUAL",
        leadId: tracking?.leadId || `http-${Date.now()}`,
        number,
      });
    }

    const originateParams = {
      channel,
      context: "from-internal",
      exten: queueName,
      priority: 1,
      callerid,
      // timeout no default; futuro: configurável nas configurações de SISTEMA (não por campanha).
      timeout: timeoutMs ?? 0,
      actionid: actionId,
      // Marca a chamada do discador na perna-raiz do CDR. Forma de OBJETO (a lib
      // asterisk-manager serializa como `Variable: CDR(userfield)=DISC`); a forma string
      // e o prefixo de herança `__CDR` NÃO funcionam (descartados no diagnóstico ao vivo).
      // Substitui o antigo marcador `DISC_*` no CallerID. Validado nos 3 tipos 2026-06-17.
      variable: { "CDR(userfield)": "DISC" },
    };

    if (fireAndForget) {
      // Não bloqueia: dispara e retorna na hora. Erros viram apenas log.
      // A OriginateResponse será correlacionada via tracker pelo actionId quando chegar.
      this.amiClient
        .originate(originateParams, this.defaultTimeoutMs)
        .catch((err) => this.log.warn(`callQueue fire-and-forget falhou actionId=${actionId}: ${err.message}`));
      return { actionId, response: "Pending", reason: null, uniqueid: null, ...(attemptId ? { attemptId } : {}) };
    }

    const res = await this.amiClient.originate(originateParams, this.defaultTimeoutMs);
    return { ...summarize(res), ...(attemptId ? { attemptId } : {}) };
  }

  /**
   * Origina chamada PARA URA/IVR (padrão "URA ativa / voice broadcast").
   *
   * O Asterisk:
   *   1. Disca o número EXTERNO discando o tronco DIRETO: `<trunk>/<number>`
   *      (ex.: `SIP/TARIFADOR/34991922846`).
   *   2. Quando o externo atende, ESSE MESMO canal cai em `<ivrContext>,<ivrExten>,1`
   *      (ex.: `ivr-1,s,1`) — a URA executa `Background(...)` e o externo ouve.
   *
   * POR QUE O TRONCO DIRETO (e não `Local/<number>@EZSOFT`): o canal `Local` nasce
   * com DUAS pernas (`;1` na URA + `;2` discando o tronco), e o Asterisk grava UM CDR
   * para cada perna → 2 registros confusos (um "de saída" e um "da URA"). O canal
   * direto `<trunk>/<number>` é UM único canal → UM único CDR (idêntico ao teste
   * validado em prod 2026-05-30: `channel=SIP/TARIFADOR`, `dcontext=ivr-1`, `dst=s`).
   * Ver spec 2026-05-30-call-ivr-design.md (Revisão pós-teste).
   *
   * Diferença de `callQueue`: NÃO usa marcador `DISC_*`. O CallerID é
   * `"<number> <number>"`, então `cdr.src` fica com o número real — a chamada
   * aparece como saída normal, não como chamada do discador. Por não ter agente,
   * também NÃO registra no `CallTracker`.
   *
   * FORMATO DO NÚMERO (`trunkPrefix`): discar o tronco direto pula o roteamento do
   * dialplan (`EZSOFT`/`encaminhamento-local`), que é quem prepende o prefixo que a
   * operadora exige para COMPLETAR a ligada. Sem o prefixo correto, a operadora dá um
   * "atendimento falso" (CDR `ANSWERED billsec≈2`) sem o telefone tocar. O caller deve
   * informar `trunkPrefix` conforme o tipo de número — ex.: celular local DDD 34 → `55360120`
   * (`encaminhamento-local` padrão `_349XXXXXXXX`), fixo local → `505003`. O prefixo entra
   * SÓ no canal discado; o CallerID continua o número real, então `cdr.src` fica com o
   * número real (não com `<prefixo><number>`).
   *
   * @param {object} params
   * @param {string} params.number - número externo a discar (sem prefixo de operadora)
   * @param {string} [params.trunk] - tecnologia+tronco a discar (default "SIP/TARIFADOR").
   *        O canal final fica `<trunk>/<trunkPrefix><number>`. Ex.: "PJSIP/MEUTRONCO".
   * @param {string} [params.trunkPrefix] - prefixo de operadora prependido ao número NO CANAL
   *        (default ""). Ex.: "55360120". NÃO entra no CallerID/`cdr.src`.
   * @param {string} [params.ivrContext] - contexto da URA no dialplan (default "ivr-1")
   * @param {string} [params.ivrExten] - exten inicial da URA (default "s")
   * @param {string} [params.callerId] - override completo do CallerID. Default "<number> <number>"
   * @param {string} [params.did] - DID a carimbar na coluna `did` do CDR via `Variable: CDR(did)=<did>`.
   *        Chamada de URA é SAÍDA, não tem DID de entrada — carimbamos um (ex.: número da empresa
   *        `32187099`) para paridade com chamadas inbound nos relatórios. Default = `this.defaultDid`
   *        (env `DIALER_DEFAULT_DID`). Vazio/null = não carimba (coluna fica vazia, como antes).
   *        NÃO afeta o CallerID/`cdr.src`.
   * @param {number} [params.timeoutMs] - espera de atendimento em ms (default 30000)
   * @param {string} [params.actionId] - ActionID pré-gerado (caller já registrou correlação). Quando ausente, gera um internamente.
   * @param {boolean} [params.fireAndForget] - dispara sem aguardar OriginateResponse (uso futuro na pipeline)
   * @returns {Promise<{actionId, response, reason, uniqueid}>}
   */
  async callIvr({ number, trunk, trunkPrefix, ivrContext, ivrExten, callerId, did, timeoutMs, actionId: providedActionId, fireAndForget }) {
    if (!number) throw badRequest("number é obrigatório");

    const trunkChannel = trunk || "SIP/TARIFADOR";
    const prefix = trunkPrefix || "";
    const ctx = ivrContext || "ivr-1";
    const exten = ivrExten || "s";
    const callerid = callerId || `${number} <${number}>`;
    const channel = `${trunkChannel}/${prefix}${number}`;
    const effectiveDid = did ?? this.defaultDid;
    const actionId = providedActionId || this.amiClient.newActionId();

    this.log.info(`callIvr: ${channel} → ivr=${ctx},${exten} callerid="${callerid}" did=${effectiveDid || "-"} actionId=${actionId}`);

    const originateParams = {
      channel,
      context: ctx,
      exten,
      priority: 1,
      callerid,
      // timeout no default; futuro: configurável nas configurações de SISTEMA (não por campanha).
      timeout: timeoutMs ?? 30000,
      actionid: actionId,
    };

    // Carimba o DID no CDR. `variable` como objeto vira `Variable: CDR(did)=<did>` no AMI
    // (asterisk-manager serializa cada chave). Só inclui quando há valor — senão no-op.
    if (effectiveDid) {
      originateParams.variable = { "CDR(did)": String(effectiveDid) };
    }

    if (fireAndForget) {
      this.amiClient
        .originate(originateParams, this.defaultTimeoutMs)
        .catch((err) => this.log.warn(`callIvr fire-and-forget falhou actionId=${actionId}: ${err.message}`));
      return { actionId, response: "Pending", reason: null, uniqueid: null };
    }

    const res = await this.amiClient.originate(originateParams, this.defaultTimeoutMs);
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
