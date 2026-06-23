const { DataTypes } = require("sequelize");

/**
 * dialer_campaign_lead_phones — N telefones por lead.
 * priority_order ASC = ordem de tentativa. Um lead nunca disca 2 telefones simultâneos.
 * phone_normalized é o que o engine usa para originar.
 */
module.exports = (sequelize) =>
  sequelize.define(
    "CampaignLeadPhone",
    {
      id: { type: DataTypes.BIGINT.UNSIGNED, primaryKey: true, autoIncrement: true },
      lead_id: { type: DataTypes.BIGINT.UNSIGNED, allowNull: false },
      phone: { type: DataTypes.STRING(30), allowNull: false },
      phone_normalized: { type: DataTypes.STRING(30), allowNull: false },
      phone_type: { type: DataTypes.STRING(20), allowNull: false, defaultValue: "UNKNOWN" },
      priority_order: { type: DataTypes.SMALLINT.UNSIGNED, allowNull: false, defaultValue: 1 },
      status: { type: DataTypes.STRING(30), allowNull: false, defaultValue: "AVAILABLE" },
      is_valid: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: true },
      is_blocked: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
      attempts_count: { type: DataTypes.INTEGER.UNSIGNED, allowNull: false, defaultValue: 0 },
      last_attempt_at: { type: DataTypes.DATE, allowNull: true },
      next_attempt_at: { type: DataTypes.DATE, allowNull: true },
      successful_at: { type: DataTypes.DATE, allowNull: true },
      created_at: { type: DataTypes.DATE, allowNull: true },
      updated_at: { type: DataTypes.DATE, allowNull: true },
    },
    {
      tableName: "dialer_campaign_lead_phones",
      timestamps: false,
    }
  );
