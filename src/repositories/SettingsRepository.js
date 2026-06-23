/**
 * SettingsRepository — lê a configuração GLOBAL da tabela `settings` (schema CORE ezcall).
 * Substitui o antigo `type_config.trunk_prefix`/`did` por-campanha.
 *
 * getDialerConfig() → { trunkPrefix, did, uraMinAnswerSec, extensionContext }.
 * - trunkPrefix/did (prefix='dialer'): content vazio/espaços → null (caller trata como "não configurado").
 * - extensionContext (prefix='pbx', name='extension_context'): contexto de saída do Originate
 *   (`Local/<num>@<ctx>`); default 'EZSOFT' se ausente/vazio. Alinha o dialer ao MESMO setting
 *   que o ez-call-api usa na provisão/discagem — em vez do literal 'EZSOFT' cravado.
 */
const { QueryTypes } = require("sequelize");

// `settings` vive no schema CORE (ezcall), não no schema do discador. RAW query qualificada
// cross-schema (mesmo servidor MySQL); env-driven, sem input do usuário → sem injeção.
const CORE_SCHEMA = process.env.EZCALL_DB_NAME || "ezcall";

class SettingsRepository {
  constructor({ models, log }) {
    this.Setting = models.Setting;
    this.sequelize = models.Setting.sequelize;
    this.log = log;
  }

  async getDialerConfig() {
    const rows = await this.sequelize.query(
      `SELECT name, content FROM ${CORE_SCHEMA}.settings
        WHERE (prefix = 'dialer' AND name IN ('trunk_prefix', 'did', 'ura_min_answer_seconds'))
           OR (prefix = 'pbx' AND name = 'extension_context')`,
      { type: QueryTypes.SELECT }
    );

    const byName = {};
    for (const r of rows) byName[r.name] = r.content;

    const clean = (v) => {
      if (v == null) return null;
      const s = String(v).trim();
      return s === "" ? null : s;
    };
    // segundos: inteiro >= 0; ausente/inválido/negativo → default 2. 0 é válido (desliga a regra).
    const parseSec = (v) => {
      const n = parseInt(String(v == null ? "" : v).trim(), 10);
      return Number.isFinite(n) && n >= 0 ? n : 2;
    };

    return {
      trunkPrefix: clean(byName.trunk_prefix),
      did: clean(byName.did),
      uraMinAnswerSec: parseSec(byName.ura_min_answer_seconds),
      // Contexto de saída do Originate (dialContext). Default 'EZSOFT' p/ preservar o
      // comportamento se a row sumir — mesmo papel do default de Setting::value no PHP.
      extensionContext: clean(byName.extension_context) || "EZSOFT",
    };
  }
}

module.exports = SettingsRepository;
