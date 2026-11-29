const Order = require("../models/Order");
const { DB_TYPE } = require("./db");
const { pollingIntervalSeconds } = require("./pollingConfig");

async function rescheduleActiveOrdersForServer(server) {
  require("./orderStatusManager").clearServerConfigCache(server);
  const now = new Date();
  const serverId = String(server?.id || server?._id || "").trim();
  const serverName = String(server?.name || "").trim();
  const changes = { next_check_at: now };
  if (server?.check_interval !== undefined) changes.check_interval = pollingIntervalSeconds(server.check_interval);
  if (DB_TYPE === "mysql") {
    const { Op } = require("sequelize");
    const alternatives = [];
    if (serverId) alternatives.push({ server_id: serverId });
    if (serverName) alternatives.push({ server_name: serverName });
    if (!alternatives.length) return 0;
    const where = { status: "active", [Op.or]: alternatives };
    return Order.update(changes, { where });
  }

  const alternatives = [];
  if (serverId) alternatives.push({ server_id: serverId });
  if (serverName) alternatives.push({ server_name: serverName });
  if (!alternatives.length) return { modifiedCount: 0 };
  return Order.updateMany({ status: "active", $or: alternatives }, { $set: changes });
}

module.exports = { rescheduleActiveOrdersForServer };
