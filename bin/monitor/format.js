/**
 * Helpers de formatação para o monitor.
 * Funções puras, sem dependência de blessed.
 */

/**
 * Formata duração em segundos como "12s" / "1m 30s" / "1h 02m" / "2d 03h".
 * Bom para coluna "há quanto tempo" sem ocupar muito espaço.
 */
function humanDuration(seconds) {
  if (seconds == null || isNaN(seconds)) return "—";
  const s = Math.floor(seconds);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${String(s % 60).padStart(2, "0")}s`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ${String(m % 60).padStart(2, "0")}m`;
  const d = Math.floor(h / 24);
  return `${d}d ${String(h % 24).padStart(2, "0")}h`;
}

/**
 * Diferença entre uma ISO timestamp e agora, em segundos.
 * Retorna null se a string for inválida.
 */
function ageSinceIso(iso) {
  if (!iso) return null;
  const t = Date.parse(iso);
  if (isNaN(t)) return null;
  return Math.round((Date.now() - t) / 1000);
}

/**
 * Tag de cor blessed para o estado de um agente. Permite leitura rápida da tabela.
 *   IDLE          → verde
 *   PAUSED        → amarelo
 *   PAUSED_LOCKED → vermelho-bg
 *   LOGIN_LOCKED  → vermelho
 *   OFFLINE       → cinza
 */
function stateTag(state) {
  switch (state) {
    case "IDLE":           return `{green-fg}${state}{/}`;
    case "PAUSED":         return `{yellow-fg}${state}{/}`;
    case "PAUSED_LOCKED":  return `{black-fg}{red-bg}${state}{/}`;
    case "LOGIN_LOCKED":   return `{red-fg}${state}{/}`;
    case "OFFLINE":        return `{gray-fg}${state}{/}`;
    default:               return state;
  }
}

/**
 * Tag de cor para o estado de uma chamada.
 */
function callStateTag(state) {
  switch (state) {
    case "ORIGINATED": return `{cyan-fg}${state}{/}`;
    case "RINGING":    return `{yellow-fg}${state}{/}`;
    case "ANSWERED":   return `{green-fg}${state}{/}`;
    case "HUNG_UP":    return `{magenta-fg}${state}{/}`;
    case "WRAP_UP":    return `{blue-fg}${state}{/}`;
    case "CLOSED":     return `{gray-fg}${state}{/}`;
    case "NO_ANSWER":
    case "BUSY":
    case "FAILED":     return `{red-fg}${state}{/}`;
    default:           return state;
  }
}

/**
 * Marcador de DND para a coluna Estado (observabilidade): só aparece quando o ramal
 * ESTÁ em DND (`dnd === true`). `false`/`null` (sem DND ou sem leitura fresca) → vazio,
 * para não poluir. Explica "IDLE mas não disca" num relance.
 */
function dndTag(dnd) {
  return dnd === true ? "{red-fg}DND{/}" : "";
}

/**
 * Trunca um string para `n` caracteres, anexando "…" se cortar.
 * Usado em LinkedID/UniqueID que são longos demais para a tabela.
 */
function truncate(s, n) {
  if (s == null) return "—";
  const str = String(s);
  if (str.length <= n) return str;
  return str.slice(0, n - 1) + "…";
}

module.exports = {
  humanDuration,
  ageSinceIso,
  stateTag,
  callStateTag,
  dndTag,
  truncate,
};
