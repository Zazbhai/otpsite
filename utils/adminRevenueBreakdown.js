const Order = require("../models/Order");
const User = require("../models/User");
const { DB_TYPE } = require("./db");
const { resolveAnalyticsPeriod } = require("./analyticsPeriod");
const { mongoOrderSuccessFilter, mysqlOrderSuccessFilter } = require("./orderSuccess");

// Load only on demand. Share grouped orders across pages and concurrent tabs;
// read current balances afresh for just the displayed users.
const snapshots = new Map();
const pending = new Map();
const money = value => Math.round((Number(value) || 0) * 10000) / 10000;

async function buildSnapshot(period) {
  let grouped, activeGrouped;
  if (DB_TYPE === "mysql") {
    const { Op, fn, col } = require("sequelize");
    const dates = period.key === "all" ? {}
      : { createdAt: { [Op.gte]: period.start, [Op.lt]: period.end } };
    [grouped, activeGrouped] = await Promise.all([
      Order.findAll({
        where: { [Op.and]: [mysqlOrderSuccessFilter(Op), dates] },
        attributes: ["user_id", [fn("SUM", col("cost")), "successful_spent"],
          [fn("COUNT", col("id")), "successful_orders"]],
        group: ["user_id"], raw: true,
      }),
      Order.findAll({
        where: { [Op.and]: [{ status: "active" }, dates] },
        attributes: ["user_id", [fn("SUM", col("cost")), "active_value"],
          [fn("COUNT", col("id")), "active_orders"]],
        group: ["user_id"], raw: true,
      }),
    ]);
  } else {
    const dates = period.key === "all" ? {} : { createdAt: { $gte: period.start, $lt: period.end } };
    [grouped, activeGrouped] = await Promise.all([
      Order.aggregate([
        { $match: { ...mongoOrderSuccessFilter(), ...dates } },
        { $group: { _id: "$user_id", successful_spent: { $sum: "$cost" }, successful_orders: { $sum: 1 } } },
      ]).option({ maxTimeMS: 15000 }),
      Order.aggregate([
        { $match: { status: "active", ...dates } },
        { $group: { _id: "$user_id", active_value: { $sum: "$cost" }, active_orders: { $sum: 1 } } },
      ]).option({ maxTimeMS: 15000 }),
    ]);
  }
  const rowsByUser = new Map();
  for (const row of grouped) {
    rowsByUser.set(String(row.user_id ?? row._id ?? ""), {
      user_id: String(row.user_id ?? row._id ?? ""),
      successful_spent: money(row.successful_spent),
      successful_orders: Number(row.successful_orders) || 0,
      active_value: 0,
      active_orders: 0,
    });
  }
  for (const row of activeGrouped) {
    const userId = String(row.user_id ?? row._id ?? "");
    const existing = rowsByUser.get(userId) || {
      user_id: userId, successful_spent: 0, successful_orders: 0,
      active_value: 0, active_orders: 0,
    };
    existing.active_value = money(row.active_value);
    existing.active_orders = Number(row.active_orders) || 0;
    rowsByUser.set(userId, existing);
  }
  const rows = [...rowsByUser.values()]
    .sort((a, b) => b.successful_spent - a.successful_spent || a.user_id.localeCompare(b.user_id));
  return { generated_at: new Date().toISOString(), rows, summary: {
    users: rows.filter(row => row.successful_orders > 0).length,
    successful_spent: money(rows.reduce((sum, row) => sum + row.successful_spent, 0)),
    successful_orders: rows.reduce((sum, row) => sum + row.successful_orders, 0),
    active_users: rows.filter(row => row.active_orders > 0).length,
    active_orders: rows.reduce((sum, row) => sum + row.active_orders, 0),
    active_value: money(rows.reduce((sum, row) => sum + row.active_value, 0)),
  } };
}

async function getRevenueBreakdown(query = {}, now = new Date()) {
  const page = Number(query.page ?? 1), limit = Number(query.limit ?? 25);
  if (!Number.isSafeInteger(page) || page < 1 || !Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
    throw new Error("Invalid revenue pagination");
  }
  const period = resolveAnalyticsPeriod(query, now);
  const key = JSON.stringify([period.key, period.start, period.end, period.timezone]);
  let snapshot = snapshots.get(key);
  if (!snapshot || snapshot.expiresAt <= Date.now()) {
    if (!pending.has(key)) {
      const work = buildSnapshot(period).then(data => {
        if (snapshots.size >= 32) snapshots.delete(snapshots.keys().next().value);
        const result = { ...data, expiresAt: Date.now() + 10000 };
        snapshots.set(key, result);
        return result;
      }).finally(() => pending.delete(key));
      pending.set(key, work);
    }
    snapshot = await pending.get(key);
  }
  const total = snapshot.rows.length, pages = Math.ceil(total / limit);
  const currentPage = Math.min(page, Math.max(1, pages));
  const selected = snapshot.rows.slice((currentPage - 1) * limit, currentPage * limit);
  const ids = selected.map(row => row.user_id).filter(id => DB_TYPE === "mysql"
    ? /^[0-9]+$/.test(id) : /^[a-f0-9]{24}$/i.test(id));
  let users = [];
  if (ids.length) {
    users = DB_TYPE === "mysql"
      ? await User.findAll({ where: { id: { [require("sequelize").Op.in]: ids } },
        attributes: ["id", "username", "display_name", "email", "balance"], raw: true })
      : await User.find({ _id: { $in: ids } }).select("username display_name email balance").lean();
  }
  const byId = new Map(users.map(user => [String(user._id ?? user.id), user]));
  return { period, generated_at: snapshot.generated_at, balances_as_of: new Date().toISOString(),
    summary: snapshot.summary, total, page: currentPage, limit, pages,
    users: selected.map(row => {
      const user = byId.get(row.user_id);
      return { ...row, user_exists: Boolean(user), username: user?.username || "Unavailable user",
        display_name: user?.display_name || "", email: user?.email || "",
        current_balance: user ? money(user.balance) : null,
        average_spent: row.successful_orders ? money(row.successful_spent / row.successful_orders) : 0,
        revenue_share: snapshot.summary.successful_spent > 0 ? row.successful_spent / snapshot.summary.successful_spent : 0 };
    }),
  };
}

module.exports = { getRevenueBreakdown };
