const { DataTypes } = require("sequelize");

/**
 * dialer_campaign_dispositions — qualificações (tabulações) de uma campanha.
 *
 * As flags governam a "regra de sucesso" e demais ações aplicadas pelo TabulationService:
 *   is_success      → lead COMPLETED + successful_phone/attempt + SKIPPED dos demais
 *   is_final        → encerra o lead sem ser sucesso (ex.: "Sem interesse")
 *   requires_callback → agenda rechamada (cria dialer_campaign_callbacks)
 *   blocks_lead     → lead BLOCKED (não disca mais nenhum telefone)
 *   blocks_phone    → telefone BLOCKED (mas lead pode tentar outros)
 */
module.exports = (sequelize) =>
  sequelize.define(
    "CampaignDisposition",
    {
      id: { type: DataTypes.BIGINT.UNSIGNED, primaryKey: true, autoIncrement: true },
      campaign_id: { type: DataTypes.BIGINT.UNSIGNED, allowNull: false },
      name: { type: DataTypes.STRING(150), allowNull: false },
      slug: { type: DataTypes.STRING(150), allowNull: false, defaultValue: "none" },
      is_success: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
      is_final: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
      requires_callback: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
      blocks_lead: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
      blocks_phone: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
      status: { type: DataTypes.STRING(20), allowNull: false, defaultValue: "ACTIVE" },
      display_order: { type: DataTypes.INTEGER.UNSIGNED, allowNull: false, defaultValue: 0 },
      created_at: { type: DataTypes.DATE, allowNull: true },
      updated_at: { type: DataTypes.DATE, allowNull: true },
    },
    {
      tableName: "dialer_campaign_dispositions",
      timestamps: false,
    }
  );
