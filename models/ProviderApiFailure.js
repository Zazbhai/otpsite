const mongoose = require("mongoose");
const { DataTypes } = require("sequelize");
const { sequelize, DB_TYPE, applyMongooseShims } = require("../utils/db");

let ProviderApiFailure;
if (DB_TYPE === "mysql") {
  ProviderApiFailure = sequelize.define("ProviderApiFailure", {
    action: { type: DataTypes.STRING(40), allowNull: false, defaultValue: "getNumber" },
    server_id: { type: DataTypes.STRING, allowNull: false, defaultValue: "" },
    server_name: { type: DataTypes.STRING, allowNull: false, defaultValue: "" },
    user_id: { type: DataTypes.STRING, allowNull: false, defaultValue: "" },
    order_id: { type: DataTypes.STRING, allowNull: false, defaultValue: "" },
    service: { type: DataTypes.STRING, allowNull: false, defaultValue: "" },
    country: { type: DataTypes.STRING, allowNull: false, defaultValue: "" },
    failure_type: { type: DataTypes.STRING(40), allowNull: false, defaultValue: "provider_error" },
    message: { type: DataTypes.STRING(500), allowNull: false, defaultValue: "" },
    http_status: { type: DataTypes.INTEGER, allowNull: true },
    attempts: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 1 },
    request_id: { type: DataTypes.STRING(80), allowNull: false, defaultValue: "" },
  }, { indexes: [
    { fields: ["action", "createdAt"] },
    { fields: ["server_id", "createdAt"] },
    { fields: ["createdAt"] },
    { fields: ["user_id"] },
    { fields: ["user_id", "createdAt"] },
  ] });
  applyMongooseShims(ProviderApiFailure);
} else {
  const schema = new mongoose.Schema({
    action: { type: String, default: "getNumber", index: true },
    server_id: { type: String, default: "", index: true },
    server_name: { type: String, default: "" },
    user_id: { type: String, default: "", index: true },
    order_id: { type: String, default: "", index: true },
    service: { type: String, default: "" },
    country: { type: String, default: "" },
    failure_type: { type: String, default: "provider_error" },
    message: { type: String, default: "", maxlength: 500 },
    http_status: { type: Number, default: null },
    attempts: { type: Number, default: 1 },
    request_id: { type: String, default: "" },
  }, { timestamps: true });
  schema.index({ createdAt: 1 }, { expireAfterSeconds: 60 * 60 * 24 * 90 });
  schema.index({ action: 1, createdAt: -1 });
  schema.index({ server_id: 1, createdAt: -1 });
  schema.index({ user_id: 1, createdAt: -1 }, { name: "idx_provider_api_failures_user_created" });
  ProviderApiFailure = mongoose.model("ProviderApiFailure", schema);
}

module.exports = ProviderApiFailure;
