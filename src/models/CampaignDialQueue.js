const { DataTypes } = require("sequelize");

/**
 * dialer_campaign_dial_queue — fila operacional consumida pelo engine.
 *
 * O engine consome EXCLUSIVAMENTE esta tabela (não monta fila a partir do mailing).
 * Ciclo de status: PENDING → RESERVED → DIALING → ANSWERED/FAILED → COMPLETED/SKIPPED.
 *
 * callback_key é coluna GERADA (COALESCE(callback_id,0) STORED) usada só no UNIQUE de
 * deduplicação — NÃO é declarada aqui porque o engine nunca a escreve e o Sequelize não
 * deve tentar inseri-la/atualizá-la.
 *
 * reserved_by / reserved_at / reservation_expires_at suportam o claim transacional
 * (FOR UPDATE SKIP LOCKED) e a recuperação de reservas vencidas.
 */
module.exports = (sequelize) =>
  sequelize.define(
    "CampaignDialQueue",
    {
      id: { type: DataTypes.BIGINT.UNSIGNED, primaryKey: true, autoIncrement: true },
      campaign_id: { type: DataTypes.BIGINT.UNSIGNED, allowNull: false },
      lead_id: { type: DataTypes.BIGINT.UNSIGNED, allowNull: false },
      phone_id: { type: DataTypes.BIGINT.UNSIGNED, allowNull: false },
      callback_id: { type: DataTypes.BIGINT.UNSIGNED, allowNull: true },
      priority: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 100 },
      status: { type: DataTypes.STRING(30), allowNull: false, defaultValue: "PENDING" },
      available_at: { type: DataTypes.DATE, allowNull: false },
      attempts_count: { type: DataTypes.INTEGER.UNSIGNED, allowNull: false, defaultValue: 0 },
      max_attempts: { type: DataTypes.INTEGER.UNSIGNED, allowNull: false, defaultValue: 3 },
      reserved_by: { type: DataTypes.STRING(100), allowNull: true },
      reserved_at: { type: DataTypes.DATE, allowNull: true },
      reservation_expires_at: { type: DataTypes.DATE, allowNull: true },
      last_attempt_id: { type: DataTypes.BIGINT.UNSIGNED, allowNull: true },
      last_disposition_id: { type: DataTypes.BIGINT.UNSIGNED, allowNull: true },
      created_at: { type: DataTypes.DATE, allowNull: true },
      updated_at: { type: DataTypes.DATE, allowNull: true },
    },
    {
      tableName: "dialer_campaign_dial_queue",
      timestamps: false,
    }
  );
