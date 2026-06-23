const { test } = require("node:test");
const assert = require("node:assert/strict");
const { Sequelize } = require("sequelize");
const defineDisposition = require("../src/models/CampaignDisposition");

test("CampaignDisposition mapeia 'slug' e não tem mais 'action'", () => {
  // define() não conecta — só precisa do dialect. Não há sqlite3 nas deps; usamos mysql lazy.
  const sequelize = new Sequelize("mysql://u:p@127.0.0.1:3306/db", { logging: false });
  const Model = defineDisposition(sequelize);
  const attrs = Model.rawAttributes;

  assert.ok(attrs.slug, "deve ter o atributo slug");
  assert.equal(attrs.slug.field, "slug");
  assert.equal(attrs.action, undefined, "não deve mais ter o atributo action");
});
