const { Sequelize } = require("sequelize");

/**
 * Cliente MySQL via Sequelize 6, apontado para o schema `dialer` (env DIALER_DB_NAME).
 *
 * Responsabilidades de boot:
 *   1. `ensureDatabase()` — cria o schema `dialer` se não existir (CREATE DATABASE IF NOT EXISTS).
 *      Deve ser chamado ANTES de connect(), pois connect() já tenta usar o banco.
 *   2. `connect()` — autentica e expõe a instância Sequelize para os models.
 *   3. `runPendingMigrations()` (migrator.js) — aplica as migrations Sequelize pendentes.
 *
 * O schema `dialer` é de responsabilidade EXCLUSIVA deste serviço — o init-db do MySQL
 * NÃO cria o banco dialer. Migrar para outro servidor = ajustar DIALER_DB_HOST/PORT/USER/PASS.
 */
class DbClient {
  constructor(config, log) {
    this.config = config;
    this.log = log;
    this.sequelize = null;
  }

  async connect() {
    const sequelize = new Sequelize(
      this.config.database,
      this.config.user,
      this.config.password,
      {
        host: this.config.host,
        port: this.config.port,
        dialect: "mysql",
        // Logging do Sequelize: integrado ao logger do serviço, só em DEBUG
        logging: (sql) => this.log.debug("[SQL]", sql),
        pool: this.config.pool,
        define: {
          // Convenções padrão para todos os models declarados depois
          underscored: true,
          freezeTableName: false,
          timestamps: true,
        },
        dialectOptions: {
          // Forçar timezone explícito evita o bug clássico de +/- 3h ao ler datetime
          dateStrings: true,
          typeCast: true,
        },
        timezone: "-03:00", // Sao_Paulo (sem DST atualmente)
      }
    );

    await sequelize.authenticate();
    this.sequelize = sequelize;
    this.log.info(`MySQL conectado em ${this.config.host}:${this.config.port} (db ${this.config.database})`);
    return sequelize;
  }

  async ensureDatabase() {
    const name = this.config.database;
    // database vem de env confiável (ops), mas validamos como identificador simples por garantia.
    if (!/^[A-Za-z0-9_]+$/.test(name)) {
      throw new Error(`Nome de database inválido: ${name}`);
    }
    const admin = new Sequelize(null, this.config.user, this.config.password, {
      host: this.config.host,
      port: this.config.port,
      dialect: "mysql",
      logging: false,
    });
    try {
      await admin.query(
        "CREATE DATABASE IF NOT EXISTS `" + name + "` " +
        "DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci"
      );
      this.log.info(`Database \`${name}\` garantido`);
    } finally {
      await admin.close();
    }
  }

  async disconnect() {
    if (this.sequelize) {
      await this.sequelize.close().catch((err) => this.log.error("Erro ao fechar MySQL:", err.message));
      this.sequelize = null;
      this.log.info("MySQL desconectado");
    }
  }
}

module.exports = DbClient;
