/**
 * HttpServer
 *
 * Servidor Express minimal do dialer. Expõe:
 *   - GET  /health
 *   - POST /call/extension   (espelha makeCall do ez-call-api PHP)
 *   - POST /call/queue       (espelha makeCallByQueue)
 *   - POST /call/hangup      (espelha hangupCall)
 *
 * Design:
 *   - Bind controlado por env (`DIALER_HTTP_HOST`/`PORT`). Em prod, ficar em 0.0.0.0
 *     mas SEM publish no compose — só serviços na network ez-net enxergam.
 *   - Auth opcional via header `X-Api-Key`. Sem env definida = público (modo dev).
 *   - Middleware de erros padroniza `{success:false, error, code}`.
 *   - `start()` retorna Promise que resolve QUANDO a porta está ouvindo.
 *   - `stop()` fecha conexões em curso para não pendurar shutdown.
 */
const express = require("express");
const { createCallRouter } = require("./routes/call");
const { createHealthRouter } = require("./routes/health");
const { createTabulationRouter } = require("./routes/tabulation");
const { errorMiddleware, notFoundMiddleware } = require("./middlewares/errors");
const { apiKeyMiddleware } = require("./middlewares/auth");

class HttpServer {
  constructor({ config, log, callOriginator, healthChecker, tabulationService }) {
    this.config = config;            // config.http
    this.log = log;
    this.callOriginator = callOriginator;
    this.healthChecker = healthChecker;
    this.tabulationService = tabulationService;
    this.app = null;
    this.server = null;
  }

  build() {
    const app = express();
    app.disable("x-powered-by");
    app.use(express.json({ limit: "100kb" }));

    // /health não exige auth — usado por k8s/docker para liveness/readiness
    app.use("/health", createHealthRouter({ healthChecker: this.healthChecker }));

    // Demais rotas atrás de auth opcional
    app.use(apiKeyMiddleware(this.config.apiKey, this.log));
    app.use("/call", createCallRouter({ callOriginator: this.callOriginator, log: this.log }));
    if (this.tabulationService) {
      app.use("/attempts", createTabulationRouter({ tabulationService: this.tabulationService, log: this.log }));
    }

    app.use(notFoundMiddleware);
    app.use(errorMiddleware(this.log));

    this.app = app;
    return app;
  }

  start() {
    if (!this.app) this.build();
    return new Promise((resolve, reject) => {
      this.server = this.app.listen(this.config.port, this.config.host, (err) => {
        if (err) return reject(err);
        this.log.info(`HTTP escutando em ${this.config.host}:${this.config.port}` +
                      (this.config.apiKey ? " (X-Api-Key obrigatório)" : " (público — sem X-Api-Key)"));
        resolve();
      });
      this.server.on("error", (err) => {
        this.log.error("HTTP server error:", err.message);
      });
    });
  }

  async stop() {
    if (!this.server) return;
    await new Promise((resolve) => {
      // close() não derruba conexões pendentes; força com closeAllConnections (Node 18.2+)
      this.server.close(() => resolve());
      if (typeof this.server.closeAllConnections === "function") {
        this.server.closeAllConnections();
      }
    });
    this.log.info("HTTP encerrado.");
  }
}

module.exports = HttpServer;
