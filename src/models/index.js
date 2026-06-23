/**
 * Registry de models Sequelize do ez-call-dialer — Fase 1 do discador preditivo.
 *
 * register(sequelize) define os models das tabelas dialer_campaign_* e retorna
 * { Campaign, CampaignSettings, ... }. Chamado no boot, DEPOIS das migrations
 * (que garantem que as tabelas existem).
 *
 * Convenções:
 *   - tableName explícito (dialer_campaign_*); timestamps:false (banco gerencia
 *     created_at/updated_at via DEFAULT CURRENT_TIMESTAMP(3)).
 *   - PKs BIGINT UNSIGNED; project_id/agent_id INT (FK lógica p/ projects/agents existentes).
 *   - Fase 1 cobre as 7 tabelas operacionais. As demais (imports, fields, attendances,
 *     callbacks, disposition_history) existem no banco mas só ganham model quando preciso.
 */

const Campaign = require("./Campaign");
const CampaignSettings = require("./CampaignSettings");
const CampaignAgent = require("./CampaignAgent");
const CampaignLead = require("./CampaignLead");
const CampaignLeadPhone = require("./CampaignLeadPhone");
const CampaignDialQueue = require("./CampaignDialQueue");
const CampaignCallAttempt = require("./CampaignCallAttempt");
const CampaignDisposition = require("./CampaignDisposition");
const CampaignDispositionHistory = require("./CampaignDispositionHistory");
const CampaignCallback = require("./CampaignCallback");
const Setting = require("./Setting");

function register(sequelize) {
  const models = {
    Campaign: Campaign(sequelize),
    CampaignSettings: CampaignSettings(sequelize),
    CampaignAgent: CampaignAgent(sequelize),
    CampaignLead: CampaignLead(sequelize),
    CampaignLeadPhone: CampaignLeadPhone(sequelize),
    CampaignDialQueue: CampaignDialQueue(sequelize),
    CampaignCallAttempt: CampaignCallAttempt(sequelize),
    CampaignDisposition: CampaignDisposition(sequelize),
    CampaignDispositionHistory: CampaignDispositionHistory(sequelize),
    CampaignCallback: CampaignCallback(sequelize),
    Setting: Setting(sequelize),
  };

  associate(models);
  return models;
}

/**
 * Associations da Fase 1 — permitem `include` nos repositórios sem JOIN manual.
 * Todas usam as colunas reais (snake_case) como foreignKey/targetKey.
 */
function associate(m) {
  // Campaign 1:1 Settings
  m.Campaign.hasOne(m.CampaignSettings, { foreignKey: "campaign_id", as: "settings" });
  m.CampaignSettings.belongsTo(m.Campaign, { foreignKey: "campaign_id", as: "campaign" });

  // Campaign 1:N Agents
  m.Campaign.hasMany(m.CampaignAgent, { foreignKey: "campaign_id", as: "agents" });
  m.CampaignAgent.belongsTo(m.Campaign, { foreignKey: "campaign_id", as: "campaign" });

  // Campaign 1:N Leads
  m.Campaign.hasMany(m.CampaignLead, { foreignKey: "campaign_id", as: "leads" });
  m.CampaignLead.belongsTo(m.Campaign, { foreignKey: "campaign_id", as: "campaign" });

  // Lead 1:N Phones
  m.CampaignLead.hasMany(m.CampaignLeadPhone, { foreignKey: "lead_id", as: "phones" });
  m.CampaignLeadPhone.belongsTo(m.CampaignLead, { foreignKey: "lead_id", as: "lead" });

  // DialQueue → Lead / Phone (o claim faz include para trazer o número a discar)
  m.CampaignDialQueue.belongsTo(m.CampaignLead, { foreignKey: "lead_id", as: "lead" });
  m.CampaignDialQueue.belongsTo(m.CampaignLeadPhone, { foreignKey: "phone_id", as: "phone" });
  m.CampaignDialQueue.belongsTo(m.Campaign, { foreignKey: "campaign_id", as: "campaign" });

  // CallAttempt → DialQueue / Lead / Phone
  // NB: a association para o telefone é "phoneRecord" (não "phone") porque CampaignCallAttempt
  // já tem uma COLUNA `phone` (o número discado, string). Sequelize proíbe atributo e
  // association com o mesmo nome.
  m.CampaignCallAttempt.belongsTo(m.CampaignDialQueue, { foreignKey: "dial_queue_id", as: "dialQueueItem" });
  m.CampaignCallAttempt.belongsTo(m.CampaignLead, { foreignKey: "lead_id", as: "lead" });
  m.CampaignCallAttempt.belongsTo(m.CampaignLeadPhone, { foreignKey: "phone_id", as: "phoneRecord" });
}

module.exports = { register };
