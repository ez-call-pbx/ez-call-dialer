#!/usr/bin/env node
/**
 * ez-call-dialer monitor — UI de terminal para visualizar o estado do dialer em tempo real.
 *
 * Conecta no mesmo Redis que o dialer usa, lê a chave `dialer:debug:snapshot` (publicada
 * pelo SnapshotPublisher no fim de cada tick) e renderiza 4 painéis blessed:
 * Campanhas / Agentes / Chamadas / Pacing.
 *
 * NÃO depende do dialer estar no mesmo processo, nem na mesma máquina — basta enxergar o Redis.
 * Em produção: roda em outra máquina apontando para o Redis do cluster.
 * Em dev local: roda em outra janela do terminal apontando para o Redis em localhost.
 *
 * Comandos:
 *   q / Ctrl+C        sair
 *   r                 forçar refresh imediato
 *   p                 pausar/retomar refresh automático
 *   Tab / ← →         navegar entre painéis
 *   ↑ ↓               rolar linhas no painel atual
 *   Enter             zoom no painel focado (Esc volta)
 *
 * Snapshot ausente (chave Redis expirou): header fica vermelho com "aguardando snapshot…".
 */
const { createClient } = require("redis");
const { buildScreen } = require("./monitor/screen");

// O monitor lê SUAS PRÓPRIAS envs (não usa src/config.js) porque só precisa do Redis +
// chave do snapshot. Usar o config completo do dialer forçaria exigir ASTERISK_*/EZCALL_DB_*
// que o monitor nunca toca — pollui o .env.monitor sem razão.
const monitorConfig = {
  redis: {
    host: process.env.REDIS_HOST || "127.0.0.1",
    port: parseInt(process.env.REDIS_PORT || "6379", 10),
    password: process.env.REDIS_PASSWORD || process.env.REDIS_PASS || null,
    db: parseInt(process.env.REDIS_DB || "0", 10),
  },
  snapshotKey: process.env.DIALER_SNAPSHOT_KEY || "dialer:debug:snapshot",
};

const REFRESH_INTERVAL_MS = 5000; // mesma cadência do tick por design

let isPaused = false;
let lastSnapshot = null;
let refreshTimer = null;

(async () => {
  // ─── Redis ────────────────────────────────────────────────────────────
  const client = createClient({
    socket: { host: monitorConfig.redis.host, port: monitorConfig.redis.port, connectTimeout: 5000 },
    password: monitorConfig.redis.password || undefined,
    database: monitorConfig.redis.db,
  });
  client.on("error", (err) => {
    // Não usamos console.error porque blessed pode não estar pronto. Vai para stderr direto.
    process.stderr.write(`[monitor] Redis error: ${err.message}\n`);
  });
  await client.connect();

  // ─── UI ───────────────────────────────────────────────────────────────
  const ui = buildScreen();
  const { screen, header, campaigns, agents, calls, pacing, applyPendingLabels } = ui;

  // Primeiro render SEM labels (workaround do bug de label do blessed)
  screen.render();
  // Agora que _clines está populado, podemos anexar os labels com segurança
  applyPendingLabels();
  screen.render();

  function applySnapshot(snapshot) {
    lastSnapshot = snapshot;
    header.update(snapshot?.meta || null);
    campaigns.update(snapshot?.campaigns || []);
    agents.update(snapshot?.agents || []);
    calls.update(snapshot?.calls || { active: [], recentClosed: [] });
    pacing.update(snapshot?.campaigns || []);
    screen.render();
  }

  async function fetchAndApply() {
    try {
      const raw = await client.get(monitorConfig.snapshotKey);
      if (!raw) {
        // Chave não existe (dialer offline ou TTL expirado)
        applySnapshot(null);
        return;
      }
      const parsed = JSON.parse(raw);
      applySnapshot(parsed);
    } catch (err) {
      // Render header com "erro" e mantém os dados antigos visíveis pra debug
      process.stderr.write(`[monitor] fetch falhou: ${err.message}\n`);
    }
  }

  function startLoop() {
    if (refreshTimer) return;
    refreshTimer = setInterval(() => {
      if (!isPaused) fetchAndApply();
    }, REFRESH_INTERVAL_MS);
  }
  function stopLoop() {
    if (refreshTimer) { clearInterval(refreshTimer); refreshTimer = null; }
  }

  // ─── Teclado global (q/r/p) — Tab/setas/Enter/Esc já tratados em screen.js ──
  screen.key(["q", "C-c"], () => shutdown(0));
  screen.key(["r"], () => fetchAndApply());
  screen.key(["p"], () => {
    isPaused = !isPaused;
    // Reaplica o último snapshot para que o header reflita o estado pausa (opcionalmente).
    // O label de "pausado" fica no screen.title visual — minimal mudança.
    screen.title = isPaused
      ? "ez-call-dialer monitor [PAUSADO]"
      : "ez-call-dialer monitor";
    if (lastSnapshot) applySnapshot(lastSnapshot);
  });

  // Tratamento de saída
  async function shutdown(code) {
    stopLoop();
    try { screen.destroy(); } catch (_) { /* ignore */ }
    try { if (client.isOpen) await client.quit(); } catch (_) { /* ignore */ }
    process.exit(code);
  }

  process.on("SIGTERM", () => shutdown(0));
  process.on("SIGINT", () => shutdown(0));
  process.on("uncaughtException", (err) => {
    process.stderr.write(`[monitor] uncaught: ${err.message}\n${err.stack}\n`);
    shutdown(1);
  });

  // Primeiro fetch imediato + agenda
  await fetchAndApply();
  startLoop();
})().catch((err) => {
  process.stderr.write(`[monitor] fatal: ${err.message}\n${err.stack}\n`);
  process.exit(1);
});
