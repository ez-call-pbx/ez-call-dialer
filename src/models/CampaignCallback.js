const { DataTypes } = require("sequelize");

/**
 * dialer_campaign_callbacks — rechamadas agendadas (disposition com requires_callback).
 * O consumo da fila de callbacks (originar quando scheduled_at chega) é estágio posterior;
 * aqui o TabulationService apenas CRIA o agendamento.
 */
module.exports = (sequelize) =>
  sequelize.define(
    "CampaignCallback",
    {
      id: { type: DataTypes.BIGINT.UNSIGNED, primaryKey: true, autoIncrement: true },
      campaign_id: { type: DataTypes.BIGINT.UNSIGNED, allowNull: false },
      lead_id: { type: DataTypes.BIGINT.UNSIGNED, allowNull: false },
      phone_id: { type: DataTypes.BIGINT.UNSIGNED, allowNull: true },
      attendance_id: { type: DataTypes.BIGINT.UNSIGNED, allowNull: true },
      disposition_id: { type: DataTypes.BIGINT.UNSIGNED, allowNull: true },
      agent_id: { type: DataTypes.INTEGER, allowNull: true },
      extension: { type: DataTypes.STRING(20), allowNull: true },
      scheduled_at: { type: DataTypes.DATE, allowNull: false },
      status: { type: DataTypes.STRING(30), allowNull: false, defaultValue: "PENDING" },
      notes: { type: DataTypes.TEXT, allowNull: true },
      completed_at: { type: DataTypes.DATE, allowNull: true },
      created_at: { type: DataTypes.DATE, allowNull: true },
      updated_at: { type: DataTypes.DATE, allowNull: true },
    },
    {
      tableName: "dialer_campaign_callbacks",
      timestamps: false,
    }
  );
