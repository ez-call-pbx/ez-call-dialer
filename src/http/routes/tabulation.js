/**
 * Rota POST /attempts/:attemptId/disposition
 *
 * Aplica uma tabulação (qualificação) a um attempt, disparando a regra de domínio
 * correspondente (sucesso, bloqueio, callback, retentativa) via TabulationService.
 *
 * Body: { dispositionId, agentId?, extension?, notes?, callbackAt? }
 *
 * Erros do service já vêm com err.status/err.code (422/404) — o middleware de erro propaga.
 */
const express = require("express");

function createTabulationRouter({ tabulationService, log }) {
  const router = express.Router();

  router.post("/:attemptId/disposition", asyncH(async (req, res) => {
    const attemptId = Number(req.params.attemptId);
    const { dispositionId, agentId, extension, notes, callbackAt } = req.body || {};
    log.info(`POST /attempts/${attemptId}/disposition → disposition ${dispositionId}`);
    const result = await tabulationService.apply({
      attemptId, dispositionId, agentId, extension, notes, callbackAt,
    });
    res.json({ success: true, message: "Tabulação aplicada", result });
  }));

  return router;
}

function asyncH(fn) {
  return (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
}

module.exports = { createTabulationRouter };
