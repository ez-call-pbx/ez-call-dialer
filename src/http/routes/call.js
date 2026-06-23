/**
 * Rotas POST /call/extension, /call/queue, /call/hangup
 *
 * Cada rota chama o método correspondente do CallOriginatorService.
 * Erros lançados pelo service (campos obrigatórios) vêm com `err.status`/`err.code`
 * já populados — o middleware de erro só passa adiante.
 *
 * Espelhamento PHP → Node (parâmetros do body):
 *
 * makeCall (PHP, lê extension/context/name da sessão JWT):
 *   POST /call/extension { extension, number, context, callerName? }
 *
 * makeCallByQueue (PHP, hardcoded "34991922846"/"100" — claramente teste):
 *   POST /call/queue { number, queueName, dialContext?, callerName?, callerNumber?, tracking? }
 *
 * callIvr (Node-only — sem equivalente PHP; padrão "URA ativa"):
 *   POST /call/ivr { number, trunk?, trunkPrefix?, ivrContext?, ivrExten?, callerId?, did?, timeoutMs? }
 *
 * hangupCall (PHP, lê extension da sessão):
 *   POST /call/hangup { extension }
 */
const express = require("express");

function createCallRouter({ callOriginator, log }) {
  const router = express.Router();

  router.post("/extension", asyncH(async (req, res) => {
    const { extension, number, context, callerName, timeoutMs } = req.body || {};
    log.info(`POST /call/extension ${extension} → ${number}`);
    const result = await callOriginator.callExtension({ extension, number, context, callerName, timeoutMs });
    res.json({ success: true, message: "Chamada originada", result });
  }));

  router.post("/queue", asyncH(async (req, res) => {
    const { number, queueName, dialContext, callerIdMarker, timeoutMs, tracking } = req.body || {};
    log.info(`POST /call/queue ${number} → fila ${queueName} (marker=${callerIdMarker || "TESTE_XXX"})`);
    const result = await callOriginator.callQueue({
      number, queueName, dialContext, callerIdMarker, timeoutMs, tracking,
    });
    res.json({ success: true, message: "Chamada de fila originada", result });
  }));

  router.post("/ivr", asyncH(async (req, res) => {
    const { number, trunk, trunkPrefix, ivrContext, ivrExten, callerId, did, timeoutMs } = req.body || {};
    log.info(`POST /call/ivr ${number} → URA ${ivrContext || "ivr-1"},${ivrExten || "s"} via ${trunk || "SIP/TARIFADOR"}/${trunkPrefix || ""}`);
    const result = await callOriginator.callIvr({
      number, trunk, trunkPrefix, ivrContext, ivrExten, callerId, did, timeoutMs,
    });
    res.json({ success: true, message: "Chamada para URA originada", result });
  }));

  router.post("/hangup", asyncH(async (req, res) => {
    const { extension } = req.body || {};
    log.info(`POST /call/hangup ${extension}`);
    const result = await callOriginator.hangupExtension({ extension });
    res.json({ success: true, message: "Hangup enviado", result });
  }));

  return router;
}

// Express 4 não captura promise rejeitada de handler async — wrapper resolve isso
function asyncH(fn) {
  return (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
}

module.exports = { createCallRouter };
