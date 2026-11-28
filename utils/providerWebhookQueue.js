const crypto = require("node:crypto");
const Callback = require("../models/ProviderWebhookCallback");
const Order = require("../models/Order");
const Server = require("../models/Server");
const { recordOrderSms } = require("./orderSms");
const { findWebhookOrder } = require("./providerWebhookMatch");

function serverId(server) { return String(server?._id || server?.id || ""); }
function databaseReady() {
  // Mongoose buffers queries while disconnected for up to 10 seconds. Queue
  // replay is best effort (the periodic sweep will retry), so avoid blocking
  // an allocation or shutdown on that buffer.
  if (Callback?.db && typeof Callback.db.readyState === "number") return Callback.db.readyState === 1;
  return true;
}
function key(server, externalOrderId, otp) {
  return crypto.createHash("sha256").update(`${serverId(server)}\0${externalOrderId}\0${otp}`).digest("hex");
}

async function saveUnmatchedCallback(server, externalOrderId, otp, body = {}) {
  const dedupe_key = key(server, externalOrderId, otp);
  const data = {
    dedupe_key, server_id: serverId(server), server_name: String(server?.name || ""),
    external_order_id: externalOrderId, otp, status: String(body.status || body.state || "").slice(0, 80),
    payload: JSON.stringify({ status: body.status, state: body.state }), state: "pending",
  };
  let callback;
  try {
    const existing = await Callback.findOne({ dedupe_key });
    if (existing) {
      callback = await Callback.findOneAndUpdate({ dedupe_key }, { $inc: { attempts: 1 } }, { new: true }) || existing;
    } else callback = await Callback.create(data);
  } catch (error) {
    if (!(error?.code === 11000 || error?.name === "SequelizeUniqueConstraintError")) throw error;
    callback = await Callback.findOne({ dedupe_key });
  }
  console.info("[Provider webhook]", "OTP_QUEUED_UNMATCHED", { server: serverId(server), external_order_id: externalOrderId });
  return { dedupe_key, callback_id: callback?._id || callback?.id || null, state: callback?.state || "pending" };
}

// Recheck the exact callback after persisting it. This closes the race where
// the order commits just after the webhook's first lookup and the allocation
// path's replay lookup runs just before the queue insert.
async function retryCallback(callbackId, knownServer) {
  if (!callbackId || !databaseReady()) return false;
  const callback = await Callback.findOne({ _id: callbackId, state: "pending" });
  if (!callback) return false;
  let server = knownServer || null;
  if (!server && callback.server_id) {
    try { server = await Server.findById(callback.server_id); } catch (_) {}
  }
  if (!server && callback.server_name) server = await Server.findOne({ name: callback.server_name });
  if (!server) return false;
  const result = await findWebhookOrder(server, callback.external_order_id, { status: "active" });
  if (result.ambiguous || !result.order) return false;
  return deliverCallback(result.order, callback);
}

async function retryForOrder(order) {
  if (!order) return 0;
  if (!databaseReady()) return 0;
  const ids = [...new Set([order.external_order_id, order.provider_order_id, order.order_id].map(String).filter(Boolean))];
  if (!ids.length || typeof Callback.find !== "function") return 0;
  const serverFilter = order.server_id
    ? { $or: [
      { server_id: String(order.server_id) },
      { server_name: String(order.server_name || ""), server_id: { $in: [null, ""] } },
    ] }
    : { server_name: String(order.server_name || ""), server_id: { $in: [null, ""] } };
  const filter = { ...serverFilter, state: "pending", external_order_id: { $in: ids } };
  const rows = await Callback.find(filter).limit(100);
  let matched = 0;
  for (const callback of rows) {
    if (await deliverCallback(order, callback)) matched++;
  }
  return matched;
}

async function deliverCallback(order, callback) {
  const currentOrder = await Order.findById(order._id || order.id);
  if (!currentOrder) return false;
  const waiting = ["waiting", "pending", "processing"].includes(String(callback.status || "").toLowerCase());
  const saved = await recordOrderSms(currentOrder, callback.otp, { complete: !currentOrder.multi_otp_enabled && !waiting });
  const current = saved || await Order.findById(currentOrder._id || currentOrder.id);
  if (saved || current?.otp === callback.otp || current?.all_otps?.includes(callback.otp)) {
    await Callback.findOneAndUpdate({ _id: callback._id, state: "pending" }, {
      $set: { state: "matched", matched_order_id: String(order.order_id), matched_at: new Date() },
    });
    console.info("[Provider webhook]", "OTP_REPLAYED_FROM_QUEUE", { server: callback.server_id, order: String(order.order_id) });
    return true;
  }
  return false;
}

async function retryPendingCallbacks(limit = 100) {
  if (typeof Callback.find !== "function") return 0;
  if (!databaseReady()) return 0;
  const pending = await Callback.find({ state: "pending" }).sort({ createdAt: 1 }).limit(Math.max(1, Math.min(500, limit)));
  let matched = 0;
  for (const callback of pending) {
    let server = null;
    if (callback.server_id) {
      try { server = await Server.findById(callback.server_id); } catch (_) {}
    }
    if (!server && callback.server_name) server = await Server.findOne({ name: callback.server_name });
    if (!server) continue;
    let result = await findWebhookOrder(server, callback.external_order_id, { status: "active" });
    if (!result.order && !result.ambiguous) result = await findWebhookOrder(server, callback.external_order_id);
    if (result.ambiguous) {
      console.warn("[Provider webhook] AMBIGUOUS_QUEUED_ORDER", { server: callback.server_id, external_order_id: callback.external_order_id });
      continue;
    }
    if (result.order && await deliverCallback(result.order, callback)) matched++;
  }
  return matched;
}

module.exports = { saveUnmatchedCallback, retryCallback, retryForOrder, retryPendingCallbacks };
