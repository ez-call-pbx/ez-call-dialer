const moment = require("moment-timezone");

/**
 * A campanha pode discar AGORA? dayparting: dias da semana + janela de horário (mesmo dia).
 * schedule null/disabled => sem restrição (true). Fuso default America/Sao_Paulo.
 * @param {object|null} schedule { enabled, days:["Monday".."Sunday"], start:"HH:MM", end:"HH:MM" }
 * @param {Date|number} now
 * @param {string} tz
 */
function isWithinSchedule(schedule, now, tz = "America/Sao_Paulo") {
  if (!schedule || !schedule.enabled) return true;
  const days = Array.isArray(schedule.days) ? schedule.days : [];
  const { start, end } = schedule;
  if (typeof start !== "string" || typeof end !== "string" || !days.length) return false;
  const m = moment(now).tz(tz);
  const DAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
  const dayName = DAY_NAMES[m.day()];
  if (!days.includes(dayName)) return false;
  const hhmm = m.format("HH:mm"); // zero-padded → comparação lexicográfica correta
  return hhmm >= start && hhmm < end;
}

/**
 * Extrai a parte de data ("YYYY-MM-DD") de um valor que pode ser string ou Date.
 *
 * Sequelize retorna datetime como STRING quando `dialectOptions.dateStrings:true` está
 * configurado (padrão deste projeto em DbClient.js). Nesse caso usamos o date-part literal
 * da string (wall-clock armazenado), sem qualquer conversão de fuso — é o comportamento
 * correto: o operador salvou "2026-06-01 00:00:00" querendo dizer "começa em 1º de junho
 * no fuso da operação", e devemos ler exatamente isso.
 *
 * Se por algum motivo vier um objeto Date (ex.: testes ou futura mudança de config),
 * formatamos no fuso `tz` para obter o dia wall-clock equivalente.
 *
 * @param {string|Date|null} v
 * @param {string} tz - fuso da operação (usado só quando v for Date)
 * @returns {string|null} "YYYY-MM-DD" ou null
 */
function toDateStr(v, tz) {
  if (v == null) return null;
  // Sequelize com dateStrings:true retorna "YYYY-MM-DD HH:MM:SS" — pega os 10 primeiros chars.
  if (typeof v === "string") return v.slice(0, 10);
  // Date object: formata no fuso da operação para obter o dia wall-clock correto.
  return moment(v).tz(tz).format("YYYY-MM-DD");
}

/**
 * A campanha está dentro do período de vigência (starts_at / ends_at)?
 * Comparação inclusiva em nível de dia calendário, no fuso da operação.
 *
 * - starts_at null → sem restrição no início (começa imediatamente).
 * - ends_at null → sem restrição no fim (não tem data de encerramento).
 * - ends_at inclusivo: a campanha disca ATÉ o dia ends_at (inclusive).
 *
 * @param {string|Date|null} startsAt - valor de dialer_campaigns.starts_at
 * @param {string|Date|null} endsAt   - valor de dialer_campaigns.ends_at
 * @param {Date|number} now
 * @param {string} tz
 */
function isWithinDateRange(startsAt, endsAt, now, tz = "America/Sao_Paulo") {
  const today = moment(now).tz(tz).format("YYYY-MM-DD");
  const s = toDateStr(startsAt, tz);
  const e = toDateStr(endsAt, tz);
  if (s && today < s) return false; // ainda não começou
  if (e && today > e) return false; // já terminou (inclusivo: vale ATÉ o dia 'e')
  return true;
}

module.exports = { isWithinSchedule, isWithinDateRange };
