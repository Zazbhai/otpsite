/*
 * Safe, rerunnable migration for polling health and API allocation diagnostics.
 * Usage: node scripts/migrate-polling-diagnostics.js
 */
require("dotenv").config();
const mongoose = require("mongoose");
const { DataTypes } = require("sequelize");
const { DB_TYPE, sequelize } = require("../utils/db");

async function mysqlIndexExists(table, name) {
  const { QueryTypes } = require("sequelize");
  const rows = await sequelize.query(
    "SELECT INDEX_NAME FROM INFORMATION_SCHEMA.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = :table AND INDEX_NAME = :name",
    { replacements: { table, name }, type: QueryTypes.SELECT }
  );
  return rows.length > 0;
}

async function ensureMysqlColumn(table, column, definition) {
  const description = await sequelize.getQueryInterface().describeTable(table);
  if (!description[column]) {
    await sequelize.getQueryInterface().addColumn(table, column, definition);
    console.log(`Added ${table}.${column}`);
  }
}

async function ensureMysqlIndex(table, name, columns) {
  if (await mysqlIndexExists(table, name)) return;
  await sequelize.query(`CREATE INDEX \`${name}\` ON \`${table}\` (${columns.map(column => `\`${column}\``).join(", ")})`);
  console.log(`Added ${table}.${name}`);
}

async function ensureMongoIndex(collection, name, fields) {
  let existing;
  try {
    existing = await collection.indexes();
  } catch (error) {
    if (error.code !== 26 && error.codeName !== "NamespaceNotFound") throw error;
    existing = [];
  }
  const expected = Object.entries(fields);
  const sameKey = existing.find(index => {
    const actual = Object.entries(index.key || {});
    return actual.length === expected.length && actual.every(([field, direction], i) =>
      expected[i][0] === field && expected[i][1] === direction);
  });
  if (sameKey) return;
  const sameName = existing.find(index => index.name === name);
  if (sameName) throw new Error(`MongoDB index ${name} exists with a different key pattern`);
  await collection.createIndex(fields, { name });
  console.log(`Added MongoDB ${name}`);
}

async function migrateMysql() {
  await sequelize.authenticate();
  const qi = sequelize.getQueryInterface();
  await ensureMysqlColumn("Orders", "provider_order_id", { type: DataTypes.STRING, allowNull: false, defaultValue: "" });
  await ensureMysqlColumn("Orders", "server_id", { type: DataTypes.STRING, allowNull: false, defaultValue: "" });
  await ensureMysqlColumn("Orders", "next_check_at", { type: DataTypes.DATE, allowNull: true });
  await ensureMysqlColumn("Orders", "poll_lease_until", { type: DataTypes.DATE, allowNull: true });
  await ensureMysqlColumn("Orders", "last_provider_poll_at", { type: DataTypes.DATE, allowNull: true });
  await ensureMysqlIndex("Orders", "idx_orders_due_queue", ["status", "next_check_at", "id"]);
  await ensureMysqlIndex("Orders", "idx_orders_server_provider", ["server_id", "provider_order_id"]);
  await ensureMysqlIndex("Orders", "idx_orders_server_external", ["server_id", "external_order_id"]);
  await ensureMysqlIndex("Orders", "idx_orders_user_provider", ["user_id", "provider_order_id", "createdAt"]);
  await ensureMysqlIndex("Orders", "idx_orders_poll_queue", ["status", "next_check_at", "poll_lease_until", "id"]);

  await sequelize.query(`CREATE TABLE IF NOT EXISTS \`ProviderPollFailures\` (
    \`id\` INT UNSIGNED NOT NULL AUTO_INCREMENT,
    \`server_id\` VARCHAR(255) NOT NULL DEFAULT '',
    \`server_name\` VARCHAR(255) NOT NULL DEFAULT '',
    \`order_id\` VARCHAR(255) NOT NULL DEFAULT '',
    \`provider_order_id\` VARCHAR(255) NOT NULL DEFAULT '',
    \`failure_type\` VARCHAR(40) NOT NULL,
    \`message\` VARCHAR(500) NOT NULL DEFAULT '',
    \`http_status\` INT NULL,
    \`attempts\` INT NOT NULL DEFAULT 1,
    \`createdAt\` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    \`updatedAt\` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    PRIMARY KEY (\`id\`)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
  await ensureMysqlIndex("ProviderPollFailures", "provider_poll_failures_server_created", ["server_id", "createdAt"]);
  await ensureMysqlIndex("ProviderPollFailures", "provider_poll_failures_created", ["createdAt"]);
  await ensureMysqlIndex("ProviderPollFailures", "provider_poll_failures_order", ["order_id"]);

  await sequelize.query(`CREATE TABLE IF NOT EXISTS \`ProviderApiFailures\` (
    \`id\` INT UNSIGNED NOT NULL AUTO_INCREMENT,
    \`action\` VARCHAR(40) NOT NULL DEFAULT 'getNumber',
    \`server_id\` VARCHAR(255) NOT NULL DEFAULT '',
    \`server_name\` VARCHAR(255) NOT NULL DEFAULT '',
    \`user_id\` VARCHAR(255) NOT NULL DEFAULT '',
    \`order_id\` VARCHAR(255) NOT NULL DEFAULT '',
    \`service\` VARCHAR(100) NOT NULL DEFAULT '',
    \`country\` VARCHAR(40) NOT NULL DEFAULT '',
    \`failure_type\` VARCHAR(40) NOT NULL DEFAULT 'provider_error',
    \`message\` VARCHAR(500) NOT NULL DEFAULT '',
    \`http_status\` INT NULL,
    \`attempts\` INT NOT NULL DEFAULT 1,
    \`request_id\` VARCHAR(80) NOT NULL DEFAULT '',
    \`createdAt\` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    \`updatedAt\` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    PRIMARY KEY (\`id\`)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
  await ensureMysqlIndex("ProviderApiFailures", "provider_api_failures_action_created", ["action", "createdAt"]);
  await ensureMysqlIndex("ProviderApiFailures", "provider_api_failures_server_created", ["server_id", "createdAt"]);
  await ensureMysqlIndex("ProviderApiFailures", "provider_api_failures_created", ["createdAt"]);
  await ensureMysqlIndex("ProviderApiFailures", "provider_api_failures_user", ["user_id"]);
  await ensureMysqlIndex("ProviderApiFailures", "provider_api_failures_user_created", ["user_id", "createdAt"]);
}

async function migrateMongo() {
  const uri = process.env.MONGO_URI || "mongodb://localhost:27017/RapidOTP";
  // Avoid Mongoose's background auto-index task racing with the explicit,
  // existing-index-aware index checks below.
  mongoose.set("autoIndex", false);
  await mongoose.connect(uri, { serverSelectionTimeoutMS: 5000 });
  const Order = require("../models/Order");
  const ProviderPollFailure = require("../models/ProviderPollFailure");
  const ProviderApiFailure = require("../models/ProviderApiFailure");
  // The app-level helper checks key patterns before creating indexes. This
  // matters for existing databases where MongoDB generated a different name
  // for an otherwise identical index (createIndexes() would fail there).
  await require("../utils/apiQueryIndexes").ensureApiQueryIndexes({
    DB_TYPE,
    models: {
      User: require("../models/User"),
      Order,
      Service: require("../models/Service"),
    },
  });
  await ensureMongoIndex(Order.collection, "idx_orders_poll_queue", {
    status: 1, next_check_at: 1, poll_lease_until: 1, _id: 1,
  });
  // These diagnostic collections are new to this feature, so create their
  // TTL/query indexes directly without touching or dropping existing ones.
  await Promise.all([ProviderPollFailure.createIndexes(), ProviderApiFailure.createIndexes()]);
  console.log("MongoDB polling and diagnostics indexes are ready");
}

async function main() {
  if (!new Set(["mysql", "mongodb", "mongo"]).has(DB_TYPE)) {
    throw new Error(`Unsupported DB_TYPE: ${DB_TYPE}`);
  }
  if (DB_TYPE === "mysql") {
    await migrateMysql();
    await sequelize.close();
    console.log("MySQL polling and diagnostics migration complete");
  } else {
    await migrateMongo();
    await mongoose.disconnect();
  }
}

main().catch(async error => {
  console.error("Migration failed:", error.message);
  try { if (DB_TYPE === "mysql") await sequelize.close(); else await mongoose.disconnect(); } catch (_) {}
  process.exitCode = 1;
});
