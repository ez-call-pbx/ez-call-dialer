const { DataTypes } = require("sequelize");

/**
 * dialer_campaign_agents — agentes habilitados numa campanha.
 * agent_id é INT (signed) — FK lógica para agents.id. extension espelha agents.extension.
 */
module.exports = (sequelize) =>
  sequelize.define(
    "CampaignAgent",
    {
      id: { type: DataTypes.BIGINT.UNSIGNED, primaryKey: true, autoIncrement: true },
      campaign_id: { type: DataTypes.BIGINT.UNSIGNED, allowNull: false },
      agent_id: { type: DataTypes.INTEGER, allowNull: false },
      extension: { type: DataTypes.STRING(20), allowNull: true },
      status: { type: DataTypes.STRING(20), allowNull: false, defaultValue: "ACTIVE" },
      created_at: { type: DataTypes.DATE, allowNull: true },
      updated_at: { type: DataTypes.DATE, allowNull: true },
    },
    {
      tableName: "dialer_campaign_agents",
      timestamps: false,
    }
  );
