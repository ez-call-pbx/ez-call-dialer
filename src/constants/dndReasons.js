/**
 * dndReasons — espelho da fonte de verdade dos MOTIVOS de DND.
 *
 * Canônico (PHP): ez-call-api/App/Util/DndReason.php
 * Doc:            ez-call-api/docs/DND_REASONS.md
 * Espelho (TS):   ez-call-frontend/src/lib/monitoring/dnd-reasons.ts
 *
 * O valor gravado no AstDB (família `DND`, key = ramal) é um MOTIVO, não um
 * booleano. Mesmo vocabulário vale para o `reason` do QueuePause.
 *
 * CONVENÇÃO DO FIO: `BASE-QUALIFICADOR`, UPPER-CASE em INGLÊS, com HÍFEN.
 * A BASE governa a pertinência; o QUALIFICADOR revela a origem/propósito.
 * `normalize()` casa pela BASE (prefixo até o 1º hífen).
 *
 * O dialer só EMITE `DIALER_TABULATION`, mas mantém o catálogo completo
 * para paridade entre serviços.
 */

const DndReason = {
  // Bases
  LOGOUT: "LOGOUT",
  PAUSE: "PAUSE",
  LOGIN: "LOGIN",
  MANUAL: "MANUAL",
  DEVICE: "DEVICE",
  DIALER: "DIALER",
  SYSTEM: "SYSTEM",
  UNKNOWN: "UNKNOWN",
  // Códigos qualificados (valor de fio)
  LOGOUT_AGENT: "LOGOUT-AGENT",
  LOGOUT_SUPERVISOR: "LOGOUT-SUPERVISOR",
  LOGOUT_SYSTEM: "LOGOUT-SYSTEM",
  PAUSE_PRODUCTIVE: "PAUSE-PRODUCTIVE",
  PAUSE_UNPRODUCTIVE: "PAUSE-UNPRODUCTIVE",
  LOGIN_LOCKED: "LOGIN-LOCKED",
  LOGIN_UNVALIDATED: "LOGIN-UNVALIDATED",
  MANUAL_PANEL: "MANUAL-PANEL",
  DIALER_TABULATION: "DIALER-TABULATION",
};

const BASES = [
  DndReason.LOGOUT,
  DndReason.PAUSE,
  DndReason.LOGIN,
  DndReason.MANUAL,
  DndReason.DEVICE,
  DndReason.DIALER,
  DndReason.SYSTEM,
];

// Labels PT-BR (texto de UI). Aceita código qualificado OU base.
const LABELS = {
  [DndReason.LOGOUT]: "Deslogado",
  [DndReason.LOGOUT_AGENT]: "Deslogado (agente)",
  [DndReason.LOGOUT_SUPERVISOR]: "Deslogado (supervisor)",
  [DndReason.LOGOUT_SYSTEM]: "Deslogado (sistema)",
  [DndReason.PAUSE]: "Em pausa",
  [DndReason.PAUSE_PRODUCTIVE]: "Pausa produtiva",
  [DndReason.PAUSE_UNPRODUCTIVE]: "Pausa improdutiva",
  [DndReason.LOGIN]: "Login",
  [DndReason.LOGIN_LOCKED]: "Login bloqueado",
  [DndReason.LOGIN_UNVALIDATED]: "Login não validado",
  [DndReason.MANUAL]: "DND manual",
  [DndReason.MANUAL_PANEL]: "DND manual",
  [DndReason.DEVICE]: "Aparelho em DND",
  [DndReason.DIALER]: "Discador",
  [DndReason.DIALER_TABULATION]: "Em tabulação",
  [DndReason.SYSTEM]: "Indisponível (sistema)",
  [DndReason.UNKNOWN]: "Indisponível",
};

/** Valor de fio do logout preservando a origem (logout("AGENT") => "LOGOUT-AGENT"). */
function logout(channel = "AGENT") {
  const c = String(channel == null ? "" : channel).trim().toUpperCase();
  return c === "" ? DndReason.LOGOUT : `${DndReason.LOGOUT}-${c}`;
}

/** Mapeia o type da pausa (PT: PRODUTIVO/IMPRODUTIVO) → código inglês; desconhecido → base PAUSE. */
function pause(type) {
  const t = String(type == null ? "" : type).trim().toUpperCase();
  if (t === "PRODUTIVO") return DndReason.PAUSE_PRODUCTIVE;
  if (t === "IMPRODUTIVO") return DndReason.PAUSE_UNPRODUCTIVE;
  return DndReason.PAUSE;
}

/** Resolve um valor cru para a BASE canônica (desconhecido/vazio → UNKNOWN). */
function normalize(raw) {
  if (raw == null || String(raw).trim() === "") return DndReason.UNKNOWN;
  const v = String(raw).trim().toUpperCase();
  const pos = v.indexOf("-");
  const base = pos === -1 ? v : v.slice(0, pos);
  return BASES.includes(base) ? base : DndReason.UNKNOWN;
}

/** Qualificador (parte após o 1º hífen) ou null. */
function qualifier(raw) {
  const v = String(raw == null ? "" : raw).trim().toUpperCase();
  const pos = v.indexOf("-");
  return pos === -1 ? null : v.slice(pos + 1) || null;
}

/** Label PT-BR — tenta o código completo, cai para a base, depois UNKNOWN. */
function label(raw) {
  const v = String(raw == null ? "" : raw).trim().toUpperCase();
  if (LABELS[v]) return LABELS[v];
  return LABELS[normalize(raw)] || LABELS[DndReason.UNKNOWN];
}

module.exports = { DndReason, BASES, LABELS, logout, pause, normalize, qualifier, label };
