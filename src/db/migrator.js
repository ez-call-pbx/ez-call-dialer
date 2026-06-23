const path = require("path");
const fs = require("fs");
const { Umzug, SequelizeStorage } = require("umzug");

const MIGRATIONS_DIR = path.join(__dirname, "..", "..", "migrations");

/**
 * Runner de migrations do ez-call-dialer.
 *
 * Decisões (ver memória project_dialer_campaign_schema_phase1):
 *   - Motor: umzug v3 (sem CLI), rodado no boot do DialerService.
 *   - Formato: SQL cru em migrations/NNNN-*.sql (espelha o estilo dos init-db/*.sql do workspace).
 *   - Storage: SequelizeStorage com tabela de controle `dialer_migrations` (prefixo dialer_ deixa
 *     claro no schema `dialer` que a tabela é deste serviço; o PHP a ignora).
 *   - Escopo: SOMENTE tabelas dialer_*. Nunca toca em tabelas existentes do EzCall.
 *
 * Por que dividir os statements em vez de `multipleStatements:true`:
 *   o DbClient compartilhado NÃO habilita multipleStatements (evita superfície de SQL injection
 *   e mantém o pool consistente para o resto do serviço). Aqui dividimos o arquivo em statements
 *   e rodamos um a um DENTRO de uma transação — assim um erro aponta o statement exato e um
 *   arquivo parcialmente aplicado nunca fica meio-criado.
 */

/**
 * Divide um script SQL em statements executáveis individualmente.
 *
 * Remove comentários de linha (-- ...) e respeita aspas simples/duplas e crases para não
 * quebrar em `;` que esteja dentro de uma string ou COMMENT inline. NÃO suporta DELIMITER /
 * procedures / triggers — as tabelas dialer_* são DDL simples (CREATE TABLE / ALTER TABLE),
 * então isso é suficiente e está documentado como limitação.
 */
function splitStatements(sql) {
  const statements = [];
  let current = "";
  let inSingle = false;
  let inDouble = false;
  let inBacktick = false;
  let inLineComment = false;

  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i];
    const next = sql[i + 1];

    if (inLineComment) {
      if (ch === "\n") {
        inLineComment = false;
        current += ch;
      }
      continue;
    }

    if (!inSingle && !inDouble && !inBacktick && ch === "-" && next === "-") {
      inLineComment = true;
      i++; // pula o segundo '-'
      continue;
    }

    if (!inDouble && !inBacktick && ch === "'" && !inSingle) inSingle = true;
    else if (inSingle && ch === "'") inSingle = false;
    else if (!inSingle && !inBacktick && ch === '"' && !inDouble) inDouble = true;
    else if (inDouble && ch === '"') inDouble = false;
    else if (!inSingle && !inDouble && ch === "`" && !inBacktick) inBacktick = true;
    else if (inBacktick && ch === "`") inBacktick = false;

    if (ch === ";" && !inSingle && !inDouble && !inBacktick) {
      const trimmed = current.trim();
      if (trimmed) statements.push(trimmed);
      current = "";
      continue;
    }

    current += ch;
  }

  const tail = current.trim();
  if (tail) statements.push(tail);
  return statements;
}

/**
 * Resolver custom: cada migration .sql vira um objeto { name, up, down }.
 *   up()   → executa os statements do arquivo dentro de uma transação.
 *   down() → procura um par <nome>.down.sql; se não existir, lança erro explicativo
 *            (migrations DDL nem sempre são reversíveis com segurança).
 */
function makeResolver(sequelize, log) {
  return ({ name, path: filePath }) => ({
    name,
    up: async () => {
      const sql = fs.readFileSync(filePath, "utf8");
      const statements = splitStatements(sql);
      log.debug(`[${name}] ${statements.length} statement(s)`);
      await sequelize.transaction(async (transaction) => {
        for (const stmt of statements) {
          await sequelize.query(stmt, { transaction, raw: true });
        }
      });
    },
    down: async () => {
      const downPath = filePath.replace(/\.sql$/i, ".down.sql");
      if (!fs.existsSync(downPath)) {
        throw new Error(
          `Migration ${name} não tem par .down.sql — reversão não suportada. ` +
          `Crie ${path.basename(downPath)} se precisar reverter.`
        );
      }
      const sql = fs.readFileSync(downPath, "utf8");
      await sequelize.transaction(async (transaction) => {
        for (const stmt of splitStatements(sql)) {
          await sequelize.query(stmt, { transaction, raw: true });
        }
      });
    },
  });
}

function createMigrator(sequelize, log) {
  return new Umzug({
    migrations: {
      glob: ["*.sql", { cwd: MIGRATIONS_DIR }],
      resolve: makeResolver(sequelize, log),
    },
    context: sequelize,
    storage: new SequelizeStorage({
      sequelize,
      tableName: "dialer_migrations",
    }),
    // Logger do umzug ligado ao logger do serviço (sem o ruído verboso do default).
    logger: {
      info: (msg) => log.debug("[umzug]", typeof msg === "object" ? JSON.stringify(msg) : msg),
      warn: (msg) => log.warn("[umzug]", typeof msg === "object" ? JSON.stringify(msg) : msg),
      error: (msg) => log.error("[umzug]", typeof msg === "object" ? JSON.stringify(msg) : msg),
      debug: () => {},
    },
  });
}

/**
 * Roda as migrations pendentes. Chamado no boot, DEPOIS de connect() e ANTES de register().
 * Idempotente: migrations já aplicadas (registradas em dialer_migrations) não rodam de novo.
 */
async function runPendingMigrations(sequelize, log) {
  if (!fs.existsSync(MIGRATIONS_DIR)) {
    log.warn(`Pasta de migrations não existe: ${MIGRATIONS_DIR} — nada a aplicar.`);
    return [];
  }
  const umzug = createMigrator(sequelize, log);
  const pending = await umzug.pending();
  if (pending.length === 0) {
    log.info("Nenhuma migration pendente.");
    return [];
  }
  log.info(`Aplicando ${pending.length} migration(s): ${pending.map((m) => m.name).join(", ")}`);
  const applied = await umzug.up();
  log.info(`Migrations aplicadas: ${applied.map((m) => m.name).join(", ")}`);
  return applied;
}

module.exports = { createMigrator, runPendingMigrations, splitStatements };
