const { DataTypes } = require("sequelize");

/**
 * dialer_campaign_leads — contato operacional dentro de uma campanha (NÃO é CRM global).
 * Carrega os ponteiros de sucesso (successful_phone_id/attempt_id) e contadores de tentativa.
 */
module.exports = (sequelize) =>
  sequelize.define(
    "CampaignLead",
    {
      id: { type: DataTypes.BIGINT.UNSIGNED, primaryKey: true, autoIncrement: true },
      campaign_id: { type: DataTypes.BIGINT.UNSIGNED, allowNull: false },
      list_id: { type: DataTypes.BIGINT.UNSIGNED, allowNull: false },
      import_id: { type: DataTypes.BIGINT.UNSIGNED, allowNull: true },
      external_reference: { type: DataTypes.STRING(150), allowNull: true },
      name: { type: DataTypes.STRING(200), allowNull: true },
      document: { type: DataTypes.STRING(30), allowNull: true },
      document_normalized: { type: DataTypes.STRING(30), allowNull: true },
      email: { type: DataTypes.STRING(150), allowNull: true },
      status: { type: DataTypes.STRING(30), allowNull: false, defaultValue: "IMPORTED" },
      // Plano B (refill streaming): ponteiro p/ ordenação global + flag "já enfileirado"
      priority: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
      queued_at: { type: DataTypes.DATE, allowNull: true },
      current_disposition_id: { type: DataTypes.BIGINT.UNSIGNED, allowNull: true },
      current_recycle_id: { type: DataTypes.BIGINT.UNSIGNED, allowNull: true },
      successful_phone_id: { type: DataTypes.BIGINT.UNSIGNED, allowNull: true },
      successful_attempt_id: { type: DataTypes.BIGINT.UNSIGNED, allowNull: true },
      successful_at: { type: DataTypes.DATE, allowNull: true },
      attempts_count: { type: DataTypes.INTEGER.UNSIGNED, allowNull: false, defaultValue: 0 },
      last_attempt_at: { type: DataTypes.DATE, allowNull: true },
      next_attempt_at: { type: DataTypes.DATE, allowNull: true },
      completed_at: { type: DataTypes.DATE, allowNull: true },
      created_at: { type: DataTypes.DATE, allowNull: true },
      updated_at: { type: DataTypes.DATE, allowNull: true },
    },
    {
      tableName: "dialer_campaign_leads",
      timestamps: false,
    }
  );
