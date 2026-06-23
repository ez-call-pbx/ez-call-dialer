const { DataTypes } = require("sequelize");

/**
 * settings — tabela EAV de configuração global do sistema (gerenciada pelo ez-call-api).
 * O dialer só LÊ (config global do discador: prefix='dialer'). Mapeia só as colunas usadas.
 *
 * ⚠️ Esta tabela vive no schema CORE (ezcall), NÃO no schema próprio do discador (`dialer`).
 * Como a conexão do dialer aponta para `dialer`, a LEITURA é feita por RAW QUERY qualificada
 * (`${EZCALL_DB_NAME}.settings`) em SettingsRepository — a opção `schema` do Sequelize NÃO
 * gera SQL cross-database válido no dialect MySQL (quota `\`ezcall.settings\`` como um id só).
 * Este model fica só como definição/acesso ao `.sequelize`; não use `.findAll()` nele.
 */
module.exports = (sequelize) =>
  sequelize.define(
    "Setting",
    {
      id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
      prefix: { type: DataTypes.STRING(10), allowNull: true },
      name: { type: DataTypes.STRING(50), allowNull: true },
      content: { type: DataTypes.TEXT, allowNull: true },
    },
    {
      tableName: "settings",
      timestamps: false,
    }
  );
