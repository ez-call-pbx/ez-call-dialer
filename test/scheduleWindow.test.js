const { test } = require("node:test");
const assert = require("node:assert/strict");
const { isWithinSchedule, isWithinDateRange } = require("../src/services/scheduleWindow");

// 2026-06-01 é uma SEGUNDA-FEIRA (Monday). Usamos um `now` FIXO em
// America/Sao_Paulo (offset -03:00) para determinismo — nada depende do relógio real.
const MONDAY_NOON = new Date("2026-06-01T12:00:00-03:00");

test("schedule null => sem restrição (true)", () => {
  assert.equal(isWithinSchedule(null, MONDAY_NOON), true);
});

test("schedule disabled (enabled:false) => sem restrição (true)", () => {
  const schedule = { enabled: false, days: ["Sunday"], start: "09:00", end: "18:00" };
  assert.equal(isWithinSchedule(schedule, MONDAY_NOON), true);
});

test("enabled + dia bate + horário dentro da janela => true", () => {
  const schedule = { enabled: true, days: ["Monday"], start: "09:00", end: "18:00" };
  assert.equal(isWithinSchedule(schedule, MONDAY_NOON), true);
});

test("enabled + dia NÃO bate => false", () => {
  const schedule = { enabled: true, days: ["Sunday"], start: "09:00", end: "18:00" };
  assert.equal(isWithinSchedule(schedule, MONDAY_NOON), false);
});

test("enabled + horário ANTES do start => false", () => {
  const schedule = { enabled: true, days: ["Monday"], start: "09:00", end: "18:00" };
  const eightAm = new Date("2026-06-01T08:00:00-03:00");
  assert.equal(isWithinSchedule(schedule, eightAm), false);
});

test("enabled + horário EXATAMENTE no end => false (janela é < end)", () => {
  const schedule = { enabled: true, days: ["Monday"], start: "09:00", end: "18:00" };
  const sixPm = new Date("2026-06-01T18:00:00-03:00");
  assert.equal(isWithinSchedule(schedule, sixPm), false);
});

test("enabled + dia bate + dentro do horário mas start/end ausente => false (defensivo)", () => {
  const schedule = { enabled: true, days: ["Monday"] };
  assert.equal(isWithinSchedule(schedule, MONDAY_NOON), false);
});

// ─── isWithinDateRange ────────────────────────────────────────────────────────
// "hoje" fixo: 2026-06-10 no fuso America/Sao_Paulo (offset -03:00).
// Passar explicitamente "America/Sao_Paulo" para todos os casos garante determinismo.
const TZ = "America/Sao_Paulo";
const NOW = new Date("2026-06-10T12:00:00-03:00"); // 10/jun/2026 12:00 SP = hoje

test("isWithinDateRange: starts_at null + ends_at null => sem restrição (true)", () => {
  assert.equal(isWithinDateRange(null, null, NOW, TZ), true);
});

test("isWithinDateRange: starts '2026-06-01' ends '2026-06-30' => hoje dentro (true)", () => {
  assert.equal(isWithinDateRange("2026-06-01 00:00:00", "2026-06-30 00:00:00", NOW, TZ), true);
});

test("isWithinDateRange: starts '2026-06-15' (futuro) => ainda não começou (false)", () => {
  assert.equal(isWithinDateRange("2026-06-15 00:00:00", null, NOW, TZ), false);
});

test("isWithinDateRange: ends '2026-06-05' (passado) => já terminou (false)", () => {
  assert.equal(isWithinDateRange(null, "2026-06-05 00:00:00", NOW, TZ), false);
});

test("isWithinDateRange: ends '2026-06-10' (hoje) => inclusivo (true)", () => {
  assert.equal(isWithinDateRange(null, "2026-06-10 00:00:00", NOW, TZ), true);
});

test("isWithinDateRange: starts '2026-06-10' (hoje) => inclusivo (true)", () => {
  assert.equal(isWithinDateRange("2026-06-10 00:00:00", null, NOW, TZ), true);
});

test("isWithinDateRange: Date objects como input (midnight SP) => mesmo resultado que string", () => {
  // new Date("2026-06-01T00:00:00-03:00") = meia-noite em SP = dia 01/jun/2026 (wall-clock SP).
  // new Date("2026-06-30T00:00:00-03:00") = dia 30/jun/2026.
  const startsDate = new Date("2026-06-01T00:00:00-03:00");
  const endsDate = new Date("2026-06-30T00:00:00-03:00");
  assert.equal(isWithinDateRange(startsDate, endsDate, NOW, TZ), true);
});

test("isWithinDateRange: Date starts futuro => false", () => {
  const startsDate = new Date("2026-06-15T00:00:00-03:00");
  assert.equal(isWithinDateRange(startsDate, null, NOW, TZ), false);
});
