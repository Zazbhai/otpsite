const Order = require("../models/Order");
const Server = require("../models/Server");
const providerApi = require("./providerApi");
const { emitToUser } = require("./realtimeEmitter");
const { recordOrderSms } = require("./orderSms");
const { refundOrder, hasOtp } = require("./wallet");
const { acquireLock, releaseLock } = require("./orderLocks");
const { isProviderWebhookEnabled } = require("../public/js/provider-mode");
const { providerOrderId } = require("./providerOrderId");
const { POLL_CONCURRENCY, pollingIntervalSeconds } = require("./pollingConfig");
// Shared by the watcher and client-triggered checks in this process. Busy
// orders remain due in the database for a later watcher tick; no queue grows.
const SYNC_CONCURRENCY = POLL_CONCURRENCY;
let runningSyncs = 0;
// Server settings are shared by many active orders. Reading the same server
// document once per order was the dominant database cost at high volume.
const serverConfigCache = new Map();
const configuredServerCacheTtl = Number(typeof process !== "undefined" ? process.env?.ORDER_SERVER_CACHE_TTL_MS : NaN);
const SERVER_CACHE_TTL_MS = Number.isInteger(configuredServerCacheTtl) && configuredServerCacheTtl >= 1000
  ? Math.min(configuredServerCacheTtl, 60000) : 15000;

async function getServerForOrder(order) {
  const key = String(order?.server_id || `name:${order?.server_name || ""}`);
  const cached = serverConfigCache.get(key);
  if (cached && cached.expiresAt > Date.now()) return cached.promise;
  const promise = (async () => {
    let server = null;
    if (order?.server_id && typeof Server.findById === "function") {
      try { server = await Server.findById(order.server_id); } catch (_) {}
    }
    if (!server) server = await Server.findOne({ name: order?.server_name });
    return server;
  })();
  serverConfigCache.set(key, { promise, expiresAt: Date.now() + SERVER_CACHE_TTL_MS });
  return promise;
}

function clearServerConfigCache(server) {
  const id = String(server?._id || server?.id || "");
  const name = String(server?.name || "");
  for (const key of serverConfigCache.keys()) {
    if (key === id || key === `name:${name}`) serverConfigCache.delete(key);
  }
}

function announce(order) {
  emitToUser(String(order.user_id), "order", {
    orderId: order.order_id, status: order.status, otp: order.otp, all_otps: order.all_otps, otp_events: order.otp_events,
  });
}

async function hasUniqueActiveProviderOrder(order, server) {
  const providerId = providerOrderId(order);
  // Legacy rows without a stable server_id are handled by webhook matching;
  // keep their existing polling behavior until they can be migrated safely.
  if (!providerId || !order.server_id || typeof Order.find !== "function") return true;
  const serverId = String(server?._id || server?.id || order.server_id || "");
  const serverScope = serverId && order.server_id
    ? { server_id: serverId }
    : { server_name: String(order.server_name || server?.name || ""), server_id: { $in: [null, ""] } };
  const activationField = order.provider_order_id ? "provider_order_id" : "external_order_id";
  let rowsQuery = Order.find({ $and: [
    serverScope,
    { status: "active" },
    { [activationField]: providerId },
  ] });
  if (typeof rowsQuery.select === "function") rowsQuery = rowsQuery.select("_id");
  if (typeof rowsQuery.limit === "function") rowsQuery = rowsQuery.limit(2);
  const rows = typeof rowsQuery.lean === "function" ? await rowsQuery.lean() : await rowsQuery;
  if (rows.length !== 1) return false;
  return String(rows[0]._id || rows[0].id) === String(order._id || order.id);
}

async function syncOrder(orderIdOrDoc) {
  const id = String(orderIdOrDoc?._id || orderIdOrDoc?.id || orderIdOrDoc);
  if (runningSyncs >= SYNC_CONCURRENCY || !acquireLock(id)) return null;
  runningSyncs++;
  let leaseTimer, renewingLease, ownedLease, ownedSchedule, nextRunAt, bookkeeping = {};
  try {
    // The watcher already loaded a due-order document. Use it for scheduling
    // and atomically claim the current row below, avoiding a redundant read
    // for every status check. Callers that provide only an ID retain the safe
    // database lookup fallback.
    let order = orderIdOrDoc && typeof orderIdOrDoc === "object" && orderIdOrDoc.status === "active"
      ? orderIdOrDoc : await Order.findById(id);
    if (!order || order.status !== "active") return order;
    const now = new Date();
    const expired = order.expires_at && new Date(order.expires_at) <= now;
    let interval = pollingIntervalSeconds(order.check_interval) * 1000;
    let response;
    const nextCheckAt = order.next_check_at ? new Date(order.next_check_at) :
      (order.last_check_at ? new Date(new Date(order.last_check_at).getTime() + interval) : null);
    const checkDue = !nextCheckAt || now >= nextCheckAt;
    if (nextCheckAt && now < nextCheckAt) {
      if (!order.next_check_at) {
        return await Order.findOneAndUpdate({ _id: id, status: "active", next_check_at: null }, {
          $set: { next_check_at: nextCheckAt },
        }, { new: true }) || order;
      }
      return order;
    }
    const leaseUntil = new Date(now.getTime() + Math.max(interval, 70000));
    const claim = Order.findOneAndUpdate({
      _id: id, status: "active", $and: [
        { $or: [{ next_check_at: null }, { next_check_at: { $lte: now } }] },
        { $or: [{ poll_lease_until: null }, { poll_lease_until: { $lte: now } }] },
      ],
    }, { $set: { poll_lease_until: leaseUntil } }, { new: true });
    const claimed = typeof claim.lean === "function" ? await claim.lean() : await claim;
    if (!claimed) return null;
    order = claimed;
    ownedSchedule = order.next_check_at || null;
    nextRunAt = new Date(now.getTime() + interval);
    // Long provider calls retain their database lease across worker processes.
    // Only extend the lease we own; schedule changes retain this lock.
    ownedLease = leaseUntil;
    leaseTimer = setInterval(() => {
      if (renewingLease) return;
      const renewedUntil = new Date(Date.now() + Math.max(interval, 70000));
      renewingLease = Order.findOneAndUpdate({ _id: id, status: "active", poll_lease_until: ownedLease }, {
        $set: { poll_lease_until: renewedUntil },
      }, { new: true }).then(updated => {
        if (updated) ownedLease = renewedUntil;
        else clearInterval(leaseTimer);
      }).catch(error => console.error("[Order lease]", error.message))
        .finally(() => { renewingLease = null; });
    }, 20000);
    leaseTimer.unref?.();
    // Prefer the immutable server ID. Name is retained only for legacy orders
    // and can change in Admin without breaking status polling.
    const server = await getServerForOrder(order);
    interval = pollingIntervalSeconds(server?.check_interval, interval / 1000) * 1000;
    nextRunAt = new Date(now.getTime() + interval);
    const webhookOnly = isProviderWebhookEnabled(server);
    // A provider activation ID is the only correlation key returned by the
    // polling API. If legacy data contains duplicate active rows for that ID,
    // refuse to poll rather than attaching the OTP to an arbitrary order.
    if (!webhookOnly && !(await hasUniqueActiveProviderOrder(order, server))) {
      nextRunAt = order.expires_at ? new Date(order.expires_at) : new Date(now.getTime() + interval);
      Promise.resolve().then(() => require("./providerPollLogger").logProviderPollFailure(order, server, {
        error: "Ambiguous provider activation; polling paused",
      })).catch(() => {});
      return order;
    }
    if (webhookOnly && !expired) {
      nextRunAt = order.expires_at ? new Date(order.expires_at) : new Date("9999-12-31T23:59:59.000Z");
      return order;
    }
    if (webhookOnly) {
      response = { status: "expired" };
      nextRunAt = new Date(now.getTime() + interval);
    } else if (providerOrderId(order) && server?.api_check_status_url) {
      const pollStartedAt = new Date();
      let requested = false;
      try {
        response = await providerApi.checkStatus(server, providerOrderId(order), { onRequest: () => { requested = true; } });
      } catch (error) {
        response = { error: error?.message || "Provider polling failed", transient: true };
      }
      if (requested) bookkeeping.last_provider_poll_at = pollStartedAt;
      if (response?.error && !response.provider_backoff) {
        Promise.resolve().then(() => require("./providerPollLogger").logProviderPollFailure(order, server, response))
          .catch(() => {});
      }
      if (!response.error && response.otp?.trim()) {
        const saved = await recordOrderSms(order, response.otp, {
          complete: response.status === "completed" && !order.multi_otp_enabled, checkedAt: pollStartedAt,
        });
        if (saved?.multi_otp_enabled && response.status === "completed") {
          providerApi.retryOrder(server, providerOrderId(order)).catch(() => {});
        }
      }
      // Only bookkeeping fields are updated. Never save a pre-network document.
      const checkedAt = new Date();
      // Intervals measure request starts. A slow response must not add another
      // full interval; an overdue order gets one new check, never catch-up bursts.
      const scheduledAt = new Date(Math.max(pollStartedAt.getTime() + interval, checkedAt.getTime(),
        response.retry_at ? new Date(response.retry_at).getTime() : 0));
      nextRunAt = scheduledAt;
      // Most checks only say "waiting" or fail transiently. Publish their
      // timestamp together with the schedule/lease release, instead of doing a
      // second full-document write/read for each check. OTP and expiry paths
      // below still reload current state before making financial decisions.
      if (!expired && !hasOtp(order) && !response.otp?.trim() &&
          (response.error || response.status === "waiting")) {
        bookkeeping = { ...bookkeeping, last_check_at: pollStartedAt,
          ...(response.status === "waiting" ? { verification_count: 0 } : {}) };
        return Object.assign(order, bookkeeping);
      }
      order = await Order.findOneAndUpdate({ _id: id, status: "active" }, {
        $set: { last_check_at: pollStartedAt,
          ...(response.status === "waiting" ? { verification_count: 0 } : {}) },
        ...(!response.error && response.status !== "waiting" && !response.otp?.trim()
          ? { $inc: { verification_count: 1 } } : {}),
      }, { new: true });
      if (!order) return null;
    } else {
      const checkedAt = new Date();
      nextRunAt = new Date(checkedAt.getTime() + interval);
      order = await Order.findOneAndUpdate({ _id: id, status: "active" }, {
        $set: { last_check_at: checkedAt },
      }, { new: true });
      if (!order) return null;
    }
    // Expiring webhook-only orders skip the provider polling update above;
    // refresh once there to observe any OTP delivered concurrently by webhook.
    if (webhookOnly) order = await Order.findById(id);
    if (!order || order.status !== "active") return order;
    if (!order.multi_otp_enabled && order.otp) {
      const completed = await Order.findOneAndUpdate({ _id: id, status: "active", otp: order.otp }, {
        $set: { status: "completed", refund_issued: true },
      }, { new: true });
      if (completed) announce(completed);
      return completed || Order.findById(id);
    }
    if (expired && hasOtp(order)) {
      const completed = await Order.findOneAndUpdate({ _id: id, status: "active" }, {
        $set: { status: "completed", refund_issued: true },
      }, { new: true });
      if (completed) announce(completed);
      return completed;
    }
    const providerEnded = !response?.error && ["cancelled", "expired", "refunded"].includes(response?.status) && order.verification_count >= 3;
    if (!hasOtp(order) && (providerEnded || (expired && checkDue))) {
      if (expired && server?.api_cancel_url && providerOrderId(order)) {
        const cancelled = await providerApi.cancelOrder(server, providerOrderId(order), { requireConfirmation: true, allowMissing: true }).catch(() => null);
        if (cancelled?.otp) {
          const completed = await recordOrderSms(order, cancelled.otp, { complete: true, checkedAt: now });
          return completed || Order.findById(id);
        }
        if (!cancelled?.success) return Order.findById(id);
      }
      const result = await refundOrder(id, expired ? "expired" : response.status,
        `${expired ? "Expired" : "Provider ended"} order ${order.order_id} (no OTP)`, undefined, { background: true });
      if (result.refunded) {
        emitToUser(String(order.user_id), "balance", { balance: result.newBalance });
        announce(result.order);
      }
      return result.order;
    }
    return order;
  } catch (error) {
    // Hot expired rows must yield to the rest of the queue after failed cleanup.
    // Keep them active and retry later; no provider response authorizes a refund
    // unless the wallet transaction has actually committed.
    if (ownedLease) nextRunAt = new Date(Date.now() + 15000);
    if (error.message === "WALLET_BUSY") return null;
    throw error;
  } finally {
    clearInterval(leaseTimer);
    try {
      if (renewingLease) await renewingLease;
      // Keep the lease through slow cancellation calls too. Publish the next
      // check only once processing finishes, without overwriting a mode switch.
      if (ownedLease) {
        // Admin edits may reschedule a running order. Keep that new schedule,
        // while retaining the independent lease until this request finishes.
        const released = nextRunAt && await Order.findOneAndUpdate({
          _id: id, status: "active", poll_lease_until: ownedLease, next_check_at: ownedSchedule,
        }, { $set: { ...bookkeeping, next_check_at: nextRunAt, poll_lease_until: null } }, { new: false, projection: { _id: 1 } });
        if (!released) await Order.findOneAndUpdate({ _id: id, poll_lease_until: ownedLease }, {
          $set: { ...bookkeeping, poll_lease_until: null },
        }, { new: true });
      }
    } finally {
      releaseLock(id);
      runningSyncs--;
    }
  }
}

module.exports = { syncOrder, clearServerConfigCache };
