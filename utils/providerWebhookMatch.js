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

function resolveIdentityCandidates(rows, status) {
  if (!rows.length) return { order: null, ambiguous: false };
  const active = rows.filter(row => row.status === "active");
  if (status === "active") {
    if (active.length !== 1) return { order: null, ambiguous: active.length > 1 };
    const current = active[0];
    const retired = rows.filter(row => row !== current);
    // A provider may reuse an activation ID only for an explicit rebuy chain.
    // The retired order must point to this exact new local order; otherwise a
    // late callback cannot be safely attributed and remains queued.
    if (retired.some(row => String(row.rebuy_order_id || "") !== String(current.order_id || ""))) {
      return { order: null, ambiguous: true };
    }
    return { order: current, ambiguous: false };
  }
  if (rows.length !== 1) return { order: null, ambiguous: true };
  return { order: rows[0], ambiguous: false };
}

async function findWebhookOrder(server, externalId, { localId, status } = {}) {
  const serverId = stringId(server?._id || server?.id);
  const missingServerId = { server_id: { $in: [null, ""] } };
  const identity = externalId ? idFilter(externalId) : null;
  const statusFilter = status ? { status } : {};
  if (localId && serverId) {
    const local = await Order.findOne({ $and: [
      { order_id: localId }, { server_id: serverId }, ...(Object.keys(statusFilter).length ? [statusFilter] : []),
    ] });
    if (local) return { order: local, ambiguous: false };
  }

  if (identity && serverId) {
    const exact = await candidates({ $and: [{ server_id: serverId }, identity] }, 20);
    // Legacy rows are eligible only when server_id is genuinely absent. A
    // populated but different ID is authoritative and is never name-overridden.
    const legacy = await candidates({ $and: [missingServerId, identity] }, 20);
    const eligibleLegacy = [];
    for (const order of legacy) {
      if (await belongsToServer(order, server)) eligibleLegacy.push(order);
    }
    const resolved = resolveIdentityCandidates([...exact, ...eligibleLegacy], status);
    if (resolved.ambiguous) return resolved;
    if (resolved.order && (!status || resolved.order.status === status)) return resolved;
  }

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
