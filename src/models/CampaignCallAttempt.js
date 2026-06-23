const { DataTypes } = require("sequelize");

/**
 * dialer_campaign_call_attempts — uma linha por tentativa originada pelo engine.
 *
 * Guarda os identificadores Asterisk (action_id / uniqueid / linkedid) para correlacionar
 * o Originate com os eventos AMI subsequentes. Ciclo:
 *   CREATED → ORIGINATED → RINGING → ANSWERED → BRIDGED → FINISHED
 *   (ou ORIGINATED → NO_ANSWER | BUSY | CONGESTION | FAILED)
 */
module.exports = (sequelize) =>
  sequelize.define(
    "CampaignCallAttempt",
    {
      id: { type: DataTypes.BIGINT.UNSIGNED, primaryKey: true, autoIncrement: true },
      campaign_id: { type: DataTypes.BIGINT.UNSIGNED, allowNull: false },
      lead_id: { type: DataTypes.BIGINT.UNSIGNED, allowNull: false },
      phone_id: { type: DataTypes.BIGINT.UNSIGNED, allowNull: false },
      dial_queue_id: { type: DataTypes.BIGINT.UNSIGNED, allowNull: false },
      callback_id: { type: DataTypes.BIGINT.UNSIGNED, allowNull: true },
      agent_id: { type: DataTypes.INTEGER, allowNull: true },
      extension: { type: DataTypes.STRING(20), allowNull: true },
      phone: { type: DataTypes.STRING(30), allowNull: false },
      phone_normalized: { type: DataTypes.STRING(30), allowNull: false },
      asterisk_action_id: { type: DataTypes.STRING(100), allowNull: true },
      asterisk_uniqueid: { type: DataTypes.STRING(80), allowNull: true },
      asterisk_linkedid: { type: DataTypes.STRING(80), allowNull: true },
      status: { type: DataTypes.STRING(30), allowNull: false, defaultValue: "CREATED" },
      started_at: { type: DataTypes.DATE, allowNull: true },
      ringing_at: { type: DataTypes.DATE, allowNull: true },
      answered_at: { type: DataTypes.DATE, allowNull: true },
      queue_joined_at: { type: DataTypes.DATE, allowNull: true }, // QueueCallerJoin (migration 0002)
      bridged_at: { type: DataTypes.DATE, allowNull: true },
      ended_at: { type: DataTypes.DATE, allowNull: true },
      ring_seconds: { type: DataTypes.INTEGER.UNSIGNED, allowNull: false, defaultValue: 0 },
      queue_wait_seconds: { type: DataTypes.INTEGER.UNSIGNED, allowNull: true }, // tempo na fila (migration 0002)
      talk_seconds: { type: DataTypes.INTEGER.UNSIGNED, allowNull: false, defaultValue: 0 },
      total_seconds: { type: DataTypes.INTEGER.UNSIGNED, allowNull: false, defaultValue: 0 },
      hangup_cause: { type: DataTypes.STRING(100), allowNull: true },
      failure_reason: { type: DataTypes.STRING(255), allowNull: true },
      disposition_id: { type: DataTypes.BIGINT.UNSIGNED, allowNull: true },
      recycle_id: { type: DataTypes.BIGINT.UNSIGNED, allowNull: true },
      raw_payload: { type: DataTypes.JSON, allowNull: true },
      created_at: { type: DataTypes.DATE, allowNull: true },
      updated_at: { type: DataTypes.DATE, allowNull: true },
    },
    {
      tableName: "dialer_campaign_call_attempts",
      timestamps: false,
    }
  );
