/**
 * GET /health
 *
 * Retorna status do serviço + dependências (AMI, Redis, MySQL).
 * Útil para liveness/readiness no compose ou monitoramento externo.
 *
 * Resposta sempre 200 (mesmo se alguma dep estiver degradada), com flag `healthy`
 * indicando o estado geral. Quem chama decide o que fazer com 200+healthy=false.
 *
 * Por que 200 sempre: ferramentas como cURL/Postman precisam ver o body para
 * diagnosticar. Se devolvesse 503, alguns clientes mascarariam o JSON.
 */
const express = require("express");

function createHealthRouter({ healthChecker }) {
  const router = express.Router();

  router.get("/", async (req, res, next) => {
    try {
      const status = await healthChecker.check();
      res.json({
        success: true,
        healthy: status.healthy,
        ...status,
      });
    } catch (err) {
      next(err);
    }
  });

  return router;
}

module.exports = { createHealthRouter };
