const { DataTypes } = require("sequelize");

/**
 * dialer_campaign_settings — configuração 1:1 do discador da campanha.
 * Gate de processamento = só campaign.status='ACTIVE' (a coluna is_enabled foi REMOVIDA em
 * 2026-06-08, migration 0011; PAUSED é a forma de parar a discagem).
 */
module.exports = (sequelize) =>
  sequelize.define(
    "CampaignSettings",
    {
      id: { type: DataTypes.BIGINT.UNSIGNED, primaryKey: true, autoIncrement: true },
      campaign_id: { type: DataTypes.BIGINT.UNSIGNED, allowNull: false },
      dialer_type: { type: DataTypes.STRING(30), allowNull: false, defaultValue: "PREDICTIVE" },
      aggressiveness_level: { type: DataTypes.DECIMAL(5, 2), allowNull: false, defaultValue: 1.0 },
      max_attempts_per_phone: { type: DataTypes.SMALLINT.UNSIGNED, allowNull: false, defaultValue: 3 },
      retry_interval_minutes: { type: DataTypes.INTEGER.UNSIGNED, allowNull: false, defaultValue: 60 },
      call_timeout_seconds: { type: DataTypes.INTEGER.UNSIGNED, allowNull: false, defaultValue: 30 },
      wrapup_time_seconds: { type: DataTypes.INTEGER.UNSIGNED, allowNull: false, defaultValue: 0 },
      max_parallel_calls: { type: DataTypes.INTEGER.UNSIGNED, allowNull: true },
      type_config: { type: DataTypes.JSON, allowNull: true }, // migration 0005 (config type-specific aditiva)
      schedule: { type: DataTypes.JSON, allowNull: true }, // dayparting: { enabled, days, start, end }
      min_available_agents: { type: DataTypes.INTEGER.UNSIGNED, allowNull: false, defaultValue: 1 },
      pause_all_queues: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: true }, // migration 0003
      callbacks_priority: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 1000 },
      regular_priority: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 100 },
      created_at: { type: DataTypes.DATE, allowNull: true },
      updated_at: { type: DataTypes.DATE, allowNull: true },
    },
    {
      tableName: "dialer_campaign_settings",
      timestamps: false,
    }
  );
