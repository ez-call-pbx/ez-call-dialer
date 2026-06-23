/**
 * Middlewares de erro e 404 — padronizam toda resposta de erro em:
 *   { success: false, error: <string>, code: <string> }
 *
 * Convenções de `err.code` que os routes lançam:
 *   - "BAD_REQUEST"        → 422 (body inválido / campo obrigatório ausente)
 *   - "UNAUTHORIZED"       → 401 (X-Api-Key incorreto)
 *   - "AMI_DISCONNECTED"   → 503 (AmiClient sem conexão no momento)
 *   - "TIMEOUT"            → 504 (Originate não recebeu OriginateResponse a tempo)
 *   - "INTERNAL"           → 500 (qualquer outro)
 *
 * Erros lançados pelo `AmiClient` (timeout/desconexão) são detectados via mensagem
 * e mapeados para os códigos acima.
 */

function notFoundMiddleware(req, res /*, next */) {
  res.status(404).json({
    success: false,
    error: `rota não encontrada: ${req.method} ${req.path}`,
    code: "NOT_FOUND",
  });
}

function errorMiddleware(log) {
  // eslint-disable-next-line no-unused-vars
  return function (err, req, res, _next) {
    let status = err.status || 500;
    let code = err.code || "INTERNAL";

    // Mapeamento de erros conhecidos do AmiClient/CallOriginator
    const msg = String(err.message || "").toLowerCase();
    if (msg.includes("ami não conectado") || msg.includes("ami nao conectado")) {
      status = 503;
      code = "AMI_DISCONNECTED";
    } else if (msg.includes("timeout")) {
      status = 504;
      code = "TIMEOUT";
    }

    log.warn(`HTTP ${status} ${req.method} ${req.path} → ${code}: ${err.message}`);

    res.status(status).json({
      success: false,
      error: err.message || "erro interno",
      code,
    });
  };
}

module.exports = { notFoundMiddleware, errorMiddleware };
