const { DataTypes } = require("sequelize");

/**
 * dialer_campaign_disposition_history — uma linha por tabulação aplicada (auditoria).
 * O histórico nunca é deletado (premissa do schema): cada qualificação fica registrada
 * com quem (agent_id/extension), quando, e o contexto (attempt/phone/lead).
 */
module.exports = (sequelize) =>
  sequelize.define(
    "CampaignDispositionHistory",
    {
      id: { type: DataTypes.BIGINT.UNSIGNED, primaryKey: true, autoIncrement: true },
      campaign_id: { type: DataTypes.BIGINT.UNSIGNED, allowNull: false },
      lead_id: { type: DataTypes.BIGINT.UNSIGNED, allowNull: false },
      phone_id: { type: DataTypes.BIGINT.UNSIGNED, allowNull: true },
      attempt_id: { type: DataTypes.BIGINT.UNSIGNED, allowNull: true },
      attendance_id: { type: DataTypes.BIGINT.UNSIGNED, allowNull: true },
      disposition_id: { type: DataTypes.BIGINT.UNSIGNED, allowNull: false },
      agent_id: { type: DataTypes.INTEGER, allowNull: true },
      extension: { type: DataTypes.STRING(20), allowNull: true },
      notes: { type: DataTypes.TEXT, allowNull: true },
      created_at: { type: DataTypes.DATE, allowNull: true },
    },
    {
      tableName: "dialer_campaign_disposition_history",
      timestamps: false,
    }
  );
