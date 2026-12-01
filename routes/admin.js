const wallet = require("../utils/wallet");
const express  = require("express");
const router   = express.Router();
const bcrypt   = require("bcryptjs");
const mongoose = require("mongoose");
const { adminRequired } = require("../middleware/auth");
const User        = require("../models/User");
const Order       = require("../models/Order");
const Service     = require("../models/Service");
const Server      = require("../models/Server");
const Transaction = require("../models/Transaction");
const ProviderPollFailure = require("../models/ProviderPollFailure");
const ProviderApiFailure = require("../models/ProviderApiFailure");
const Setting     = require("../models/Setting");
const Country     = require("../models/Country");
const AdminBankAccount = require("../models/AdminBankAccount");
const Payout      = require("../models/Payout");
const omnipay     = require("../utils/omnipay");
const heleket     = require("../utils/heleket");
const multer      = require("multer");
const path        = require("path");
const fs          = require("fs");
const { randomBytes } = require("node:crypto");
const { parseWebhookEnabled, isProviderWebhookEnabled } = require("../public/js/provider-mode");
const { DB_TYPE } = require("../utils/db");
const { clearSettingsCache } = require("../utils/settingsCache");
const { clearCache } = require("../utils/apiCache");
const { emitToAll, emitToUser } = require("../utils/realtimeEmitter");
const { resolveAnalyticsPeriod } = require("../utils/analyticsPeriod");
const userDetails = require("../utils/adminUserDetails");
const { providerOrderId } = require("../utils/providerOrderId");
const { mongoOrderSuccessFilter, mysqlOrderSuccessFilter } = require("../utils/orderSuccess");

const formatServiceName = (name) => {
  if (!name) return "";
  return name.trim().charAt(0).toUpperCase() + name.trim().slice(1).toLowerCase();
};

// Use the configured canonical URL in the sender, with this site as fallback.
function serviceAlertContext(req, server) {
  const host = typeof req.get === "function" ? req.get("host") : "";
  return { siteUrl: host ? `${req.protocol || "https"}://${host}` : "", serverName: server?.name };
}

// Multer Config
const storage = multer.diskStorage({
  destination: (req, file, cb) => {
    const dir = path.join(__dirname, "../public/uploads");
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    cb(null, dir);
  },
  filename: (req, file, cb) => {
    const uniqueSuffix = Date.now() + "-" + Math.round(Math.random() * 1e9);
    cb(null, uniqueSuffix + path.extname(file.originalname));
  }
});
const upload = multer({ storage });

router.use(adminRequired);
router.get("/events", require("../utils/adminRealtime").streamAdminChanges);

function pollingDateStart(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const date = new Date(`${value}T00:00:00.000+05:30`);
  if (!Number.isFinite(date.getTime())) return null;
  return new Date(date.getTime() + 330 * 60000).toISOString().slice(0, 10) === value ? date : null;
}

router.get("/polling-logs/servers", async (_req, res) => {
  try {
    let rows;
    if (DB_TYPE === "mysql") {
      rows = await Server.findAll({ attributes: ["id", "name"], order: [["name", "ASC"]], raw: true });
    } else {
      rows = await Server.find().select("name").sort({ name: 1 }).lean();
    }
    return res.json({ servers: rows.map(server => ({
      id: String(server._id || server.id), name: String(server.name || "Unnamed server"),
    })) });
  } catch (error) {
    console.error("[Admin polling logs] Server filter failed:", error.message);
    return res.status(500).json({ error: "Could not load server filters" });
  }
});

router.get("/polling-health", async (_req, res) => {
  try {
    const now = new Date();
    const servers = DB_TYPE === "mysql"
      ? await Server.findAll({ attributes: ["id", "name", "check_interval", "otp_webhook_enabled", "api_check_status_url"], order: [["name", "ASC"]], raw: true })
      : await Server.find().select("name check_interval otp_webhook_enabled api_check_status_url").sort({ name: 1 }).lean();
    const { Op } = DB_TYPE === "mysql" ? require("sequelize") : { Op: null };
    const rows = await Promise.all(servers.map(async server => {
      const id = String(server._id || server.id);
      const scope = DB_TYPE === "mysql"
        ? { [Op.or]: [{ server_id: id }, { server_id: "", server_name: server.name }] }
        : { $or: [{ server_id: id }, { server_id: { $in: [null, ""] }, server_name: server.name }] };
      const and = clauses => DB_TYPE === "mysql" ? { [Op.and]: clauses } : { $and: clauses };
      const activeFilter = and([scope, { status: "active" }]);
      const leaseActive = DB_TYPE === "mysql" ? { poll_lease_until: { [Op.gt]: now } } : { poll_lease_until: { $gt: now } };
      const leaseAvailable = DB_TYPE === "mysql"
        ? { [Op.or]: [{ poll_lease_until: null }, { poll_lease_until: { [Op.lte]: now } }] }
        : { $or: [{ poll_lease_until: { $exists: false } }, { poll_lease_until: null }, { poll_lease_until: { $lte: now } }] };
      const due = DB_TYPE === "mysql"
        ? { [Op.or]: [{ next_check_at: null }, { next_check_at: { [Op.lte]: now } }] }
        : { $or: [{ next_check_at: { $exists: false } }, { next_check_at: null }, { next_check_at: { $lte: now } }] };
      const interval = Math.max(1, Number(server.check_interval) || 3);
      // A request-start timestamp is persisted when the watcher actually
      // reaches the provider. Allow two configured intervals, with a 30s
      // floor for slow provider responses, before calling an order a miss.
      const continuousWindowSeconds = Math.max(interval * 2, 30);
      const freshSince = new Date(now.getTime() - continuousWindowSeconds * 1000);
      // Count numerator and denominator in the same query. Separate counts can
      // briefly show a false OK while orders complete or new ones are created.
      const coverageQuery = DB_TYPE === "mysql"
        ? Order.findAll({ where: activeFilter, attributes: [
          [require("sequelize").fn("COUNT", require("sequelize").col("id")), "active"],
          [require("sequelize").literal("SUM(CASE WHEN last_provider_poll_at IS NOT NULL THEN 1 ELSE 0 END)"), "polled"],
          [require("sequelize").literal(`SUM(CASE WHEN last_provider_poll_at >= '${freshSince.toISOString()}' THEN 1 ELSE 0 END)`), "fresh"],
        ], raw: true })
        : Order.aggregate([{ $match: activeFilter }, { $group: { _id: null, active: { $sum: 1 },
          polled: { $sum: { $cond: [{ $eq: [{ $type: "$last_provider_poll_at" }, "date"] }, 1, 0] } },
          fresh: { $sum: { $cond: [{ $gte: ["$last_provider_poll_at", freshSince] }, 1, 0] } } } }]);
      const [coverage, pollingNow, dueOrders, waitingForSlot] = await Promise.all([
        coverageQuery,
        Order.countDocuments ? Order.countDocuments(and([scope, { status: "active" }, leaseActive])) : Order.count({ where: and([scope, { status: "active" }, leaseActive]) }),
        Order.countDocuments ? Order.countDocuments(and([scope, { status: "active" }, due])) : Order.count({ where: and([scope, { status: "active" }, due]) }),
        Order.countDocuments ? Order.countDocuments(and([scope, { status: "active" }, leaseAvailable, due])) : Order.count({ where: and([scope, { status: "active" }, leaseAvailable, due]) }),
      ]);
      const activeOrders = Number(coverage[0]?.active || 0), polledOnce = Number(coverage[0]?.polled || 0);
      const webhookOnly = isProviderWebhookEnabled(server);
      const pollingConfigured = !webhookOnly && Boolean(server.api_check_status_url);
      const { getPollingMetrics } = require("../utils/pollingMetrics");
      const timing = typeof getPollingMetrics === "function" ? getPollingMetrics(server) : null;
      const requiredChecksPerSecond = pollingConfigured ? Number(activeOrders || 0) / interval : 0;
      const active = Number(activeOrders) || 0;
      const covered = pollingConfigured ? Math.min(active, Number(polledOnce) || 0) : 0;
      const fresh = pollingConfigured ? Math.min(active, Number(coverage[0]?.fresh) || 0) : 0;
      const continuousPollingMisses = pollingConfigured ? Math.max(0, active - fresh) : 0;
      return {
        server_id: id,
        server_name: String(server.name || "Unnamed server"),
        polling_enabled: pollingConfigured,
        delivery_mode: webhookOnly ? "Webhook" : pollingConfigured ? "Polling" : "No status URL",
        poll_interval_seconds: interval,
        active_orders: Number(activeOrders) || 0,
        polling_orders: pollingConfigured ? Number(activeOrders) || 0 : 0,
        due_orders: pollingConfigured ? Number(dueOrders) || 0 : 0,
        polling_now: pollingConfigured ? Number(pollingNow) || 0 : 0,
        waiting_for_poll_slot: pollingConfigured ? Number(waitingForSlot) || 0 : 0,
        polled_at_least_once: covered,
        not_yet_polled: pollingConfigured ? Math.max(0, active - covered) : 0,
        all_active_polled_once: pollingConfigured && active > 0 && covered === active,
        continuous_polling_window_seconds: pollingConfigured ? continuousWindowSeconds : 0,
        continuous_polling_misses: continuousPollingMisses,
        continuous_polling_ok: pollingConfigured && active > 0 && continuousPollingMisses === 0,
        required_checks_per_second: requiredChecksPerSecond,
        timing,
        estimated_concurrency_required: timing?.average_cycle_ms != null
          ? Math.ceil(requiredChecksPerSecond * timing.average_cycle_ms / 1000) : null,
      };
    }));
    const totals = rows.reduce((sum, row) => {
      for (const key of ["active_orders", "polling_orders", "due_orders", "polling_now", "waiting_for_poll_slot", "polled_at_least_once", "not_yet_polled", "continuous_polling_misses"]) sum[key] += row[key];
      return sum;
    }, { active_orders: 0, polling_orders: 0, due_orders: 0, polling_now: 0, waiting_for_poll_slot: 0, polled_at_least_once: 0, not_yet_polled: 0, continuous_polling_misses: 0 });
    totals.all_active_polled_once = totals.polling_orders > 0 && rows.every(row => !row.polling_enabled || row.active_orders === 0 || row.all_active_polled_once);
    totals.continuous_polling_ok = totals.polling_orders > 0 && rows.every(row => !row.polling_enabled || row.active_orders === 0 || row.continuous_polling_ok);
    return res.json({ generated_at: now.toISOString(), totals, servers: rows });
  } catch (error) {
    console.error("[Admin polling health] Query failed:", error.message);
    return res.status(500).json({ error: "Could not load polling health" });
  }
});

router.get("/api-failures", async (req, res) => {
  try {
    const page = Number(req.query.page || 1), limit = Number(req.query.limit || 50);
    if (!Number.isSafeInteger(page) || page < 1 || !Number.isSafeInteger(limit) || limit < 1 || limit > 100) return res.status(400).json({ error: "Invalid pagination" });
    const filter = { action: "getNumber" };
    if (req.query.server_id) filter.server_id = String(req.query.server_id).slice(0, 255);
    if (req.query.failure_type) {
      const allowed = ["timeout", "rate_limited", "http_error", "no_numbers", "malformed_response", "provider_error"];
      if (!allowed.includes(req.query.failure_type)) return res.status(400).json({ error: "Invalid failure type" });
      filter.failure_type = req.query.failure_type;
    }
    if (req.query.q !== undefined) {
      if (typeof req.query.q !== "string" || req.query.q.length > 255) return res.status(400).json({ error: "Invalid search" });
      const q = req.query.q.trim();
      if (q && DB_TYPE === "mysql") {
        const { Op } = require("sequelize");
        filter[Op.or] = ["user_id", "order_id", "service", "message"].map(field => ({ [field]: { [Op.like]: `%${q}%` } }));
      } else if (q) {
        const escaped = q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        filter.$or = ["user_id", "order_id", "service", "message"].map(field => ({ [field]: { $regex: escaped, $options: "i" } }));
      }
    }
    const offset = (page - 1) * limit;
    let total, logs;
    if (DB_TYPE === "mysql") {
      [total, logs] = await Promise.all([
        ProviderApiFailure.count({ where: filter }),
        ProviderApiFailure.findAll({ where: filter, attributes: ["action", "server_id", "server_name", "user_id", "order_id", "service", "country", "failure_type", "message", "http_status", "attempts", "request_id", "createdAt"], order: [["createdAt", "DESC"], ["id", "DESC"]], limit, offset, raw: true }),
      ]);
      logs = logs.map(log => ({ ...log, _id: String(log.id) }));
    } else {
      [total, logs] = await Promise.all([
        ProviderApiFailure.countDocuments(filter),
        ProviderApiFailure.find(filter).select("action server_id server_name user_id order_id service country failure_type message http_status attempts request_id createdAt").sort({ createdAt: -1, _id: -1 }).skip(offset).limit(limit).lean(),
      ]);
    }
    const userIds = [...new Set(logs.map(log => String(log.user_id || "")).filter(Boolean))];
    let users = [];
    if (userIds.length) {
      if (DB_TYPE === "mysql") {
        const { Op } = require("sequelize");
        users = await User.findAll({ where: { id: { [Op.in]: userIds } }, attributes: ["id", "username", "display_name", "email"], raw: true });
      } else if (typeof User.find === "function") {
        users = await User.find({ _id: { $in: userIds } }).select("username display_name email").lean();
      }
    }
    const userMap = new Map(users.map(user => [String(user._id || user.id), {
      username: user.username || "", display_name: user.display_name || "", email: user.email || "",
    }]));
    logs = logs.map(log => ({ ...log, user: userMap.get(String(log.user_id || "")) || null }));
    return res.json({ logs, total, page, limit, pages: Math.ceil(total / limit) });
  } catch (error) {
    console.error("[Admin API failures] Query failed:", error.message);
    return res.status(500).json({ error: "Could not load API failures" });
  }
});

router.get("/polling-logs", async (req, res) => {
  try {
    const page = Number(req.query.page || 1);
    const limit = Number(req.query.limit || 50);
    if (!Number.isSafeInteger(page) || page < 1 || !Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
      return res.status(400).json({ error: "Invalid pagination" });
    }
    const fromValue = req.query.from;
    const toValue = req.query.to;
    const from = fromValue ? pollingDateStart(fromValue) : null;
    const to = toValue ? pollingDateStart(toValue) : null;
    if ((fromValue && !from) || (toValue && !to)) return res.status(400).json({ error: "Dates must use YYYY-MM-DD" });
    if (from && to && from > to) return res.status(400).json({ error: "From date must be on or before to date" });

    const filter = {};
    if (req.query.server_id) {
      if (typeof req.query.server_id !== "string" || req.query.server_id.length > 255) {
        return res.status(400).json({ error: "Invalid server filter" });
      }
      filter.server_id = req.query.server_id;
    }
    if (req.query.failure_type) {
      const allowed = ["timeout", "rate_limited", "http_error", "network_error", "provider_error", "ambiguous_activation"];
      if (!allowed.includes(req.query.failure_type)) return res.status(400).json({ error: "Invalid failure type" });
      filter.failure_type = req.query.failure_type;
    }
    if (from || to) {
      filter.createdAt = {};
      if (from) filter.createdAt[DB_TYPE === "mysql" ? require("sequelize").Op.gte : "$gte"] = from;
      if (to) filter.createdAt[DB_TYPE === "mysql" ? require("sequelize").Op.lt : "$lt"] = new Date(to.getTime() + 86400000);
    }
    if (req.query.q !== undefined) {
      if (typeof req.query.q !== "string" || req.query.q.length > 255) return res.status(400).json({ error: "Invalid search" });
      const value = req.query.q.trim();
      if (value) {
        if (DB_TYPE === "mysql") {
          const { Op } = require("sequelize");
          filter[Op.or] = [
            { order_id: { [Op.like]: `%${value}%` } },
            { provider_order_id: { [Op.like]: `%${value}%` } },
          ];
        } else {
          const escaped = value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
          filter.$or = [
            { order_id: { $regex: escaped, $options: "i" } },
            { provider_order_id: { $regex: escaped, $options: "i" } },
          ];
        }
      }
    }

    const offset = (page - 1) * limit;
    let total, logs;
    if (DB_TYPE === "mysql") {
      const where = filter;
      [total, logs] = await Promise.all([
        ProviderPollFailure.count({ where }),
        ProviderPollFailure.findAll({ where, attributes: ["id", "server_id", "server_name", "order_id", "provider_order_id", "failure_type", "message", "http_status", "attempts", "createdAt"],
          order: [["createdAt", "DESC"], ["id", "DESC"]], limit, offset, raw: true }),
      ]);
      logs = logs.map(log => ({ ...log, _id: String(log.id) }));
    } else {
      [total, logs] = await Promise.all([
        ProviderPollFailure.countDocuments(filter),
        ProviderPollFailure.find(filter).select("server_id server_name order_id provider_order_id failure_type message http_status attempts createdAt")
          .sort({ createdAt: -1, _id: -1 }).skip(offset).limit(limit).lean(),
      ]);
    }
    return res.json({ logs, total, page, limit, pages: Math.ceil(total / limit) });
  } catch (error) {
    console.error("[Admin polling logs] Query failed:", error.message);
    return res.status(500).json({ error: "Could not load polling logs" });
  }
});

router.get("/services/names", async (req, res) => {
  try {
    const names = await Service.distinct("name");
    res.json(names.sort());
  } catch (err) {
    res.status(500).json({ error: "Server error" });
  }
});

/* ─── ANALYTICS ────────────────────────────────────────────────── */
// Analytics scans historical orders. Live events must not start overlapping
// scans for every admin tab while the same database is servicing OTP orders.
const analyticsSnapshots = new Map();
const pendingAnalytics = new Map();
async function buildAnalyticsSnapshot(period, now) {
    const todayStart = period.start;
    const periodEnd = period.end;
    const thirtyDaysAgo = new Date(now - 30 * 864e5);
    const fourteenDaysAgo = new Date(now - 14 * 864e5);

    const [totalUsers, periodUsers] = await Promise.all([
      User.countDocuments(),
      period.key === "all" ? User.countDocuments() : User.countDocuments({ createdAt: { $gte: todayStart, $lt: periodEnd } }),
    ]);
    let metrics = { totalUsers, periodUsers };
    let graphs = { dailyDeposits: [], dailyRevenue: [], userGrowth: [] };
    let topServices = [];
    let topOtpBuyers = [];
    let orderDistribution = [];

    if (DB_TYPE === "mysql") {
      const { Op, fn, col } = require("sequelize");
      const successfulOrderWhere = mysqlOrderSuccessFilter(Op);
      const depositFilter = { [Op.or]: [
        { type: "deposit" },
        { type: "bonus", description: { [Op.like]: "Redeemed promo code:%" } },
      ] };
      const periodCreatedAt = period.key === "all" ? {} : { createdAt: { [Op.gte]: todayStart, [Op.lt]: periodEnd } };
      
      const [depRes, todayDepRes, revRes, todayRevRes, liabRes, volRes] = await Promise.all([
        Transaction.findAll({ attributes: [[fn('SUM', col('amount')), 'total']], where: { ...depositFilter, status: 'completed' }, raw: true }),
        Transaction.findAll({ attributes: [[fn('SUM', col('amount')), 'total']], where: { ...depositFilter, status: 'completed', ...periodCreatedAt }, raw: true }),
        Order.findAll({ attributes: [[fn('SUM', col('cost')), 'total']], where: successfulOrderWhere, raw: true }),
        Order.findAll({ attributes: [[fn('SUM', col('cost')), 'total']], where: { ...successfulOrderWhere, ...periodCreatedAt }, raw: true }),
        User.findAll({ attributes: [[fn('SUM', col('balance')), 'total']], raw: true }),
        User.findAll({ attributes: [[fn('SUM', col('total_spent')), 'total']], raw: true })
      ]);

      const totalDeposits = parseFloat(depRes[0]?.total || 0);
      const todayDeposits = parseFloat(todayDepRes[0]?.total || 0);
      const totalRevenue  = parseFloat(revRes[0]?.total || 0);
      const todayRevenue  = parseFloat(todayRevRes[0]?.total || 0);
      const totalLiability = parseFloat(liabRes[0]?.total || 0);
      const lifetimeVolume = parseFloat(volRes[0]?.total || 0);

      metrics = { ...metrics, totalDeposits, todayDeposits, totalRevenue, todayRevenue, totalLiability, lifetimeVolume };
      const selectedOrderWhere = period.key === "all" ? {} : { createdAt: { [Op.gte]: todayStart, [Op.lt]: periodEnd } };
      metrics.periodOrders = await Order.count({ where: selectedOrderWhere });
      metrics.periodSuccessfulOrders = await Order.count({ where: { ...selectedOrderWhere, ...successfulOrderWhere } });
      metrics.successfulOrders = await Order.count({ where: successfulOrderWhere });
      metrics.periodActiveOrders = await Order.count({ where: { ...selectedOrderWhere, status: 'active' } });

      graphs.dailyDeposits = await Transaction.findAll({
        attributes: [[fn('DATE', col('createdAt')), 'date'], [fn('SUM', col('amount')), 'total']],
        where: { ...depositFilter, status: 'completed', createdAt: { [Op.gte]: fourteenDaysAgo } },
        group: [fn('DATE', col('createdAt'))],
        order: [[fn('DATE', col('createdAt')), 'ASC']]
      }).then(res => res.map(r => ({ _id: r.get('date'), total: r.get('total') })));

      graphs.dailyRevenue = await Order.findAll({
        attributes: [[fn('DATE', col('createdAt')), 'date'], [fn('SUM', col('cost')), 'total']],
        where: { ...successfulOrderWhere, createdAt: { [Op.gte]: fourteenDaysAgo } },
        group: [fn('DATE', col('createdAt'))],
        order: [[fn('DATE', col('createdAt')), 'ASC']]
      }).then(res => res.map(r => ({ _id: r.get('date'), total: r.get('total') })));

      graphs.userGrowth = await User.findAll({
        attributes: [[fn('DATE', col('createdAt')), 'date'], [fn('COUNT', col('id')), 'count']],
        where: { createdAt: { [Op.gte]: fourteenDaysAgo } },
        group: [fn('DATE', col('createdAt'))],
        order: [[fn('DATE', col('createdAt')), 'ASC']]
      }).then(res => res.map(r => ({ _id: r.get('date'), count: r.get('count') })));

      topServices = await Order.findAll({
        attributes: ['service_name', [fn('COUNT', col('id')), 'count'], [fn('SUM', col('cost')), 'revenue']],
        where: successfulOrderWhere,
        group: ['service_name'], order: [[fn('COUNT', col('id')), 'DESC']], limit: 6
      }).then(res => res.map(r => ({ _id: r.service_name, count: r.get('count'), revenue: r.get('revenue') })));

      const otpBuyerRows = await Order.findAll({
        attributes: ['user_id', [fn('COUNT', col('id')), 'otp_orders']],
        where: { ...successfulOrderWhere, ...(period.key === "all" ? {} : { createdAt: { [Op.gte]: todayStart, [Op.lt]: periodEnd } }) },
        group: ['user_id'], order: [[fn('COUNT', col('id')), 'DESC'], ['user_id', 'ASC']], limit: 10, raw: true,
      });
      const otpBuyerIds = otpBuyerRows.map(row => String(row.user_id)).filter(Boolean);
      const otpUsers = otpBuyerIds.length ? await User.findAll({
        where: { id: { [Op.in]: otpBuyerIds } }, attributes: ['id', 'username', 'display_name', 'email'], raw: true,
      }) : [];
      const otpUserById = new Map(otpUsers.map(user => [String(user.id), user]));
      topOtpBuyers = otpBuyerRows.map(row => {
        const user = otpUserById.get(String(row.user_id)) || {};
        return { user_id: String(row.user_id), username: user.username || "Unknown user", display_name: user.display_name || "", email: user.email || "", otp_orders: Number(row.otp_orders || 0) };
      });

      const rawDist = await Order.findAll({ attributes: ['status', [fn('COUNT', col('id')), 'count']], group: ['status'] });
      const distMap = { active: 0, completed: 0, cancelled: 0 };
      rawDist.forEach(r => {
        const s = r.status === 'expired' ? 'cancelled' : r.status;
        distMap[s] = (distMap[s] || 0) + Number(r.get('count'));
      });
      orderDistribution = Object.entries(distMap).map(([k, v]) => ({ _id: k, count: v }));
    } else {
      // Original MongoDB Aggregations
      const successfulOrderMatch = mongoOrderSuccessFilter();
      const depositMatch = { status: "completed", $or: [
        { type: "deposit" },
        { type: "bonus", description: { $regex: "^Redeemed promo code:", $options: "i" } },
      ] };
      const depositPipeline = await Transaction.aggregate([
        { $match: depositMatch },
        { $group: { _id: null, total: { $sum: "$amount" }, period: period.key === "all" ? { $sum: "$amount" } : { $sum: { $cond: [{ $and: [{ $gte: ["$createdAt", todayStart] }, { $lt: ["$createdAt", periodEnd] }] }, "$amount", 0] } } } },
      ]);
      const orderPipeline = await Order.aggregate([
        { $match: successfulOrderMatch },
        { $group: { _id: null, total: { $sum: "$cost" }, period: period.key === "all" ? { $sum: "$cost" } : { $sum: { $cond: [{ $and: [{ $gte: ["$createdAt", todayStart] }, { $lt: ["$createdAt", periodEnd] }] }, "$cost", 0] } } } },
      ]);
      const userStats = await User.aggregate([{ $group: { _id: null, totalLiability: { $sum: "$balance" }, totalSpent: { $sum: "$total_spent" } } }]);
      const periodOrderStats = await Order.aggregate([
        ...(period.key === "all" ? [] : [{ $match: { createdAt: { $gte: todayStart, $lt: periodEnd } } }]),
        { $group: { _id: null, orders: { $sum: 1 }, active: { $sum: { $cond: [{ $eq: ["$status", "active"] }, 1, 0] } } } },
      ]);
      const successfulOrders = await Order.countDocuments(successfulOrderMatch);
      const periodFilter = period.key === "all" ? null : { createdAt: { $gte: todayStart, $lt: periodEnd } };
      const periodSuccessfulOrders = periodFilter
        ? await Order.countDocuments({ $and: [periodFilter, successfulOrderMatch] })
        : successfulOrders;
      metrics = { ...metrics, totalDeposits: depositPipeline[0]?.total || 0, todayDeposits: depositPipeline[0]?.period || 0, totalRevenue: orderPipeline[0]?.total || 0, todayRevenue: orderPipeline[0]?.period || 0, totalLiability: userStats[0]?.totalLiability || 0, lifetimeVolume: userStats[0]?.totalSpent || 0, successfulOrders, periodOrders: periodOrderStats[0]?.orders || 0, periodSuccessfulOrders, periodActiveOrders: periodOrderStats[0]?.active || 0 };
      graphs.dailyDeposits = await Transaction.aggregate([{ $match: { ...depositMatch, createdAt: { $gte: fourteenDaysAgo } } }, { $group: { _id: { $dateToString: { format: "%Y-%m-%d", date: "$createdAt" } }, total: { $sum: "$amount" } } }, { $sort: { _id: 1 } }]);
      graphs.dailyRevenue = await Order.aggregate([{ $match: { ...successfulOrderMatch, createdAt: { $gte: fourteenDaysAgo } } }, { $group: { _id: { $dateToString: { format: "%Y-%m-%d", date: "$createdAt" } }, total: { $sum: "$cost" } } }, { $sort: { _id: 1 } }]);
      graphs.userGrowth = await User.aggregate([{ $match: { createdAt: { $gte: fourteenDaysAgo } } }, { $group: { _id: { $dateToString: { format: "%Y-%m-%d", date: "$createdAt" } }, count: { $sum: 1 } } }, { $sort: { _id: 1 } }]);
      topServices = await Order.aggregate([{ $match: successfulOrderMatch }, { $group: { _id: "$service_name", count: { $sum: 1 }, revenue: { $sum: "$cost" } } }, { $sort: { count: -1 } }, { $limit: 6 }]);
      const otpBuyerMatch = period.key === "all" ? successfulOrderMatch : {
        $and: [successfulOrderMatch, { createdAt: { $gte: todayStart, $lt: periodEnd } }],
      };
      topOtpBuyers = await Order.aggregate([
        { $match: otpBuyerMatch },
        { $group: { _id: "$user_id", otp_orders: { $sum: 1 } } },
        { $sort: { otp_orders: -1, _id: 1 } }, { $limit: 10 },
        // Order.user_id is stored as a string while User._id is an ObjectId.
        { $lookup: { from: "users", let: { orderUserId: { $convert: { input: "$_id", to: "objectId", onError: null, onNull: null } } }, pipeline: [
          { $match: { $expr: { $eq: ["$_id", "$$orderUserId"] } } },
          { $project: { username: 1, display_name: 1, email: 1 } },
        ], as: "user" } },
        { $unwind: { path: "$user", preserveNullAndEmptyArrays: true } },
        { $project: { _id: 0, user_id: { $toString: "$_id" }, username: { $ifNull: ["$user.username", "Unknown user"] }, display_name: { $ifNull: ["$user.display_name", ""] }, email: { $ifNull: ["$user.email", ""] }, otp_orders: 1 } },
      ]);
      orderDistribution = await Order.aggregate([{ $project: { normalizedStatus: { $cond: [{ $eq: ["$status", "expired"] }, "cancelled", "$status"] } } }, { $group: { _id: "$normalizedStatus", count: { $sum: 1 } } }]);
    }

    const totalOrders = orderDistribution.reduce((sum, row) => sum + row.count, 0);
    const activeOrders = orderDistribution.find(row => row._id === "active")?.count ?? 0;
    const successfulOrders = Number(metrics.successfulOrders ?? orderDistribution.find(row => row._id === "completed")?.count ?? 0);
    // Orders currently store the customer charge (`cost`), but not the
    // provider's acquisition cost. Until that field exists, dashboard profit
    // uses successful gross revenue and is labelled accordingly in the UI.
    const selectedRevenue = Number(metrics.todayRevenue || 0);
    const selectedSuccessfulOrders = Number(metrics.periodSuccessfulOrders || 0);
    let periodMinutes = period.start
      ? Math.max(1, (Math.min(now.getTime(), period.end.getTime()) - period.start.getTime()) / 60000)
      : 1;
    if (period.key === "all") {
      // Avoid an expensive unbounded scan: createdAt is indexed and this is a
      // single earliest-row lookup. Older test/database adapters may not expose
      // findOne; the one-minute fallback keeps the response valid there.
      try {
        let first = null;
        if (DB_TYPE === "mysql" && typeof Order.findOne === "function") {
          first = await Order.findOne({ where: mysqlOrderSuccessFilter(require("sequelize").Op), attributes: ["createdAt"], order: [["createdAt", "ASC"]], raw: true });
        } else if (DB_TYPE !== "mysql" && typeof Order.findOne === "function") {
          first = await Order.findOne(mongoOrderSuccessFilter()).sort({ createdAt: 1 }).select("createdAt").lean();
        }
        const firstAt = first?.createdAt ? new Date(first.createdAt).getTime() : 0;
        if (Number.isFinite(firstAt) && firstAt > 0) periodMinutes = Math.max(1, (now.getTime() - firstAt) / 60000);
      } catch (_) {}
    }
    const averageRevenuePerOrder = selectedSuccessfulOrders > 0 ? selectedRevenue / selectedSuccessfulOrders : 0;
    const revenuePerMinute = selectedRevenue / periodMinutes;
    return {
      period: { ...period, orders: metrics.periodOrders || 0, successfulOrders: metrics.periodSuccessfulOrders || 0, activeOrders: metrics.periodActiveOrders || 0, revenue: selectedRevenue, deposits: metrics.todayDeposits || 0, users: metrics.periodUsers, averageRevenuePerOrder, revenuePerMinute, successRate: (metrics.periodOrders || 0) ? (metrics.periodSuccessfulOrders || 0) / metrics.periodOrders : 0 },
      metrics: { ...metrics, totalOrders, activeOrders, successfulOrders, averageRevenuePerOrder, revenuePerMinute, successRate: totalOrders ? successfulOrders / totalOrders : 0 },
      graphs,
      topServices,
      topOtpBuyers,
      orderDistribution
    };
}

router.get("/analytics", async (req, res) => {
  try {
    const now = new Date();

    const period = resolveAnalyticsPeriod(req.query, now);
    const snapshotKey = JSON.stringify([period.key, period.start, period.end, period.timezone]);
    const cached = analyticsSnapshots.get(snapshotKey);
    if (cached && cached.expiresAt > now.getTime()) return res.json(cached.data);
    if (pendingAnalytics.has(snapshotKey)) return res.json(await pendingAnalytics.get(snapshotKey));
    const pending = buildAnalyticsSnapshot(period, now);
    pendingAnalytics.set(snapshotKey, pending);
    try {
      const data = await pending;
      if (analyticsSnapshots.size >= 32) analyticsSnapshots.delete(analyticsSnapshots.keys().next().value);
      analyticsSnapshots.set(snapshotKey, { data, expiresAt: Date.now() + 10000 });
      res.json(data);
    } finally {
      pendingAnalytics.delete(snapshotKey);
    }
  } catch (err) { 
    console.error("Analytics Error:", err);
    if (/^Invalid analytics date$/.test(err.message)) return res.status(400).json({ error: err.message });
    res.status(500).json({ error: "Server error" }); 
  }
});

/* ─── USERS ────────────────────────────────────────────────────── */
router.get("/users/:id/failures", async (req, res) => {
  res.setHeader("Cache-Control", "private, no-store");
  try {
    const user = await User.findById(req.params.id).select("_id");
    if (!user) return res.status(404).json({ error: "User not found" });
    const { failureBreakdown } = require("../utils/adminUserDiagnostics");
    return res.json(await failureBreakdown({ ProviderApiFailure, userId: req.params.id, query: req.query }));
  } catch (error) {
    if (/^Invalid /.test(error.message)) return res.status(400).json({ error: error.message });
    console.error("[Admin user failures]", error.code || error.name);
    return res.status(500).json({ error: "Unable to load user number failures" });
  }
});

router.get("/users/:id/failures.csv", async (req, res) => {
  res.setHeader("Cache-Control", "private, no-store");
  try {
    const user = await User.findById(req.params.id).select("_id");
    if (!user) return res.status(404).json({ error: "User not found" });
    const { streamFailureCsv } = require("../utils/adminUserDiagnostics");
    return await streamFailureCsv({ ProviderApiFailure, userId: req.params.id, query: req.query, res });
  } catch (error) {
    if (!res.headersSent && /^Invalid /.test(error.message)) return res.status(400).json({ error: error.message });
    if (!res.headersSent) {
      console.error("[Admin user failure CSV]", error.code || error.name);
      return res.status(500).json({ error: "Unable to export user number failures" });
    }
    return res.end();
  }
});

router.get("/users/:id/orders.csv", async (req, res) => {
  res.setHeader("Cache-Control", "private, no-store");
  try {
    const user = await User.findById(req.params.id).select("_id");
    if (!user) return res.status(404).json({ error: "User not found" });
    const { streamOrdersCsv } = require("../utils/adminUserDiagnostics");
    return await streamOrdersCsv({ Order, userId: req.params.id, query: req.query, res });
  } catch (error) {
    if (!res.headersSent && /^Invalid /.test(error.message)) return res.status(400).json({ error: error.message });
    if (!res.headersSent) {
      console.error("[Admin user order CSV]", error.code || error.name);
      return res.status(500).json({ error: "Unable to export user orders" });
    }
    return res.end();
  }
});

router.get("/revenue-breakdown", async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  try {
    const { getRevenueBreakdown } = require("../utils/adminRevenueBreakdown");
    return res.json(await getRevenueBreakdown(req.query));
  } catch (error) {
    if (/^Invalid (analytics date|revenue pagination)$/.test(error.message)) {
      return res.status(400).json({ error: error.message });
    }
    console.error("[Revenue breakdown]", error.code || error.name);
    return res.status(500).json({ error: "Could not load revenue breakdown" });
  }
});

router.get("/users", async (req, res) => {
  try {
    const { q, page = 1, limit = 30, banned } = req.query;
    const filter = {};
    
    if (q) {
      if (DB_TYPE === "mysql") {
        const { Op } = require("sequelize");
        filter[Op.or] = [
          { username:     { [Op.like]: `%${q}%` } },
          { email:        { [Op.like]: `%${q}%` } },
          { display_name: { [Op.like]: `%${q}%` } }
        ];
        if (q.match(/^\d+$/)) filter[Op.or].push({ id: q });
      } else {
        const orClauses = [
          { username:     new RegExp(q, "i") },
          { email:        new RegExp(q, "i") },
          { display_name: new RegExp(q, "i") },
        ];
        if (mongoose.Types.ObjectId.isValid(q)) {
          orClauses.push({ _id: new mongoose.Types.ObjectId(q) });
        }
        filter.$or = orClauses;
      }
    }
    if (banned !== undefined) filter.is_banned = banned === "true";

    const total = await User.countDocuments(filter);
    const users = await User.find(filter)
      .select("-password_hash")
      .sort({ createdAt: -1 })
      .skip((page - 1) * limit)
      .limit(parseInt(limit))
      .lean();

    // Count active orders only for the current page, in one grouped query.
    // This keeps the admin list bounded instead of issuing one query per user.
    const userIds = users.map(user => String(user._id || user.id)).filter(Boolean);
    let activeOrderCounts = new Map();
    if (userIds.length) {
      let activeOrderRows;
      if (DB_TYPE === "mysql") {
        const { Op, fn, col } = require("sequelize");
        activeOrderRows = await Order.findAll({
          attributes: ["user_id", [fn("COUNT", col("id")), "active_orders"]],
          where: { status: "active", user_id: { [Op.in]: userIds } },
          group: ["user_id"], raw: true,
        });
      } else {
        activeOrderRows = await Order.aggregate([
          { $match: { status: "active", user_id: { $in: userIds } } },
          { $group: { _id: "$user_id", active_orders: { $sum: 1 } } },
        ]);
      }
      activeOrderCounts = new Map(activeOrderRows.map(row => [String(row.user_id ?? row._id), Number(row.active_orders || 0)]));
    }
    
    // Ensure _id consistency
    users.forEach(u => {
      u._id = u._id?.toString() || u.id;
      u.active_orders = activeOrderCounts.get(String(u._id)) || 0;
    });

    res.json({ users, total, page: parseInt(page), pages: Math.ceil(total / limit) });
  } catch (err) { 
    console.error("ADMIN_ROUTE_ERROR:", err);
    res.status(500).json({ error: "Server error" }); 
  }
});

router.post("/users", async (req, res) => {
  try {
    const { username, email, password, is_admin } = req.body;
    if (!username || !email || !password) return res.status(400).json({ error: "Username, email and password are required" });

    // Check if user exists
    let existing;
    if (DB_TYPE === "mysql") {
      const { Op } = require("sequelize");
      existing = await User.findOne({ where: { [Op.or]: [{ email }, { username }] } });
    } else {
      existing = await User.findOne({ $or: [{ email }, { username }] });
    }
    if (existing) return res.status(400).json({ error: "Email or username already in use" });

    // Hash password
    const password_hash = await require("bcryptjs").hash(password, 12);
    const { nanoid } = require("nanoid");
    const referral_code = Math.random().toString(36).substring(2, 10).toUpperCase();

    const user = await User.create({
      username,
      email,
      password_hash,
      display_name: username,
      is_admin: !!is_admin,
      api_key: nanoid(32),
      referral_code,
      balance: 0,
      total_spent: 0,
      avatar_color: '#' + Math.floor(Math.random()*16777215).toString(16)
    });

    res.status(201).json({ user: { id: user._id || user.id, username: user.username, email: user.email } });
  } catch (err) {
    console.error("ADMIN_USER_CREATE_ERROR:", err);
    res.status(500).json({ error: "Failed to create user: " + err.message });
  }
});

// History endpoints return only one six-row page; summaries stay in the database.
router.get("/users/:id/:history(transactions|orders)", async (req, res) => {
  try {
    const user = await User.findById(req.params.id).select("_id");
    if (!user) return res.status(404).json({ error: "User not found" });
    const period = userDetails.userPeriod(req.query);
    const kind = req.params.history;
    const page = await userDetails.historyPage(kind === "orders" ? Order : Transaction,
      userDetails.userScope(req.params.id, period), req.query, kind);
    res.json(page);
  } catch (err) {
    if (err.message.startsWith("Invalid ")) return res.status(400).json({ error: err.message });
    console.error("ADMIN_USER_HISTORY_ERROR:", err);
    res.status(500).json({ error: "Unable to load user history" });
  }
});

router.get("/users/:id", async (req, res) => {
  try {
    const userId = req.params.id;
    const period = userDetails.userPeriod(req.query);
    const user = await User.findById(userId).select("-password_hash");
    if (!user) return res.status(404).json({ error: "User not found" });
    const userObj = user.toObject ? user.toObject() : (user.toJSON ? user.toJSON() : user);
    if (userObj._id) userObj._id = userObj._id.toString();
    const scope = userDetails.userScope(userId, period);
    const [orders, transactions, summary] = await Promise.all([
      userDetails.historyPage(Order, scope, {}, "orders"),
      userDetails.historyPage(Transaction, scope, { tab: req.query.tab }),
      userDetails.userSummary({ Order, Transaction, DB_TYPE }, scope),
    ]);
    const { items: orderItems, ...ordersPagination } = orders;
    const { items: transactionItems, ...transactionsPagination } = transactions;
    res.json({ user: userObj, period, ...summary,
      recent_orders: orderItems, orders_pagination: ordersPagination,
      recent_transactions: transactionItems, transactions_pagination: transactionsPagination,
    });
  } catch (err) {
    if (err.message.startsWith("Invalid ")) return res.status(400).json({ error: err.message });
    console.error("ADMIN_USER_DETAILS_ERROR:", err);
    res.status(500).json({ error: "Unable to load user details" });
  }
});

router.patch("/users/:id", async (req, res) => {
  try {
    const { balance, is_banned, notes, is_admin } = req.body;
    let user = await User.findById(req.params.id);
    if (!user) return res.status(404).json({ error: "User not found" });

    // Protect Super Admin from demotion/ban
    const superAdminEmails = (process.env.ADMIN_EMAILS || "").toLowerCase().split(",").map(e => e.trim());
    const isSuperAdmin = superAdminEmails.includes(user.email.toLowerCase());

    if (isSuperAdmin) {
      if (is_admin === false) {
        return res.status(403).json({ error: "Security Restriction: Super Admin privileges cannot be revoked." });
      }
      if (is_banned === true) {
        return res.status(403).json({ error: "Security Restriction: Super Admin account cannot be banned." });
      }
    }

    if (balance !== undefined) {
      const value = require("../utils/money").money(balance);
      if (value < 0) return res.status(400).json({ error: "Balance cannot be negative" });
    }
    if (is_banned !== undefined) user.is_banned = is_banned;
    if (is_admin  !== undefined) user.is_admin  = is_admin;
    if (notes     !== undefined) user.notes     = notes;
    
    if (req.body.discounts !== undefined) {
      if (!Array.isArray(req.body.discounts) || req.body.discounts.some(d => !d ||
          !Number.isFinite(Number(d.percentage)) || Number(d.percentage) < 0 || Number(d.percentage) >= 100)) {
        return res.status(400).json({ error: "Discount percentages must be between 0 and less than 100" });
      }
      if (process.env.DB_TYPE === "mysql") {
        user.discounts = JSON.stringify(req.body.discounts);
      } else {
        user.discounts = req.body.discounts;
        if (typeof user.markModified === 'function') {
          user.markModified('discounts');
        }
      }
      console.log(`[Admin] Updated discounts for user ${user._id}:`, req.body.discounts);
      
      // We will emit and clear cache AFTER saving
      req._pendingDiscountUpdate = true;
    }

    if (req.body.password) {
      const bcrypt = require("bcryptjs");
      user.password_hash = await bcrypt.hash(req.body.password, 10);
    }

    await user.save();
    if (balance !== undefined) {
      await wallet.setBalance(req.params.id, balance);
      user = await User.findById(req.params.id);
      emitToUser(String(req.params.id), "balance", { balance: user.balance });
    }


    if (req._pendingDiscountUpdate) {
      const { clearCache } = require("../utils/apiCache");
      clearCache("services"); 
      const { emitToUser } = require("../utils/realtimeEmitter");
      emitToUser(user._id.toString(), "price_update", { msg: "Your personalized pricing has been updated!" });
    }

    res.json({ user });
  } catch (err) { 
    console.error("ADMIN_ROUTE_ERROR:", err);
    res.status(500).json({ error: "Server error" }); 
  }
});

router.post("/users/:id/login-as", async (req, res) => {
  try {
    let user = await User.findById(req.params.id);
    if (!user) return res.status(404).json({ error: "User not found" });
    
    const { createToken } = require("../middleware/auth");
    const token = createToken(user._id.toString(), user.is_admin);
    const publicUser = {
      id: user._id, username: user.username, email: user.email, display_name: user.display_name || user.username,
      avatar_color: user.avatar_color, balance: user.balance, is_admin: user.is_admin,
      total_spent: user.total_spent, total_orders: user.total_orders, created_at: user.createdAt
    };
    
    res.json({ token, user: publicUser });
  } catch (err) { 
    console.error("ADMIN_ROUTE_ERROR:", err);
    res.status(500).json({ error: "Server error" }); 
  }
});

/* ─── ORDERS ───────────────────────────────────────────────────── */
router.get("/orders", async (req, res) => {
  try {
    const { status, page = 1, limit = 30, user_id, q } = req.query;
    const filter = {};
    if (q) {
      if (typeof q !== "string") return res.status(400).json({ error: "Invalid order search" });
      const search = q.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const orClauses = [
        { order_id: { $regex: search, $options: "i" } },
        { external_order_id: { $regex: search, $options: "i" } },
        { provider_order_id: { $regex: search, $options: "i" } },
        { phone: { $regex: search, $options: "i" } },
        { service_name: { $regex: search, $options: "i" } }
      ];
      if (mongoose.Types.ObjectId.isValid(q)) orClauses.push({ user_id: q });
      filter.$or = orClauses;
    }

    if (status && status !== "all") {
      if (status === "cancelled") {
        filter.status = { $in: ["cancelled", "expired"] };
      } else {
        filter.status = status;
      }
    }
    if (user_id) filter.user_id = user_id;

    const total  = await Order.countDocuments(filter);
    const orders = await Order.find(filter)
      .sort({ createdAt: -1 })
      .skip((page - 1) * limit)
      .limit(parseInt(limit))
      .lean();
    
    // 2. Fetch User Names (Manual Join)
    const userIds = [...new Set(orders.map(o => o.user_id).filter(id => !!id))];
    const users = await User.find({ 
      $or: [
        { _id: { $in: userIds.filter(id => mongoose.Types.ObjectId.isValid(id)) } },
        { id: { $in: userIds } } // For potential MySQL compatibility
      ]
    }, "username display_name email").lean();

    const userMap = new Map();
    users.forEach(u => {
      userMap.set(u._id?.toString(), u);
      userMap.set(String(u.id), u);
    });
    
    orders.forEach(o => {
      const u = userMap.get(o.user_id?.toString());
      o.user_name = u ? (u.display_name || u.username) : "Unknown User";
      o.user_email = u ? u.email : "";
    });

    res.json({ orders, total, page: parseInt(page), pages: Math.ceil(total / limit) });
  } catch (err) { 
    console.error("ADMIN_ROUTE_ERROR:", err);
    res.status(500).json({ error: "Server error" }); 
  }
});

router.patch("/orders/:id", async (req, res) => {
  const { withTransaction } = require("../utils/db");
  let refundBalance;
  try {
    const { status, otp } = req.body;
    const allowedStatuses = ["active", "completed", "refunded", "cancelled", "expired"];
    if (status !== undefined && !allowedStatuses.includes(status)) {
      return res.status(400).json({ error: "Invalid order status" });
    }
    if (otp !== undefined && (typeof otp !== "string" || otp.length > 2000)) {
      return res.status(400).json({ error: "Invalid OTP value" });
    }

    if (!otp && status && ["cancelled", "expired", "refunded"].includes(status)) {
      const candidate = await Order.findOne({ order_id: req.params.id });
      if (!candidate) return res.status(404).json({ error: "Order not found" });
      if (candidate.status === "active" && !wallet.hasOtp(candidate)) {
        const { getEarlyCancel } = require("../utils/earlyCancel");
        const earlyCancel = getEarlyCancel(candidate);
        if (earlyCancel) {
          return res.status(409).json({ error: "Cancellation is not available yet.", code: earlyCancel.code, retry_at: earlyCancel.retry_at, retry_after_seconds: earlyCancel.retry_after_seconds });
        }
        let providerServer = null;
        if (candidate.server_id && typeof Server.findById === "function") {
          try { providerServer = await Server.findById(candidate.server_id); } catch (_) {}
        }
        if (!providerServer) providerServer = await Server.findOne({ name: candidate.server_name });
        if (!providerServer?.api_cancel_url || !providerOrderId(candidate)) {
          return res.status(409).json({ error: "Configure the provider cancellation endpoint before refunding this order." });
        }
        const cancellation = await require("../utils/providerApi").cancelOrder(providerServer,
          providerOrderId(candidate), { requireConfirmation: true, allowMissing: true });
        if (cancellation?.otp) {
          await require("../utils/orderSms").recordOrderSms(candidate, cancellation.otp, { complete: true });
          return res.status(409).json({ error: "The provider returned an OTP. The order was completed without a refund." });
        }
        if (!cancellation?.success) return res.status(409).json({ error: "Provider cancellation could not be confirmed; no refund was issued." });
      }
    }

    const order = await withTransaction(async session => {
      refundBalance = undefined;
      const queryOptions = DB_TYPE === "mysql" ? { transaction: session, lock: true } : { session };
      const current = await Order.findOne({ order_id: req.params.id }, null, queryOptions);
      if (!current) return null;
      const terminalStatuses = ["refunded", "cancelled", "expired"];
      if (status && !terminalStatuses.includes(status) && terminalStatuses.includes(current.status)) throw new Error("ORDER_ALREADY_REFUNDED");
      if (status === "active" && (terminalStatuses.includes(current.status) || current.rebuy_cancelled || current.rebuy_order_id)) throw new Error("ORDER_ALREADY_REFUNDED");
      if (otp && terminalStatuses.includes(current.status)) throw new Error("ORDER_ALREADY_REFUNDED");
      if (status && terminalStatuses.includes(status)) {
        if (otp || wallet.hasOtp(current)) throw new Error("ORDER_NOT_REFUNDABLE");
        if (terminalStatuses.includes(current.status)) return current;
        const result = await wallet.refundOrder(current._id, status, `Admin ${status} order ${current.order_id}`, session);
        if (!result.refunded) throw new Error("ORDER_NOT_REFUNDABLE");
        refundBalance = result.newBalance;
        return result.order;
      }
      if (status) {
        current.status = status;
        if (status === "completed") current.refund_issued = true;
      }
      if (otp && otp !== current.otp) {
        current.otp = otp;
        current.all_otps = [...new Set([...(current.all_otps || []), otp])];
        current.refund_issued = true;
      }
      await current.save(queryOptions);
      return current;
    });
    if (!order) return res.status(404).json({ error: "Order not found" });
    if (refundBalance !== undefined) emitToUser(String(order.user_id), "balance", { balance: refundBalance });
    emitToUser(String(order.user_id), "order", { orderId: order.order_id, status: order.status, otp: order.otp, all_otps: order.all_otps });
    res.json({ order });
  } catch (err) { 
    console.error("Admin order update error:", err);
    if (err.message === "ORDER_NOT_REFUNDABLE") return res.status(409).json({ error: "An order with a received OTP cannot be refunded" });
    if (err.message === "ORDER_ALREADY_REFUNDED") return res.status(409).json({ error: "This order has already been refunded" });
    if (["PURCHASE_DEBIT_UNVERIFIED", "PURCHASE_LEDGER_MISSING", "PURCHASE_LEDGER_AMBIGUOUS", "ORDER_COST_MISMATCH", "REFUND_EXCEEDS_ORDER_COST"].includes(err.message)) return res.status(409).json({ error: "The original charge needs review before this order can be refunded" });
    if (err.message === "USER_NOT_FOUND") return res.status(404).json({ error: "Order owner not found" });
    res.status(500).json({ error: "Server error" }); 
  }
});

/* ─── SERVICES ─────────────────────────────────────────────────── */
router.get("/services", async (req, res) => {
  try {
    // Automatically cleanup services with no server or no country mapped
    try {
      if (DB_TYPE === "mysql") {
        const { Op } = require("sequelize");
        await Service.destroy({ where: { server_id: null } });
        const serverIds = (await Server.findAll({ attributes: ['id'] })).map(s => s.id);
        await Service.destroy({ where: { server_id: { [Op.notIn]: serverIds } } });
      } else {
        // 1. No server_id
        await Service.deleteMany({ $or: [{ server_id: null }, { server_id: { $exists: false } }] });
        // 2. Non-existent server
        const servers = await Server.find({}, { _id: 1, country_id: 1 });
        const validServerIds = servers.filter(s => s.country_id).map(s => s._id);
        await Service.deleteMany({ server_id: { $nin: validServerIds } });
      }
    } catch (cleanupErr) {
      console.warn("[Admin/Cleanup] Silent failure:", cleanupErr.message);
    }

    const { server_id, min_price, max_price, auto_added, name } = req.query;
    const filter = {};
    if (name) filter.name = { $regex: name, $options: "i" };
    if (server_id) filter.server_id = server_id;
    if (min_price || max_price) {
      filter.price = {};
      if (min_price) filter.price.$gte = parseFloat(min_price);
      if (max_price) filter.price.$lte = parseFloat(max_price);
    }
    if (auto_added === "true") filter.is_auto = true;
    else if (auto_added === "false") filter.is_auto = false;

    const services = await Service.find(filter)
      .sort({ name: 1 })
      .populate({
        path: "server_id",
        select: "name country_id",
        populate: { path: "country_id", select: "name" }
      })
      .lean();
      
    return res.json(services);
  } catch (err) {
    console.error("[Admin/Services] Fetch Error:", err);
    res.status(500).json({ error: "Server error" });
  }
});

router.post("/services", upload.single("logo"), async (req, res) => {
  try {
    let { server_id, name, service_code, price, is_active, icon_color } = req.body;
    name = formatServiceName(name);
    if (!server_id) return res.status(400).json({ error: "Server selection is required" });
    
    let server;
    if (DB_TYPE === "mysql") {
      server = await Server.findByPk(server_id);
      if (server) {
        const country = await Country.findByPk(server.country_id);
        server.country_code = country ? country.code : "IN";
      }
    } else {
      server = await Server.findById(server_id).populate("country_id", "code");
      if (server && server.country_id) server.country_code = server.country_id.code;
    }

    if (!server) return res.status(404).json({ error: "Server not found" });
    
    // Check for existing service on this server with same code or name
    const existing = await Service.findOne({
      server_id,
      $or: [
        { service_code: service_code },
        { name: { $regex: new RegExp(`^${name}$`, "i") } }
      ]
    });
    if (existing) {
       return res.status(400).json({ error: `Service already exists on this server (Code/Name match)` });
    }

    let logo_url = "";
    if (req.file) logo_url = "/uploads/" + req.file.filename;

    const serviceData = {
      name,
      server_id,
      service_code,
      country_code: server.country_code || "IN",
      price: parseFloat(price),
      is_active: String(is_active) === "true",
      image_url: logo_url,
      icon_color: icon_color || "#3b82f6",
      check_interval: parseInt(req.body.check_interval) || 3,
      is_trending: String(req.body.is_trending) === "true",
      is_auto: false
    };

    const service = await Service.create(serviceData);
    clearCache("services");
    require("../utils/telegramNotifications").notifyServiceAdded(service, serviceAlertContext(req, server))
      .catch(error => console.error("[Telegram service notification] Failed:", error.name || "Error"));
    res.status(201).json(service);
  } catch (err) { 
    console.error("[Admin/Services] Create Error:", err.message);
    res.status(400).json({ error: err.message }); 
  }
});

router.put("/services/:id", upload.single("logo"), async (req, res) => {
  try {
    let { server_id, name, service_code, price, is_active, icon_color } = req.body;
    if (name) name = formatServiceName(name);
    const service = await Service.findById(req.params.id);
    if (!service) return res.status(404).json({ error: "Service not found" });

    const previousPrice = service.price;
    let notificationServer;

    // Duplicate check for updates
    const checkServer = server_id || service.server_id;
    const checkName = name || service.name;
    const checkCode = service_code || service.service_code;

    const existing = await Service.findOne({
      _id: { $ne: req.params.id },
      server_id: checkServer,
      $or: [
        { service_code: checkCode },
        { name: { $regex: new RegExp(`^${checkName}$`, "i") } }
      ]
    });
    if (existing) {
      return res.status(400).json({ error: "Another service with same Name/Code exists on this server" });
    }

    if (server_id) {
       let server;
       if (DB_TYPE === "mysql") {
         server = await Server.findByPk(server_id);
         if (server) {
           const country = await Country.findByPk(server.country_id);
           service.country_code = country ? country.code : service.country_code;
         }
       } else {
         server = await Server.findById(server_id).populate("country_id", "code");
         if (server && server.country_id) service.country_code = server.country_id.code;
       }
        notificationServer = server;
        service.server_id = server_id;
     }

    if (name) service.name = name;
    if (service_code) service.service_code = service_code;
    if (price !== undefined) service.price = parseFloat(price);
    if (is_active !== undefined) service.is_active = String(is_active) === "true";
    if (req.body.is_trending !== undefined) service.is_trending = String(req.body.is_trending) === "true";
    if (icon_color !== undefined) service.icon_color = icon_color;
    if (req.body.check_interval !== undefined) service.check_interval = parseInt(req.body.check_interval) || 3;
    
    // Once manually edited, it's no longer 'auto'
    service.is_auto = false;

    if (req.file) {
      console.log("[Admin/Services] New logo for", service.name, ":", req.file.filename);
      if (service.image_url && service.image_url.startsWith("/uploads/")) {
        const oldFile = path.basename(service.image_url);
        const oldPath = path.join(__dirname, "../public/uploads", oldFile);
        try { if (fs.existsSync(oldPath)) fs.unlinkSync(oldPath); } catch(e) {}
      }
      service.image_url = "/uploads/" + req.file.filename;
    }

    await service.save();
    clearCache("services");
    if (price !== undefined && Number(previousPrice) !== Number(service.price)) {
      require("../utils/telegramNotifications").notifyServicePriceUpdated(service, previousPrice, serviceAlertContext(req, notificationServer))
        .catch(error => console.error("[Telegram price notification] Failed:", error.name || "Error"));
    }
    res.json(service);
  } catch (err) { 
    console.error("[Admin/Services] Update Error:", err.message);
    res.status(400).json({ error: err.message }); 
  }
});

router.patch("/services/:id/trending", async (req, res) => {
  try {
    const service = await Service.findById(req.params.id);
    if (!service) return res.status(404).json({ error: "Service not found" });
    service.is_trending = String(req.body.is_trending) === "true";
    await service.save();
    clearCache("services");
    res.json(service);
  } catch (err) {
    console.error("[Admin/Services] Trending Toggle Error:", err.message);
    res.status(400).json({ error: err.message });
  }
});

router.delete("/services/:id", async (req, res) => {
  await Service.findByIdAndDelete(req.params.id);
  clearCache("services");
  res.json({ ok: true });
});

router.delete("/services/bulk/:server_id", async (req, res) => {
  try {
    const { server_id } = req.params;
    const { min, max, is_auto, auto_only } = req.query;
    let deletedCount = 0;
    
    if (DB_TYPE === "mysql") {
      const { Op } = require("sequelize");
      const where = { server_id: server_id };
      if (min || max) {
        where.price = {};
        if (min) where.price[Op.gte] = parseFloat(min);
        if (max) where.price[Op.lte] = parseFloat(max);
      }
      if (is_auto === "true" || auto_only === "true") where.is_auto = 1;
      else if (is_auto === "false") where.is_auto = 0;
      
      deletedCount = await Service.destroy({ where });
    } else {
      const filter = { server_id };
      if (min || max) {
        filter.price = {};
        if (min) filter.price.$gte = parseFloat(min);
        if (max) filter.price.$lte = parseFloat(max);
      }
      if (is_auto === "true" || auto_only === "true") filter.is_auto = true;
      else if (is_auto === "false") filter.is_auto = false;
      const result = await Service.deleteMany(filter);
      deletedCount = result.deletedCount;
    }
    clearCache("services");
    res.json({ ok: true, deletedCount });
  } catch (err) {
    console.error("[Admin/Services] Bulk Delete Error:", err.message);
    res.status(500).json({ error: "Failed to bulk delete services: " + err.message });
  }
});

/* ─── COUNTRIES ────────────────────────────────────────────────── */
router.get("/countries", async (_, res) => {
  try {
    const countries = await Country.find().sort({ sort_order: 1, name: 1 });
    res.json(countries);
  } catch (err) { 
    console.error("ADMIN_ROUTE_ERROR:", err);
    res.status(500).json({ error: "Server error" }); 
  }
});

router.post("/countries", async (req, res) => {
  try {
    const { code, name, flag, is_active, sort_order } = req.body;
    if (!code || !name) return res.status(400).json({ error: "Code and name are required" });
    const country = await Country.create({ code, name, flag, is_active, sort_order });
    clearCache("countries");
    res.status(201).json(country);
  } catch (err) { res.status(400).json({ error: err.message }); }
});

router.put("/countries/:id", async (req, res) => {
  try {
    const country = await Country.findByIdAndUpdate(req.params.id, req.body, { new: true });
    if (!country) return res.status(404).json({ error: "Country not found" });
    clearCache("countries");
    res.json(country);
  } catch (err) { res.status(400).json({ error: err.message }); }
});

router.delete("/countries/:id", async (req, res) => {
  try {
    const serversUsing = await Server.countDocuments({ country_id: req.params.id });
    if (serversUsing > 0) {
      return res.status(400).json({ error: `Cannot delete: ${serversUsing} server(s) use this country` });
    }
    await Country.findByIdAndDelete(req.params.id);
    clearCache("countries");
    res.json({ ok: true });
  } catch (err) { 
    console.error("ADMIN_ROUTE_ERROR:", err);
    res.status(500).json({ error: "Server error" }); 
  }
});

/* ─── SERVERS ──────────────────────────────────────────────────── */
function getRandomColor(index) {
  // Use golden angle for better distribution of hues
  const hue = (index * 137.508) % 360;
  // Convert HSL to HEX
  const h = hue / 360;
  const s = 0.7; // Saturation
  const l = 0.5; // Lightness
  
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
  const p = 2 * l - q;
  
  const f = (t) => {
    t = t < 0 ? t + 1 : (t > 1 ? t - 1 : t);
    if (t < 1/6) return p + (q - p) * 6 * t;
    if (t < 1/2) return q;
    if (t < 2/3) return p + (q - p) * (2/3 - t) * 6;
    return p;
  };
  
  const r = Math.round(f(h + 1/3) * 255);
  const g = Math.round(f(h) * 255);
  const b = Math.round(f(h - 1/3) * 255);
  
  return '#' + ((1 << 24) + (r << 16) + (g << 8) + b).toString(16).slice(1);
}


async function processAutoAddServices(server, body, notificationContext = {}) {

  const fs = require('fs');
  const path = require('path');
  const Country = require("../models/Country");
  const Service = require("../models/Service");

  let servicesData = [];
  let countryCode = body.provider_country_code || "IN";

  if (!body.provider_country_code && server.country_id) {
    const country = await Country.findById(server.country_id);
    if (country) countryCode = country.code;
  }

  const extraProfit = parseFloat(body.extra_profit || 0);

  if (body.service_source === "url" && body.services_url) {
    try {
      const fetchUrl = body.services_url.replace("$country", countryCode);
      console.log(`[Admin/Servers] Fetching services from: ${fetchUrl}`);
      const response = await fetch(fetchUrl);
      if (!response.ok) throw new Error(`Remote URL returned status ${response.status}`);
      
      let remoteData;
      const text = await response.text();
      try {
        remoteData = JSON.parse(text);
      } catch (e) {
        throw new Error(`Provider returned non-JSON response: "${text.substring(0, 50)}${text.length > 50 ? '...' : ''}"`);
      }

      if (!remoteData || typeof remoteData !== 'object') {
         throw new Error("Invalid remote service data format. Expected an object.");
      }
      
      // Determine server index for naming
      const allServers = await require("../models/Server").find().sort({ createdAt: 1 });
      const sIndex = allServers.findIndex(s => s._id.toString() === (server._id || server.id).toString()) + 1;
      const displayIndex = sIndex > 0 ? sIndex : (allServers.length + 1);
 
      // Save raw to server-specific JSON file
      const uploadsDir = path.join(__dirname, "../public/uploads");
      if (!fs.existsSync(uploadsDir)) fs.mkdirSync(uploadsDir, { recursive: true });
      const customJsonPath = path.join(uploadsDir, `custom_services${displayIndex}.json`);
      fs.writeFileSync(customJsonPath, JSON.stringify(remoteData, null, 2));
 
      let idx = 0;
      // 1. Check for standard protocol format: {"country": {"service": {"cost": ...}, ...}}
      if (remoteData[countryCode] && typeof remoteData[countryCode] === 'object' && !Array.isArray(remoteData[countryCode])) {
          const services = remoteData[countryCode];
          for (const serviceCode in services) {
              const data = services[serviceCode];
              servicesData.push({
                  name: serviceCode.toUpperCase(), // Best guess at name
                  code: serviceCode,
                  price: parseFloat(data.cost || data.price) || 5.0,
                  color: getRandomColor(idx++)
              });
          }
      } 
      // 2. Check for the custom format: {"ServiceName": [{"service_code":"...", "price":"..."}, ...]}
      else {
          for (const name in remoteData) {
            const list = remoteData[name];
            if (Array.isArray(list) && list.length > 0) {
              const item = list[0];
              servicesData.push({
                name: name,
                code: item.service_code || item.code,
                price: parseFloat(item.price || item.cost) || 5.0,
                color: getRandomColor(idx++)
              });
            }
          }
      }
 
      if (servicesData.length === 0) {
        throw new Error("No valid services found for this country in the remote response.");
      }

      // Save the formatted JSON too
      const formattedJsonPath = path.join(uploadsDir, `formatted_services${displayIndex}.json`);
      fs.writeFileSync(formattedJsonPath, JSON.stringify(servicesData, null, 2));
      console.log(`[Admin/Servers] Saved formatted services to: ${formattedJsonPath}`);


    } catch (err) {
      console.error("[Admin/Servers] Remote URL Error:", err.message);
      throw new Error("Wrong remote URL or invalid response format: " + err.message);
    }


    // Merge local services if requested
    if (body.include_local_services) {
      const localPath = path.join(__dirname, "../services.json");
      if (fs.existsSync(localPath)) {
        console.log(`[Admin/Servers] Merging local services.json for server: ${server.id || server._id}`);
        const localData = JSON.parse(fs.readFileSync(localPath, 'utf-8'));
        servicesData = [...servicesData, ...localData];
      }
    }
  } else {

    // Default to services.json
    const servicesPath = path.join(__dirname, "../services.json");
    if (fs.existsSync(servicesPath)) {
      servicesData = JSON.parse(fs.readFileSync(servicesPath, 'utf-8'));
    }
  }

  if (servicesData.length > 0) {
    const sFindQuery = { server_id: server.id || server._id };
    const existingServices = await Service.find(sFindQuery);
    const existingCodes = new Set(existingServices.map(s => s.service_code));
    const existingNames = new Set(existingServices.map(s => s.name.toLowerCase()));

    const servicesToCreate = [];
    for (const item of servicesData) {
      const code = item.code || item.service_code;
      if (existingCodes.has(code) || existingNames.has(item.name.toLowerCase())) continue;
      existingCodes.add(code);
      existingNames.add(item.name.toLowerCase());

      servicesToCreate.push({
        name: formatServiceName(item.name),
        server_id: server.id || server._id,
        service_code: code,
        country_code: countryCode,
        price: (parseFloat(item.price) || 5.0) + extraProfit,
        is_active: true,
        icon_color: item.color || item.icon_color || "#3b82f6",
        is_auto: true
      });
    }

    if (servicesToCreate.length > 0) {
      console.log(`[Admin/Servers] Auto-adding ${servicesToCreate.length} for server: ${server.id || server._id}`);
      const createdServices = await Service.insertMany(servicesToCreate);
      for (const service of createdServices) {
        require("../utils/telegramNotifications").notifyServiceAdded(service, { ...notificationContext, serverName: server.name })
          .catch(error => console.error("[Telegram service notification] Failed:", error.name || "Error"));
      }
      console.log(`[Admin/Servers] Auto-added ${servicesToCreate.length} NEW services to server`);
      clearCache("services");
    }
  }
}

router.get("/servers", async (_, res) => res.json(await Server.find().sort({ name: 1 }).populate("country_id")));

router.post("/servers", async (req, res) => {
  try {
    if (req.body.country_id === "0" || !req.body.country_id) {
      return res.status(400).json({ error: "Please select a country" });
    }
    const serverData = { ...req.body };
    if (serverData.check_interval !== undefined && (!Number.isInteger(Number(serverData.check_interval)) || Number(serverData.check_interval) < 1 || Number(serverData.check_interval) > 60)) {
      return res.status(400).json({ error: "Polling interval must be a whole number from 1 to 60 seconds" });
    }
    serverData.otp_webhook_enabled = parseWebhookEnabled(req.body.otp_webhook_enabled);
    if (!String(serverData.otp_webhook_secret || "").trim()) serverData.otp_webhook_secret = randomBytes(32).toString("hex");
    const server = await Server.create(serverData);
    const persisted = await Server.findById(server._id || server.id);
    if (!persisted || isProviderWebhookEnabled(persisted) !== serverData.otp_webhook_enabled) {
      throw new Error("OTP delivery mode was not saved. Reload the server and try again.");
    }
    if (req.body.auto_add_services) await processAutoAddServices(server, req.body, serviceAlertContext(req, server));
    res.status(201).json(server);
  } catch (err) {
    let msg = err.message;
    if (msg.includes("country_id") && msg.includes("Cast to ObjectId failed")) {
      msg = "Please select a country";
    }
    res.status(400).json({ error: msg });
  }
});

router.put("/servers/:id", async (req, res) => {
  try { 
    if (req.body.country_id === "0" || !req.body.country_id) {
      return res.status(400).json({ error: "Please select a country" });
    }
    const serverFields = { ...req.body };
    if (serverFields.check_interval !== undefined && (!Number.isInteger(Number(serverFields.check_interval)) || Number(serverFields.check_interval) < 1 || Number(serverFields.check_interval) > 60)) {
      return res.status(400).json({ error: "Polling interval must be a whole number from 1 to 60 seconds" });
    }
    const existingServer = await Server.findById(req.params.id);
    if (!existingServer) return res.status(404).json({ error: "Server not found" });
    const webhookWasEnabled = isProviderWebhookEnabled(existingServer);
    serverFields.otp_webhook_enabled = req.body.otp_webhook_enabled === undefined
      ? webhookWasEnabled : parseWebhookEnabled(req.body.otp_webhook_enabled);
    if (!String(serverFields.otp_webhook_secret || "").trim()) {
      serverFields.otp_webhook_secret = existingServer.otp_webhook_secret || randomBytes(32).toString("hex");
    }
    const server = await Server.findByIdAndUpdate(req.params.id, serverFields, { new: true }); 
    const persisted = await Server.findById(req.params.id);
    if (!persisted || isProviderWebhookEnabled(persisted) !== serverFields.otp_webhook_enabled) {
      throw new Error("OTP delivery mode was not saved. Reload the server and try again.");
    }
    if (webhookWasEnabled !== serverFields.otp_webhook_enabled ||
        (serverFields.check_interval !== undefined && Number(existingServer.check_interval) !== Number(serverFields.check_interval))) {
      await require("../utils/orderRescheduler").rescheduleActiveOrdersForServer(server);
    }
    
    if (req.body.auto_add_services) {
      await processAutoAddServices(server, req.body, serviceAlertContext(req, server));
    }

    res.json(server); 
  }
  catch (err) {
    let msg = err.message;
    if (msg.includes("country_id") && msg.includes("Cast to ObjectId failed")) {
      msg = "Please select a country";
    }
    res.status(400).json({ error: msg });
  }
});

router.delete("/servers/:id", async (req, res) => {
  try {
    const serverId = req.params.id;
    
    if (DB_TYPE === "mysql") {
      // 1. Delete services linked to this server
      await Service.destroy({ where: { server_id: serverId } });
      // 2. Delete the server itself
      await Server.destroy({ where: { id: serverId } });
      // 3. Cleanup orphaned services (no server_id)
      await Service.destroy({ where: { server_id: null } });
    } else {
      const mongoose = require("mongoose");
      const oid = mongoose.Types.ObjectId.isValid(serverId) ? new mongoose.Types.ObjectId(serverId) : serverId;
      
      // 1. Delete services linked to this server (using explicit ObjectId cast for reliability)
      await Service.deleteMany({ server_id: oid });
      
      // 2. Delete the server itself
      await Server.findByIdAndDelete(serverId);

      // 3. Cleanup orphaned services (no server_id mapped)
      await Service.deleteMany({ 
        $or: [
          { server_id: null }, 
          { server_id: { $exists: false } }
        ] 
      });
    }

    clearCache("services");
    res.json({ ok: true });
  } catch (err) {
    console.error("[Admin/Servers] Delete Error:", err.message);
    res.status(500).json({ error: "Failed to delete server: " + err.message });
  }
});

/* ─── TRANSACTIONS ─────────────────────────────────────────────── */
router.get("/transactions", async (req, res) => {
  try {
    const { type, status, user_id, page = 1, limit = 50, q } = req.query;
    const filter = {};
    if (q) {
      const orClauses = [
        { description: { $regex: String(q), $options: "i" } },
        { reference: { $regex: String(q), $options: "i" } }
      ];
      if (mongoose.Types.ObjectId.isValid(q)) orClauses.push({ user_id: new mongoose.Types.ObjectId(q) });
      if (q.match(/^[a-zA-Z0-9_\-]+$/)) orClauses.push({ order_id: q });
      filter.$or = orClauses;
    }

    if (type === "deposit") {
      // Promo redemptions are bonus ledger entries, including historical ones.
      // Keep other bonuses out of Deposits and preserve any search conditions.
      filter.$and = [{ $or: [
        { type: "deposit" },
        { type: "bonus", description: { $regex: "^Redeemed promo code:" } },
      ] }];
    } else if (type && type !== "all") filter.type = type;
    if (status && status !== "all") filter.status = status;
    if (user_id)                    filter.user_id = user_id;

    const total        = await Transaction.countDocuments(filter);
    const transactions = await Transaction.find(filter)
      .sort({ createdAt: -1 })
      .skip((page - 1) * limit)
      .limit(parseInt(limit));

    res.json({ transactions, total, page: parseInt(page), pages: Math.ceil(total / limit) });
  } catch (err) { 
    console.error("ADMIN_ROUTE_ERROR:", err);
    res.status(500).json({ error: "Server error" }); 
  }
});

router.post("/transactions/deposit", async (req, res) => {
  try {
    const { user_id, amount, description } = req.body;
    if (!user_id || amount == null) return res.status(400).json({ error: "user_id and amount are required" });
    
    const parsedAmount = Number(amount);
    if (!Number.isFinite(parsedAmount) || parsedAmount <= 0) {
      return res.status(400).json({ error: "Amount must be a positive number" });
    }

    const user = await wallet.adjustBalance({ userId: user_id, amount: parsedAmount,
      description: description || "Manual deposit by admin" });

    emitToUser(String(user_id), "balance", { balance: user.balance }); // Real-time balance push
    res.json({ balance: user.balance });
  } catch (err) {
    if (err.message === "INSUFFICIENT_BALANCE") return res.status(402).json({ error: "Insufficient balance" });
    if (err.message === "INVALID_AMOUNT") return res.status(400).json({ error: "Invalid amount" });
    console.error("ADMIN_ROUTE_ERROR:", err);
    res.status(500).json({ error: "Server error" }); 
  }
});

router.post("/transactions/deduct", async (req, res) => {
  try {
    const { user_id, amount, description } = req.body;
    if (!user_id || amount == null) return res.status(400).json({ error: "user_id and amount are required" });
    
    const parsedAmount = Number(amount);
    if (!Number.isFinite(parsedAmount) || parsedAmount <= 0) {
      return res.status(400).json({ error: "Amount must be a positive number" });
    }

    const user = await wallet.adjustBalance({ userId: user_id, amount: -parsedAmount,
      description: description || "Manual deduction by admin" });

    emitToUser(String(user_id), "balance", { balance: user.balance }); // Real-time balance push
    res.json({ balance: user.balance });
  } catch (err) {
    if (err.message === "INSUFFICIENT_BALANCE") return res.status(402).json({ error: "Insufficient balance" });
    if (err.message === "INVALID_AMOUNT") return res.status(400).json({ error: "Invalid amount" });
    console.error("ADMIN_ROUTE_ERROR:", err);
    res.status(500).json({ error: "Server error" }); 
  }
});

router.post("/transactions/:id/approve", async (req, res) => {
  try {
    const txId = req.params.id;
    const tx = await Transaction.findById(txId);
    if (!tx) return res.status(404).json({ error: "Transaction not found" });
    if (tx.status !== "pending") {
      return res.status(400).json({ error: `Transaction is already ${tx.status}` });
    }

    if (tx.type !== "deposit") return res.status(400).json({ error: "Only deposits can be approved" });
    const credited = await wallet.creditDeposit({ transactionId: tx._id, userId: tx.user_id,
      config: {}, description: `${tx.description || "Deposit"} (Approved by Admin)` });
    const user = credited.user;
    const approvedTx = await Transaction.findById(tx._id);

    emitToUser(String(user._id || user.id), "balance", { balance: user.balance });
    emitToUser(String(user._id || user.id), "wallet_update", { balance: user.balance });

    res.json({ success: true, message: "Deposit approved successfully", balance: user.balance, transaction: approvedTx });
  } catch (err) {
    if (err.message === "ALREADY_CREDITED") return res.status(409).json({ error: "Deposit already credited" });
    console.error("Admin approve transaction error:", err);
    res.status(500).json({ error: "Server error approving deposit" });
  }
});

router.post("/transactions/:id/reject", async (req, res) => {
  try {
    const txId = req.params.id;
    const tx = await Transaction.findById(txId);
    if (!tx) return res.status(404).json({ error: "Transaction not found" });
    if (tx.status !== "pending") {
      return res.status(400).json({ error: `Transaction is already ${tx.status}` });
    }

    if (tx.type !== "deposit") return res.status(400).json({ error: "Only deposits can be rejected" });
    const rejected = await Transaction.findOneAndUpdate({ _id: tx._id, type: "deposit", status: "pending" }, {
      $set: { status: "failed", description: `${tx.description || "Deposit"} (Rejected by Admin)` },
    }, { new: true });
    if (!rejected) return res.status(409).json({ error: "Transaction state changed" });

    res.json({ success: true, message: "Deposit marked as rejected", transaction: rejected });
  } catch (err) {
    console.error("Admin reject transaction error:", err);
    res.status(500).json({ error: "Server error rejecting deposit" });
  }
});

/* ─── SETTINGS ─────────────────────────────────────────────────── */
router.get("/settings", async (_, res) => {
  try {
    const settings = await Setting.find();
    const obj = {};
    settings.forEach((s) => {
      // Ensure we handle both Mongoose and Sequelize models correctly
      const data = s.toJSON ? s.toJSON() : s;
      obj[data.key] = data.value;
    });
    const telegramNotifications = require("../utils/telegramNotifications");
    obj.service_added_telegram_configured = Boolean(obj[telegramNotifications.BOT_TOKEN_KEY]);
    delete obj[telegramNotifications.BOT_TOKEN_KEY];
    res.json(obj);
  } catch (err) {
    console.error("ADMIN_SETTINGS_GET_ERROR:", err);
    res.status(500).json({ error: "Server error" });
  }
});

router.post("/settings", async (req, res) => {
  try {
    const telegramNotifications = require("../utils/telegramNotifications");
    const botToken = req.body[telegramNotifications.BOT_TOKEN_KEY];
    const chatId = req.body[telegramNotifications.CHAT_ID_KEY];
    if (botToken !== undefined && (typeof botToken !== "string" || botToken.trim() !== "")) {
      if (typeof botToken !== "string" || !/^\d{5,15}:[A-Za-z0-9_-]{20,}$/.test(botToken.trim())) {
        return res.status(400).json({ error: "Telegram bot token format is invalid" });
      }
    }
    if (chatId !== undefined && chatId !== "" &&
        (typeof chatId !== "string" || chatId.trim().length > 100 ||
         !/^(?:@[A-Za-z0-9_]{5,}|-?\d{5,20})$/.test(chatId.trim()))) {
      return res.status(400).json({ error: "Telegram channel ID must be @channelname or a numeric chat ID" });
    }
    if (req.body[telegramNotifications.ENABLED_KEY] !== undefined &&
        ![true, false, "true", "false"].includes(req.body[telegramNotifications.ENABLED_KEY])) {
      return res.status(400).json({ error: "Telegram notification setting must be enabled or disabled" });
    }
    // An empty password field means keep the existing secret.
    const settingsBody = { ...req.body };
    delete settingsBody.service_added_telegram_configured;
    if (settingsBody.site_url !== undefined) {
      if (typeof settingsBody.site_url !== "string") return res.status(400).json({ error: "Website URL must be an HTTP or HTTPS URL" });
      settingsBody.site_url = settingsBody.site_url.trim();
      if (settingsBody.site_url) {
        try {
          const url = new URL(settingsBody.site_url);
          if (!["https:", "http:"].includes(url.protocol) || url.username || url.password) throw new Error("Invalid URL");
          url.search = "";
          url.hash = "";
          settingsBody.site_url = url.href.replace(/\/$/, "");
        } catch { return res.status(400).json({ error: "Website URL must be an HTTP or HTTPS URL without credentials" }); }
      }
    }
    if (typeof botToken === "string") {
      if (!botToken.trim()) delete settingsBody[telegramNotifications.BOT_TOKEN_KEY];
      else settingsBody[telegramNotifications.BOT_TOKEN_KEY] = botToken.trim();
    }
    if (typeof chatId === "string") settingsBody[telegramNotifications.CHAT_ID_KEY] = chatId.trim();
    if (telegramNotifications.isConfigured(settingsBody[telegramNotifications.ENABLED_KEY])) {
      for (const key of [telegramNotifications.BOT_TOKEN_KEY, telegramNotifications.CHAT_ID_KEY]) {
        let value = settingsBody[key];
        if (value === undefined) {
          const saved = await Setting.findOne(DB_TYPE === "mysql" ? { where: { key } } : { key });
          value = saved?.value;
        }
        if (!value) return res.status(400).json({ error: "A bot token and channel ID are required to enable Telegram alerts" });
      }
    }

    if (DB_TYPE === "mysql") {
      // Deduplicate: ensure old 'maintenance' key doesn't conflict with 'maintenance_mode'
      const { Op } = require("sequelize");
      await Setting.destroy({ where: { key: { [Op.in]: ["maintenance", "isMaintenance"] } } });
      
      for (const [key, value] of Object.entries(settingsBody)) {
        const found = await Setting.findOne({ where: { key } });
        if (found) {
          await found.update({ value });
        } else {
          await Setting.create({ key, value });
        }
      }
    } else {
      // Deduplicate for MongoDB
      await Setting.deleteMany({ key: { $in: ["maintenance", "isMaintenance"] } });
      
      const updateData = { ...settingsBody, branding_version: Date.now().toString() };
      const ops = Object.entries(updateData).map(([key, value]) => ({
        updateOne: { filter: { key }, update: { $set: { key, value } }, upsert: true },
      }));
      await Setting.bulkWrite(ops);
    }
    
    const { clearSettingsCache } = require("../utils/settingsCache");
    clearSettingsCache();
    emitToAll("settings", {});
    res.json({ ok: true });
  } catch (err) { 
    console.error("ADMIN_SETTINGS_POST_ERROR:", err.name || "Error");
    res.status(500).json({ error: "Server error" }); 
  }
});

/* ─── BROADCAST ────────────────────────────────────────────────── */
router.get("/broadcast", async (req, res) => {
  try {
    const bc = await Setting.findOne(DB_TYPE === "mysql" ? { where: { key: "site_broadcast" } } : { key: "site_broadcast" });
    if (!bc || !bc.value) return res.json({ active: false, data: [] });
    
    let data;
    try {
      data = JSON.parse(bc.value);
      if (!Array.isArray(data)) data = [data];
    } catch(e) {
      data = [];
    }
    
    // Return newest first
    res.json({ active: data.length > 0, data: [...data].reverse() });
  } catch (err) {
    console.error("GET_BROADCAST_ERROR:", err);
    res.status(500).json({ error: "Server error" });
  }
});

router.post("/broadcast", async (req, res) => {
  try {
    const { text, btn_text, btn_url } = req.body;
    if (!text) return res.status(400).json({ error: "Broadcast text is required" });

    const newEntry = { 
      text, 
      btn_text, 
      btn_url, 
      id: Date.now().toString(),
      createdAt: new Date()
    };

    const bc = await Setting.findOne(DB_TYPE === "mysql" ? { where: { key: "site_broadcast" } } : { key: "site_broadcast" });
    let list = [];
    if (bc && bc.value) {
      try {
        const parsed = JSON.parse(bc.value);
        list = Array.isArray(parsed) ? parsed : [parsed];
      } catch(e) { list = []; }
    }

    list.push(newEntry);
    if (list.length > 50) list = list.slice(-50);

    const stringified = JSON.stringify(list);

    if (DB_TYPE === "mysql") {
      const found = await Setting.findOne({ where: { key: "site_broadcast" } });
      if (found) {
        await Setting.update({ value: stringified }, { where: { key: "site_broadcast" } });
      } else {
        await Setting.create({ key: "site_broadcast", value: stringified });
      }
    } else {
      await Setting.findOneAndUpdate(
        { key: "site_broadcast" },
        { value: stringified },
        { upsert: true }
      );
    }
    
    emitToAll("broadcast", newEntry);
    res.json({ success: true, message: "Broadcast sent and saved to history!" });
  } catch (err) { 
    console.error("ADMIN_ROUTE_ERROR:", err);
    res.status(500).json({ error: "Server error" }); 
  }
});

router.delete("/broadcast", async (req, res) => {
  try {
    const { id } = req.query;
    
    if (!id) {
      if (DB_TYPE === "mysql") {
        await Setting.destroy({ where: { key: "site_broadcast" } });
      } else {
        await Setting.deleteOne({ key: "site_broadcast" });
      }
      emitToAll("broadcast_deleted", { id: null });
      return res.json({ success: true, message: "All broadcasts removed" });
    }

    const bc = await Setting.findOne(DB_TYPE === "mysql" ? { where: { key: "site_broadcast" } } : { key: "site_broadcast" });
    if (bc && bc.value) {
      let list = JSON.parse(bc.value);
      if (Array.isArray(list)) {
        list = list.filter(item => item.id !== id);
        const stringified = JSON.stringify(list);
        if (DB_TYPE === "mysql") {
          await Setting.update({ value: stringified }, { where: { key: "site_broadcast" } });
        } else {
          await Setting.findOneAndUpdate({ key: "site_broadcast" }, { value: stringified });
        }
      } else {
        const single = list;
        if (single.id === id) {
          if (DB_TYPE === "mysql") {
            await Setting.destroy({ where: { key: "site_broadcast" } });
          } else {
            await Setting.deleteOne({ key: "site_broadcast" });
          }
        }
      }
    }

    emitToAll("broadcast_deleted", { id });
    res.json({ success: true, message: "Broadcast removed from history" });
  } catch (err) {
    console.error("ADMIN_ROUTE_ERROR:", err);
    res.status(500).json({ error: "Server error" });
  }
});



/* ─── PROMO CODES ──────────────────────────────────────────────── */
const PromoCode = require("../models/PromoCode");

router.get("/promo-codes", async (req, res) => {
  try {
    const { page = 1, limit = 50 } = req.query;
    const total = await PromoCode.countDocuments();
    const codes = await PromoCode.find()
      .sort({ createdAt: -1 })
      .skip((page - 1) * limit)
      .limit(parseInt(limit));
    res.json({ codes, total, page: parseInt(page), pages: Math.ceil(total / limit) });
  } catch (err) { 
    console.error("ADMIN_ROUTE_ERROR:", err);
    res.status(500).json({ error: "Server error" }); 
  }
});

router.post("/promo-codes", async (req, res) => {
  try {
    const { code, amount, usage_limit } = req.body;
    if (!code || !amount) return res.status(400).json({ error: "Code and amount are required" });
    const promo = await PromoCode.create({ code: code.toUpperCase(), amount, usage_limit });
    res.status(201).json(promo);
  } catch (err) { res.status(400).json({ error: err.message }); }
});

router.delete("/promo-codes/:id", async (req, res) => {
  try {
    await PromoCode.findByIdAndDelete(req.params.id);
    res.json({ ok: true });
  } catch (err) { 
    console.error("ADMIN_ROUTE_ERROR:", err);
    res.status(500).json({ error: "Server error" }); 
  }
});

/* ─── REFERRALS ────────────────────────────────────────────────── */
router.get("/referrals-stats", async (req, res) => {
  try {
    const totalReferrals = await User.countDocuments({ referred_by: { [DB_TYPE === "mysql" ? require("sequelize").Op.ne : "$ne"]: null } });
    let totalEarnings = 0;
    
    if (DB_TYPE === "mysql") {
      const { fn, col } = require("sequelize");
      const res = await User.findAll({ attributes: [[fn("SUM", col("referral_earnings")), "total"]], raw: true });
      totalEarnings = parseFloat(res[0]?.total || 0);
    } else {
      const e = await User.aggregate([{ $group: { _id: null, total: { $sum: "$referral_earnings" } } }]);
      totalEarnings = e[0]?.total || 0;
    }
    
    const topReferrers = await User.find({ referral_count: { [DB_TYPE === "mysql" ? require("sequelize").Op.gt : "$gt"]: 0 } })
      .sort({ referral_count: -1 })
      .limit(10)
      .select("username referral_count referral_earnings email");

    let commissionsRaw = await Transaction.find({ 
      type: "bonus", 
      description: { 
        [DB_TYPE === "mysql" ? require("sequelize").Op.like : "$regex"]: DB_TYPE === "mysql" ? "%referral bonus%" : "referral bonus",
        ...(DB_TYPE !== "mysql" ? { $options: "i" } : {})
      } 
    })
      .sort({ createdAt: -1 })
      .limit(20)
      .lean();

    // Manually populate usernames since user_id is a String in Transaction model
    const userIds = [...new Set(commissionsRaw.map(c => c.user_id))];
    const users = await User.find({ _id: { $in: userIds } }).select("username avatar_color").lean();
    const userMap = new Map(users.map(u => [u._id.toString(), u]));

    const recentCommissions = commissionsRaw.map(c => {
      const uId = c.user_id ? c.user_id.toString() : "";
      const user = userMap.get(uId) || { username: "User " + uId.substring(0,8), _id: uId, avatar_color: "#64748b" };
      let source_username = null;
      const match = c.description.match(/Referral bonus from ([^\s(]+)/i);
      if (match && match[1]) source_username = match[1];
      return { ...c, user_id: user, source_username };
    });

    const sourceUsernames = [...new Set(recentCommissions.map(c => c.source_username).filter(Boolean))];
    const sourceUsers = await User.find({ username: { $in: sourceUsernames } }).select("username avatar_color").lean();
    const sourceMap = new Map(sourceUsers.map(u => [u.username, u]));
    const finalCommissions = recentCommissions.map(c => ({
      ...c,
      source_user: c.source_username ? sourceMap.get(c.source_username) : null
    }));

    res.json({
      metrics: {
        total_referrals: totalReferrals,
        total_earnings:  totalEarnings,
      },
      top_referrers: topReferrers,
      recent_commissions: finalCommissions
    });
  } catch (err) {
    console.error("Admin referral stats error:", err);
    res.status(500).json({ error: "Server error" });
  }
});

/* ─── PAYMENT CONFIG ────────────────────────────────────────── */
const CONFIG_PATH = path.join(__dirname, "../payment_config.json");

router.get("/payment-config", (req, res) => {
  try {
    if (!fs.existsSync(CONFIG_PATH)) {
      return res.json({ bharatpe: { enabled: false } });
    }
    const data = JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8"));
    res.json(data);
  } catch (err) { res.status(500).json({ error: "Failed to read config" }); }
});

router.post("/payment-config", (req, res) => {
  try {
    const config = req.body;
    fs.writeFileSync(CONFIG_PATH, JSON.stringify(config, null, 2));
    res.json({ success: true });
  } catch (err) { res.status(500).json({ error: "Failed to save config" }); }
});

router.get("/heleket-services", async (req, res) => {
  try {
    let hConfig = {};
    if (fs.existsSync(CONFIG_PATH)) {
      const config = JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8"));
      hConfig = config.heleket || {};
    }
    const usdRate = await heleket.getCurrentUsdToInrRate();

    if (hConfig.merchant_id && hConfig.payment_key) {
      try {
        const liveServices = await heleket.getPaymentServices(hConfig);
        if (Array.isArray(liveServices) && liveServices.length > 0) {
          const adminServices = liveServices.map(s => {
            const minUsd = (s.min_amount !== undefined && !isNaN(s.min_amount)) ? parseFloat(s.min_amount) : 1;
            const maxUsd = (s.max_amount !== undefined && !isNaN(s.max_amount)) ? parseFloat(s.max_amount) : 50000;
            return {
              ...s,
              min_amount: minUsd,
              max_amount: maxUsd,
              min_inr: Math.ceil(minUsd * usdRate),
              max_inr: Math.floor(maxUsd * usdRate)
            };
          });
          return res.json({ success: true, services: adminServices, source: "live_api", usd_rate: usdRate });
        }
      } catch (apiErr) {
        console.warn("Could not fetch live Heleket services (`POST /v1/payment/services`), falling back to detailed rates:", apiErr.message);
      }
    }

    const fallbackServices = [
      { currency: "USDT", network: "TRC20", commission_percent: 1.0, min_amount: 1, max_amount: 50000, min_inr: Math.ceil(1 * usdRate), max_inr: Math.floor(50000 * usdRate), is_available: true },
      { currency: "USDT", network: "ERC20", commission_percent: 1.2, min_amount: 5, max_amount: 100000, min_inr: Math.ceil(5 * usdRate), max_inr: Math.floor(100000 * usdRate), is_available: true },
      { currency: "USDT", network: "BEP20", commission_percent: 1.0, min_amount: 1, max_amount: 50000, min_inr: Math.ceil(1 * usdRate), max_inr: Math.floor(50000 * usdRate), is_available: true },
      { currency: "BTC", network: "BITCOIN", commission_percent: 1.5, min_amount: 10, max_amount: 100000, min_inr: Math.ceil(10 * usdRate), max_inr: Math.floor(100000 * usdRate), is_available: true },
      { currency: "ETH", network: "ETHEREUM", commission_percent: 1.5, min_amount: 10, max_amount: 100000, min_inr: Math.ceil(10 * usdRate), max_inr: Math.floor(100000 * usdRate), is_available: true },
      { currency: "TRX", network: "TRON", commission_percent: 1.0, min_amount: 1, max_amount: 25000, min_inr: Math.ceil(1 * usdRate), max_inr: Math.floor(25000 * usdRate), is_available: true },
      { currency: "LTC", network: "LITECOIN", commission_percent: 1.0, min_amount: 2, max_amount: 25000, min_inr: Math.ceil(2 * usdRate), max_inr: Math.floor(25000 * usdRate), is_available: true },
      { currency: "BNB", network: "BSC", commission_percent: 1.0, min_amount: 2, max_amount: 50000, min_inr: Math.ceil(2 * usdRate), max_inr: Math.floor(50000 * usdRate), is_available: true },
      { currency: "SOL", network: "SOLANA", commission_percent: 1.0, min_amount: 2, max_amount: 50000, min_inr: Math.ceil(2 * usdRate), max_inr: Math.floor(50000 * usdRate), is_available: true },
      { currency: "DOGE", network: "DOGECOIN", commission_percent: 1.0, min_amount: 2, max_amount: 10000, min_inr: Math.ceil(2 * usdRate), max_inr: Math.floor(10000 * usdRate), is_available: true },
      { currency: "XRP", network: "RIPPLE", commission_percent: 1.0, min_amount: 2, max_amount: 50000, min_inr: Math.ceil(2 * usdRate), max_inr: Math.floor(50000 * usdRate), is_available: true },
      { currency: "TON", network: "TON", commission_percent: 1.0, min_amount: 1, max_amount: 25000, min_inr: Math.ceil(1 * usdRate), max_inr: Math.floor(25000 * usdRate), is_available: true }
    ];

    res.json({ success: true, services: fallbackServices, source: "fallback", usd_rate: usdRate });
  } catch (err) {
    console.error("Heleket services admin endpoint error:", err);
    res.status(500).json({ error: "Failed to fetch Heleket services" });
  }
});

router.post("/upload", upload.single("file"), (req, res) => {
  if (!req.file) return res.status(400).json({ error: "No file uploaded" });
  res.json({ url: "/uploads/" + req.file.filename });
});

/* ─── PAYOUT & BANK ACCOUNT MANAGEMENT (ADMIN ONLY) ─────────── */
router.get("/payouts/accounts", async (req, res) => {
  try {
    const accounts = await AdminBankAccount.find ? await AdminBankAccount.find() : await AdminBankAccount.findAll();
    res.json({ success: true, accounts });
  } catch (err) { res.status(500).json({ error: "Failed to load bank accounts" }); }
});

router.post("/payouts/accounts", async (req, res) => {
  try {
    const { account_name, account_number, ifsc, bank_name, is_default } = req.body;
    if (!account_name || !account_number || !ifsc) {
      return res.status(400).json({ error: "Account Name, Account Number, and IFSC are required." });
    }
    const accData = {
      account_name: account_name.trim(),
      account_number: account_number.trim(),
      ifsc: ifsc.trim().toUpperCase(),
      bank_name: (bank_name || "").trim(),
      is_default: !!is_default
    };
    let acc;
    if (AdminBankAccount.create) {
      acc = await AdminBankAccount.create(accData);
    } else {
      acc = new AdminBankAccount(accData);
      await acc.save();
    }
    res.json({ success: true, account: acc });
  } catch (err) { res.status(500).json({ error: "Failed to save bank account" }); }
});

router.delete("/payouts/accounts/:id", async (req, res) => {
  try {
    if (AdminBankAccount.findByIdAndDelete) {
      await AdminBankAccount.findByIdAndDelete(req.params.id);
    } else {
      await AdminBankAccount.destroy({ where: { id: req.params.id } });
    }
    res.json({ success: true });
  } catch (err) { res.status(500).json({ error: "Failed to delete bank account" }); }
});

router.get("/payouts", async (req, res) => {
  try {
    const payouts = Payout.find ? await Payout.find().sort({ createdAt: -1 }).limit(100) : await Payout.findAll({ order: [["createdAt", "DESC"]], limit: 100 });
    
    // Calculate total OmniPay deposits collected vs withdrawals (deducting 8% fee)
    const depTxs = Transaction.find ? await Transaction.find({ type: "deposit", status: "completed" }) : await Transaction.findAll({ where: { type: "deposit", status: "completed" } });
    const omniDeposits = depTxs.filter(t => (t.description && t.description.toLowerCase().includes("omnipay")) || (t.reference && String(t.reference).toUpperCase().startsWith("OMNI")));
    const rawOmniTotal = omniDeposits.reduce((sum, t) => sum + parseFloat(t.amount || 0), 0);
    const totalDeposits = parseFloat((rawOmniTotal * 0.92).toFixed(2)); // net after deducting 8% fee

    const totalWithdrawn = payouts.filter(p => (p.gateway !== "heleket" && p.ifsc !== "CRYPTO") && p.status === "SUCCESS").reduce((sum, p) => sum + parseFloat(p.amount || 0), 0);
    const pendingWithdrawals = payouts.filter(p => (p.gateway !== "heleket" && p.ifsc !== "CRYPTO") && (p.status === "PENDING" || p.status === "PROCESSING")).reduce((sum, p) => sum + parseFloat(p.amount || 0), 0);

    // Also calculate Heleket Crypto statistics
    const heleketDeposits = depTxs.filter(t => (t.description && t.description.toLowerCase().includes("heleket")) || (t.reference && String(t.reference).toUpperCase().startsWith("HEL")));
    const totalCryptoDeposits = heleketDeposits.reduce((sum, t) => sum + parseFloat(t.amount || 0), 0);
    const cryptoWithdrawn = payouts.filter(p => (p.gateway === "heleket" || p.ifsc === "CRYPTO") && p.status === "SUCCESS").reduce((sum, p) => sum + parseFloat(p.amount || 0), 0);
    const cryptoPending = payouts.filter(p => (p.gateway === "heleket" || p.ifsc === "CRYPTO") && (p.status === "PENDING" || p.status === "PROCESSING")).reduce((sum, p) => sum + parseFloat(p.amount || 0), 0);

    res.json({
      success: true,
      payouts,
      stats: {
        totalDeposits,
        rawOmniTotal,
        totalWithdrawn,
        pendingWithdrawals,
        availablePool: parseFloat((totalDeposits - totalWithdrawn).toFixed(2)),
        crypto: {
          totalDeposits: totalCryptoDeposits,
          withdrawn: cryptoWithdrawn,
          pending: cryptoPending,
          availablePool: parseFloat((totalCryptoDeposits - cryptoWithdrawn).toFixed(2))
        }
      }
    });
  } catch (err) {
    console.error("Payout list error:", err);
    res.status(500).json({ error: "Failed to fetch payouts" });
  }
});

router.post("/payouts/withdraw", async (req, res) => {
  try {
    const { gateway, amount, account_id, account_name, account_number, ifsc, bank_name } = req.body;
    if (!amount || isNaN(amount) || parseFloat(amount) <= 0) {
      return res.status(400).json({ error: "Invalid withdrawal amount." });
    }

    if (gateway === "heleket") {
      const { currency = "USDT", network = "TRC20", address, is_subtract = true } = req.body;
      const targetAddress = address || account_number;
      if (!targetAddress) {
        return res.status(400).json({ error: "Crypto wallet address is required for Heleket payout." });
      }

      const cfgPath = path.join(__dirname, "../payment_config.json");
      if (!fs.existsSync(cfgPath)) return res.status(400).json({ error: "Payment configuration missing." });
      const cfg = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
      const hConfig = cfg.heleket || {};
      if (!hConfig.enabled || !hConfig.merchant_id || (!hConfig.payout_key && !hConfig.payment_key)) {
        return res.status(400).json({ error: "Heleket Crypto is not enabled or payout API key is missing in payment settings." });
      }

      const orderNo = `HEL-WD-${Date.now()}-${Math.floor(100 + Math.random() * 900)}`;
      const protocol = req.headers["x-forwarded-proto"] || req.protocol || "http";
      const host = req.headers.host || "localhost:5007";
      const callbackUrl = `${protocol}://${host}/api/payment/heleket/payout-callback`;

      const result = await heleket.createPayout(hConfig, {
        amount,
        currency,
        network,
        order_id: orderNo,
        address: targetAddress,
        is_subtract: !!is_subtract,
        url_callback: callbackUrl
      });

      const statusStr = result && (String(result.status || "").toLowerCase() === "paid" || String(result.status || "").toLowerCase() === "paid_over") 
        ? "SUCCESS" 
        : (result ? "PROCESSING" : "FAILED");
      const tradeNo = result?.uuid || result?.txid || "";
      const remark = result?.message || result?.error || `Crypto payout (${String(currency).toUpperCase()} ${network ? String(network).toUpperCase() : ""}) initiated`;

      const payoutData = {
        order_no: orderNo,
        trade_no: tradeNo,
        gateway: "heleket",
        amount: parseFloat(amount),
        account_name: `${String(currency).toUpperCase()}${network ? ` (${String(network).toUpperCase()})` : ""}`,
        account_number: targetAddress,
        ifsc: "CRYPTO",
        status: statusStr,
        remark: remark,
        raw_response: result || {}
      };

      let newPayout;
      if (Payout.create) {
        newPayout = await Payout.create(payoutData);
      } else {
        newPayout = new Payout(payoutData);
        await newPayout.save();
      }

      if (statusStr === "FAILED") {
        return res.status(400).json({ error: `Heleket rejected payout: ${remark}`, payout: newPayout });
      }

      return res.json({ success: true, payout: newPayout });
    }

    if (amount < 100) {
      return res.status(400).json({ error: "Minimum OmniPay withdrawal amount is ₹100." });
    }

    let accName = account_name;
    let accNum = account_number;
    let accIfsc = ifsc;

    if (account_id) {
      const savedAcc = AdminBankAccount.findById ? await AdminBankAccount.findById(account_id) : await AdminBankAccount.findByPk(account_id);
      if (savedAcc) {
        accName = savedAcc.account_name;
        accNum = savedAcc.account_number;
        accIfsc = savedAcc.ifsc;
      }
    }

    if (!accName || !accNum || !accIfsc) {
      return res.status(400).json({ error: "Valid bank account details (Name, Number, IFSC) required." });
    }

    const cfgPath = path.join(__dirname, "../payment_config.json");
    if (!fs.existsSync(cfgPath)) return res.status(400).json({ error: "Payment configuration missing." });
    const cfg = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
    const o = cfg.omnipay || {};
    if (!o.enabled || !o.app_id || !o.app_secret) {
      return res.status(400).json({ error: "OmniPay is not configured or enabled." });
    }

    const orderNo = `WD-${Date.now()}-${Math.floor(100 + Math.random() * 900)}`;
    const protocol = req.headers["x-forwarded-proto"] || req.protocol || "http";
    const host = req.headers.host || "localhost:5007";
    const callbackUrl = o.callback_url ? o.callback_url.replace("/callback", "/payout-callback") : `${protocol}://${host}/api/payment/omnipay/payout-callback`;

    const omniConfig = {
      appId: o.app_id || o.appId,
      appSecret: o.app_secret || o.appSecret,
      apiBase: o.api_base || o.apiBase || "https://api.omnipay.global"
    };

    const result = await omnipay.createPayout(omniConfig, {
      amount,
      orderNo,
      bankAccount: { accountNumber: accNum, ifsc: accIfsc, accountName: accName },
      callbackUrl,
      uid: req.userId
    });

    const statusStr = result && (result.code === 200 || result.success) ? "PROCESSING" : "FAILED";
    const tradeNo = result?.data?.trade_no || result?.data?.order_no || "";
    const remark = result?.message || result?.error || (statusStr === "PROCESSING" ? "Initiated successfully" : "Failed at gateway");

    const payoutData = {
      order_no: orderNo,
      trade_no: tradeNo,
      gateway: "omnipay",
      amount: parseFloat(amount),
      account_name: accName,
      account_number: accNum,
      ifsc: accIfsc.toUpperCase(),
      status: statusStr,
      remark: remark,
      raw_response: result || {}
    };

    let newPayout;
    if (Payout.create) {
      newPayout = await Payout.create(payoutData);
    } else {
      newPayout = new Payout(payoutData);
      await newPayout.save();
    }

    if (statusStr === "FAILED") {
      return res.status(400).json({ error: `Gateway rejected payout: ${remark}`, payout: newPayout });
    }

    res.json({ success: true, payout: newPayout });
  } catch (err) {
    console.error("Payout withdraw error:", err);
    res.status(500).json({ error: "Server error initiating payout." });
  }
});

router.post("/payouts/check-status", async (req, res) => {
  try {
    const { order_no } = req.body;
    if (!order_no) return res.status(400).json({ error: "Order number required" });

    const payout = Payout.findOne ? await Payout.findOne({ order_no }) : await Payout.findOne({ where: { order_no } });
    if (!payout) return res.status(404).json({ error: "Payout order not found" });

    const cfgPath = path.join(__dirname, "../payment_config.json");
    if (!fs.existsSync(cfgPath)) return res.status(400).json({ error: "Payment configuration missing." });
    const cfg = JSON.parse(fs.readFileSync(cfgPath, "utf8"));

    if (payout.gateway === "heleket" || payout.ifsc === "CRYPTO" || payout.order_no.startsWith("HEL-WD") || payout.raw_response?.uuid) {
      const hConfig = cfg.heleket || {};
      const data = await heleket.queryPayout(hConfig, { order_id: order_no, uuid: payout.trade_no || payout.raw_response?.uuid });
      if (!data) return res.status(400).json({ error: "Could not fetch details from Heleket right now." });

      const statusStr = String(data.status || "").toLowerCase();
      if (statusStr === "paid" || statusStr === "paid_over") {
        payout.status = "SUCCESS";
        payout.utr = data.txid || data.uuid || payout.utr;
      } else if (statusStr === "fail" || statusStr === "failed" || statusStr === "error" || statusStr === "rejected" || statusStr === "cancel") {
        payout.status = "FAILED";
        payout.remark = data.error || data.message || "Crypto payout failed";
      } else {
        payout.status = data.status || "PROCESSING";
      }

      payout.raw_response = data;
      if (payout.save) await payout.save();
      return res.json({ success: true, payout });
    }

    const o = cfg.omnipay || {};

    const omniConfig = {
      appId: o.app_id || o.appId,
      appSecret: o.app_secret || o.appSecret,
      apiBase: o.api_base || o.apiBase || "https://api.omnipay.global"
    };

    const data = await omnipay.queryPayout(omniConfig, order_no);
    if (!data) return res.status(400).json({ error: "Could not fetch details from gateway right now." });

    const statusStr = String(data.status || "").toUpperCase();
    if (statusStr === "SUCCESS" || statusStr === "COMPLETED" || statusStr === "1" || data.status === 1) {
      payout.status = "SUCCESS";
      payout.utr = data.utr || data.trade_no || payout.utr;
    } else if (statusStr === "FAILED" || statusStr === "REJECTED" || statusStr === "-1" || data.status === -1) {
      payout.status = "FAILED";
      payout.remark = data.remark || data.message || "Payout rejected";
    } else {
      payout.status = statusStr || "PROCESSING";
    }

    payout.raw_response = data;
    if (payout.save) {
      await payout.save();
    }

    res.json({ success: true, payout });
  } catch (err) {
    console.error("Check status error:", err);
    res.status(500).json({ error: "Server error checking status" });
  }
});

module.exports = router;
