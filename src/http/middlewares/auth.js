/**
 * Middleware de autenticação simples via header `X-Api-Key`.
 *
 * Se `expectedKey` for null/vazio (env `DIALER_HTTP_API_KEY` não setada), o middleware
 * é NO-OP — todas as requests passam. Modo desenvolvimento.
 *
 * Comparação em tempo constante (não é crítico para uma API interna, mas custa pouco).
 */
function apiKeyMiddleware(expectedKey, log) {
  if (!expectedKey) {
    log.warn("HTTP sem X-Api-Key — endpoints públicos. Defina DIALER_HTTP_API_KEY em produção.");
    return (req, res, next) => next();
  }

  return (req, res, next) => {
    const provided = req.header("X-Api-Key") || req.header("x-api-key") || "";
    if (!safeEquals(provided, expectedKey)) {
      const err = new Error("X-Api-Key ausente ou inválido");
      err.status = 401;
      err.code = "UNAUTHORIZED";
      return next(err);
    }
    next();
  };
}

function safeEquals(a, b) {
  if (a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}

module.exports = { apiKeyMiddleware };
