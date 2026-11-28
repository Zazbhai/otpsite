const mongoose = require("mongoose");
const { DataTypes } = require("sequelize");
const { sequelize, DB_TYPE, applyMongooseShims } = require("../utils/db");

let ProviderPollFailure;
if (DB_TYPE === "mysql") {
  ProviderPollFailure = sequelize.define("ProviderPollFailure", {
    server_id: { type: DataTypes.STRING, allowNull: false, defaultValue: "" },
    server_name: { type: DataTypes.STRING, allowNull: false, defaultValue: "" },
    order_id: { type: DataTypes.STRING, allowNull: false, defaultValue: "" },
    provider_order_id: { type: DataTypes.STRING, allowNull: false, defaultValue: "" },
    failure_type: { type: DataTypes.STRING(40), allowNull: false },
    message: { type: DataTypes.STRING(500), allowNull: false, defaultValue: "" },
    http_status: { type: DataTypes.INTEGER, allowNull: true },
    attempts: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 1 },
  }, { indexes: [
    { fields: ["server_id", "createdAt"] },
    { fields: ["createdAt"] },
    { fields: ["order_id"] },
  ] });
  applyMongooseShims(ProviderPollFailure);
} else {
  const schema = new mongoose.Schema({
    server_id: { type: String, default: "", index: true },
    server_name: { type: String, default: "" },
    order_id: { type: String, default: "", index: true },
    provider_order_id: { type: String, default: "" },
    failure_type: { type: String, required: true },
    message: { type: String, default: "", maxlength: 500 },
    http_status: { type: Number, default: null },
    attempts: { type: Number, default: 1 },
  }, { timestamps: true });
  schema.index({ createdAt: 1 }, { expireAfterSeconds: 60 * 60 * 24 * 90 });
  schema.index({ server_id: 1, createdAt: -1 });
  schema.index({ order_id: 1, createdAt: -1 });
  ProviderPollFailure = mongoose.model("ProviderPollFailure", schema);
}

module.exports = ProviderPollFailure;
