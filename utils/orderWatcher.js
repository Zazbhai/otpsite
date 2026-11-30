const Order = require("../models/Order");
const { syncOrder } = require("./orderStatusManager");
const { POLL_CONCURRENCY, WATCH_INTERVAL_MS } = require("./pollingConfig");
const { recordPollingCycle } = require("./pollingMetrics");

/**
 * Background watcher that periodically synchronizes all active orders.
 * This ensures that even if a user leaves the page, we still capture their OTP or handle refunds.
 */
function startWatcher() {
  console.log("🕒 Order Monitor: Background service started.");

  let isRunning = false;
  let lastRecoveryAt = 0;
  let recoveryRunning = false;
  let refillTimer = null;
  let stopped = false;
  let lastQueryStartedAt = 0;
  // Keep both a stable string key (for local de-duplication) and the native
  // database ID (ObjectId/number) used by the indexed exclusion query.
  const inFlight = new Map();
  const CONCURRENCY = POLL_CONCURRENCY;

  // Wake frequently, but only load orders whose indexed check time has arrived.
  async function pollDueOrders() {
    if (stopped || isRunning) return; // Prevent overlapping runs
    if (Date.now() - lastQueryStartedAt < 100) { requestRefill(); return; }
    isRunning = true;

    try {
      const now = new Date();
      if (now.getTime() - lastRecoveryAt >= 60000 && !recoveryRunning) {
        lastRecoveryAt = now.getTime();
        recoveryRunning = true;
        // Recovery and webhook replay must never delay the due-order queue.
        // They can touch hundreds of rows and are safe to run independently.
        Promise.resolve().then(async () => {
          await require("./wallet").recoverPendingPurchases();
          await require("./providerWebhookQueue").retryPendingCallbacks(100);
        }).catch(error => console.error("[Order Monitor] Recovery failed:", error.message))
          .finally(() => { recoveryRunning = false; });
      }
      const { Op } = require("sequelize");
      const { DB_TYPE } = require("./db");
      // Bound database batches even when operators allow thousands of network
      // requests. Refill while they run instead of loading an enormous batch.
      const capacity = Math.min(256, CONCURRENCY - inFlight.size);
      if (capacity <= 0) return;
      lastQueryStartedAt = Date.now();

      // Optimization: Fetch ONLY active orders that are due for a check
      // This prevents loading thousands of orders into memory just to filter them
      let dueOrders;
      if (DB_TYPE === "mysql") {
          // MySQL/Sequelize logic
          dueOrders = await Order.findAll({
              where: {
                  status: "active",
                  id: { [Op.notIn]: [...inFlight.values()] },
                  [Op.and]: [{ [Op.or]: [{ poll_lease_until: null }, { poll_lease_until: { [Op.lte]: now } }] }],
                  [Op.or]: [
                  { next_check_at: null },
                  { next_check_at: { [Op.lte]: now } }
                  ]
              },
              // Project only fields needed for syncOrder to save memory
              attributes: ['id', 'status', 'server_id', 'server_name', 'expires_at', 'next_check_at',
                'last_check_at', 'check_interval'],
              raw: true,
              order: [['next_check_at', 'ASC'], ['id', 'ASC']],
              limit: capacity,
          });
      } else {
          // MongoDB logic
          const query = Order.find({
              status: "active",
              _id: { $nin: [...inFlight.values()] },
              $and: [{ $or: [{ poll_lease_until: null }, { poll_lease_until: { $lte: now } }] }],
              $or: [
                  { next_check_at: { $exists: false } },
                  { next_check_at: null },
                  { next_check_at: { $lte: now } }
              ]
          }).select("_id status server_id server_name expires_at next_check_at last_check_at check_interval").sort({ next_check_at: 1, _id: 1 }).limit(capacity);
          dueOrders = typeof query.lean === "function" ? await query.lean() : await query;
      }

      if (dueOrders.length === 0) {
        isRunning = false;
        return;
      }

      // Let each request finish independently; one slow provider must not hold
      // the next batch or stop purchase recovery on subsequent timer ticks.
      for (const order of dueOrders) {
        if (stopped) break;
        const id = String(order._id || order.id);
        if (inFlight.has(id)) continue;
        const databaseId = DB_TYPE === "mysql" ? (order.id ?? order._id) : (order._id ?? order.id);
        inFlight.set(id, databaseId);
        const startedAt = Date.now();
        Promise.resolve().then(() => syncOrder(order))
          .then(result => { if (result) recordPollingCycle(order, Date.now() - startedAt); })
          .catch(err => console.error("[Order Monitor] Order sync failed:", err.message))
          .finally(() => {
            inFlight.delete(id);
            requestRefill();
          });
      }
      if (dueOrders.length === capacity && inFlight.size < CONCURRENCY) requestRefill();
    } catch (err) {
      console.error("[Order Monitor] Global loop error:", err.message);
    } finally {
      isRunning = false;
    }
  }

  function requestRefill() {
    if (stopped || refillTimer) return;
    // Coalesce completions into one database query, rather than doing a query
    // per order. Bound refill queries to ten per second, including timer ticks,
    // so high concurrency cannot turn completions into a database query storm.
    refillTimer = setTimeout(() => {
      refillTimer = null;
      void pollDueOrders();
    }, Math.max(25, 100 - (Date.now() - lastQueryStartedAt)));
    refillTimer.unref?.();
  }
  const intervalTimer = setInterval(pollDueOrders, WATCH_INTERVAL_MS);
  return function stopWatcher() {
    stopped = true;
    clearInterval(intervalTimer);
    clearTimeout(refillTimer);
  };
}

module.exports = { startWatcher };
