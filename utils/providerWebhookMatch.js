const Order = require("../models/Order");
const Service = require("../models/Service");

function idFilter(id) {
  return { $or: [
    { external_order_id: id },
    { provider_order_id: id },
    { order_id: id },
  ] };
}

function stringId(value) {
  if (value && typeof value === "object") value = value._id || value.id;
  return value == null ? "" : String(value).trim();
}

async function belongsToServer(order, server) {
  const expectedServerId = stringId(server?._id || server?.id);
  const savedServerId = stringId(order?.server_id);
  if (savedServerId) return Boolean(expectedServerId && savedServerId === expectedServerId);
  if (order?.server_name && order.server_name === server?.name) return true;
  if (!order?.service_id || !expectedServerId) return false;

  // Legacy orders may have no server_id and a stale server_name. Their service
  // relation is the remaining stable ownership link.
  try {
    const service = await Service.findById(order.service_id);
    return stringId(service?.server_id) === expectedServerId;
  } catch (_) {
    return false;
  }
}

async function candidates(filter, limit = 2) {
  return Order.find(filter).sort({ createdAt: -1, _id: -1 }).limit(limit);
}

async function findWebhookOrder(server, externalId, { localId, status } = {}) {
  const serverId = stringId(server?._id || server?.id);
  const missingServerId = { server_id: { $in: [null, ""] } };
  const identity = externalId ? idFilter(externalId) : null;
  const statusFilter = status ? { status } : {};
  let exact = [];

  if (localId && serverId) {
    const local = await Order.findOne({ $and: [
      { order_id: localId }, { server_id: serverId }, ...(Object.keys(statusFilter).length ? [statusFilter] : []),
    ] });
    if (local) return { order: local, ambiguous: false };
  }

  if (identity && serverId) {
    exact = await candidates({ $and: [{ server_id: serverId }, statusFilter, identity] });
    if (exact.length > 1) return { order: null, ambiguous: true };
    if (exact.length === 1) return { order: exact[0], ambiguous: false };
  }

  // Legacy rows are eligible only when their server_id is genuinely absent.
  // A populated but different ID is authoritative and is never name-overridden.
  if (identity && serverId) {
    const legacy = await candidates({ $and: [missingServerId, statusFilter, identity] }, 20);
    for (const order of legacy) {
      if (await belongsToServer(order, server)) exact.push(order);
    }
  }

  if (exact.length > 1) return { order: null, ambiguous: true };
  if (exact.length === 1) return { order: exact[0], ambiguous: false };

  if (localId && server?.name) {
    const named = await Order.findOne({ $and: [
      { order_id: localId }, { server_name: String(server.name) }, missingServerId,
      ...(Object.keys(statusFilter).length ? [statusFilter] : []),
    ] });
    if (named) return { order: named, ambiguous: false };
    const byLocalId = await Order.findOne({ order_id: localId });
    if (byLocalId) {
      if (status && byLocalId.status !== status) return { order: null, foreign: false };
      if (await belongsToServer(byLocalId, server)) return { order: byLocalId, ambiguous: false };
      return { order: null, foreign: true };
    }
  }

  return { order: null, ambiguous: false };
}

module.exports = { findWebhookOrder, belongsToServer, idFilter };
