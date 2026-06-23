const DialerService = require("./src/DialerService");

const service = new DialerService();

let shuttingDown = false;
const shutdown = async (signal) => {
  if (shuttingDown) return;
  shuttingDown = true;
  try {
    await service.stop(signal);
  } finally {
    // Força saída após 10s caso algo trave (ex.: AMI sem responder)
    setTimeout(() => process.exit(1), 10000).unref();
    process.exit(0);
  }
};

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT",  () => shutdown("SIGINT"));
process.on("uncaughtException", (err) => {
  console.error("[FATAL] uncaughtException:", err);
  shutdown("uncaughtException");
});
process.on("unhandledRejection", (reason) => {
  console.error("[FATAL] unhandledRejection:", reason);
});

service.start().catch((err) => {
  console.error("[FATAL] Falha ao iniciar DialerService:", err);
  process.exit(1);
});
