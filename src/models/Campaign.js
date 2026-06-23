const { DataTypes } = require("sequelize");

/**
 * dialer_campaigns — campanha de discagem.
 *
 * timestamps:false → o BANCO gerencia created_at/updated_at (DEFAULT CURRENT_TIMESTAMP(3)
 * + ON UPDATE). Sobrescreve o `define` global do DbClient (timestamps:true), que tentaria
 * gerenciar createdAt/updatedAt em camelCase e quebraria.
 *
 * project_id é INT (signed) — FK lógica para projects.id (sem constraint física).
 */
module.exports = (sequelize) =>
  sequelize.define(
    "Campaign",
    {
      id: { type: DataTypes.BIGINT.UNSIGNED, primaryKey: true, autoIncrement: true },
      project_id: { type: DataTypes.INTEGER, allowNull: false },
      name: { type: DataTypes.STRING(200), allowNull: false },
      description: { type: DataTypes.TEXT, allowNull: true },
      queue_name: { type: DataTypes.STRING(80), allowNull: true },
      integration_url: { type: DataTypes.STRING(500), allowNull: true },
      integration_enabled: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
      status: { type: DataTypes.STRING(30), allowNull: false, defaultValue: "DRAFT" },
      starts_at: { type: DataTypes.DATE, allowNull: true },
      ends_at: { type: DataTypes.DATE, allowNull: true },
      created_at: { type: DataTypes.DATE, allowNull: true },
      updated_at: { type: DataTypes.DATE, allowNull: true },
    },
    {
      tableName: "dialer_campaigns",
      timestamps: false,
    }
  );
