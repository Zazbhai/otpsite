const { resolveAnalyticsPeriod, DEFAULT_TIMEZONE } = require("./analyticsPeriod");
const { money } = require("./money");
const { mongoOrderSuccessFilter, mysqlOrderSuccessFilter } = require("./orderSuccess");

const PAGE_SIZE = 6;
const TABS = {
  all: {},
  success_deposits: { $or: [
    { type: "deposit", status: "completed" },
    { type: "bonus", status: "completed", description: { $regex: "^Redeemed promo code:", $options: "i" } },
  ] },
  pending_deposits: { type: "deposit", status: "pending" },
  purchases: { type: { $in: ["purchase", "deduction"] } },
  refunds: { type: "refund" },
};

function userPeriod(query = {}) {
  const range = String(query.range || "all");
  if (!["all", "today", "yesterday", "date"].includes(range) || (range === "date" && !query.date)) {
    throw new Error("Invalid analytics date");
  }
  const period = range === "all" ? { key: "all", label: "All time", timezone: DEFAULT_TIMEZONE }
    : resolveAnalyticsPeriod({ range, ...(range === "date" ? { date: query.date } : {}) });
  const parseTime = (value, end) => {
    if (value == null || value === "") return null;
    if (typeof value !== "string" || !/^(?:[01][0-9]|2[0-3]):[0-5][0-9]$/.test(value)) {
      if (end && value === "24:00") return 1440;
      throw new Error("Invalid report time; use HH:MM");
    }
    return Number(value.slice(0, 2)) * 60 + Number(value.slice(3));
  };
  const from = parseTime(query.from_time, false), to = parseTime(query.to_time, true);
  if (from != null || to != null) {
    if (range === "all") throw new Error("Invalid time window: choose a day first");
    if (from != null && to != null && from >= to) throw new Error("Invalid time window: end must follow start");
    const midnight = period.start.getTime();
    period.start = new Date(midnight + (from ?? 0) * 60000);
    period.end = to === 1440 || to == null ? period.end : new Date(midnight + to * 60000);
    period.time_from = query.from_time || "00:00";
    period.time_to = query.to_time || "24:00";
    period.label += " (" + period.time_from + "–" + period.time_to + ")";
  }
  return period;
}

function userScope(userId, period) {
  return { user_id: String(userId), ...(period.start ? { createdAt: { $gte: period.start, $lt: period.end } } : {}) };
}

async function historyPage(Model, scope, query = {}, kind = "transactions") {
  const offset = Number(query.offset || 0);
  const tab = String(query.tab || "all");
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > 1000000 || !Object.hasOwn(TABS, tab)) {
    throw new Error("Invalid history page");
  }
  const fields = kind === "orders"
    ? "_id order_id external_order_id provider_order_id server_id service_name phone cost status createdAt"
    : "_id type status amount balance_after reference order_id description createdAt";
  const rows = await Model.find({ ...scope, ...(kind === "transactions" ? TABS[tab] : {}) })
    .select(fields).sort({ createdAt: -1, _id: -1 }).skip(offset).limit(PAGE_SIZE + 1);
  const items = rows.slice(0, PAGE_SIZE);
  return { items, offset, next_offset: offset + items.length, has_more: rows.length > PAGE_SIZE, page_size: PAGE_SIZE, tab };
}

async function userSummary({ Order, Transaction, DB_TYPE }, scope) {
  let orders, successfulOrderRows, transactions, promoTransactions, lifetimeDepositRows;
  if (DB_TYPE === "mysql") {
    const { Op, fn, col } = require("sequelize");
    const successFilter = mysqlOrderSuccessFilter(Op);
    const where = { user_id: scope.user_id, ...(scope.createdAt ? {
      createdAt: { [Op.gte]: scope.createdAt.$gte, [Op.lt]: scope.createdAt.$lt },
    } : {}) };
    [orders, successfulOrderRows, transactions, promoTransactions, lifetimeDepositRows] = await Promise.all([
      Order.findAll({ where, attributes: ["status", [fn("COUNT", col("id")), "count"], [fn("SUM", col("cost")), "amount"]], group: ["status"], raw: true }),
      Order.findAll({ where: { ...where, ...successFilter }, attributes: [[fn("COUNT", col("id")), "count"], [fn("SUM", col("cost")), "amount"]], raw: true }),
      Transaction.findAll({ where, attributes: ["type", "status", [fn("COUNT", col("id")), "count"], [fn("SUM", col("amount")), "amount"]], group: ["type", "status"], raw: true }),
      Transaction.findAll({ where: { ...where, type: "bonus", description: { [Op.like]: "Redeemed promo code:%" } }, attributes: ["status", [fn("COUNT", col("id")), "count"], [fn("SUM", col("amount")), "amount"]], group: ["status"], raw: true }),
      scope.createdAt ? Transaction.findAll({ where: { user_id: scope.user_id, status: "completed", [Op.or]: [
        { type: "deposit" }, { type: "bonus", description: { [Op.like]: "Redeemed promo code:%" } },
      ] }, attributes: [[fn("SUM", col("amount")), "amount"]], raw: true }) : Promise.resolve(null),
    ]);
  } else {
    const successFilter = mongoOrderSuccessFilter();
    [orders, successfulOrderRows, transactions, promoTransactions, lifetimeDepositRows] = await Promise.all([
      Order.aggregate([
        { $match: scope },
        { $group: { _id: "$status", count: { $sum: 1 }, amount: { $sum: "$cost" } } },
        { $project: { _id: 0, status: "$_id", count: 1, amount: 1 } },
      ]),
      Order.aggregate([
        { $match: { ...scope, ...successFilter } },
        { $group: { _id: null, count: { $sum: 1 }, amount: { $sum: "$cost" } } },
      ]),
      Transaction.aggregate([
        { $match: scope },
        { $group: { _id: { type: "$type", status: "$status" }, count: { $sum: 1 }, amount: { $sum: "$amount" } } },
        { $project: { _id: 0, type: "$_id.type", status: "$_id.status", count: 1, amount: 1 } },
      ]),
      Transaction.aggregate([
        { $match: { ...scope, type: "bonus", description: { $regex: "^Redeemed promo code:", $options: "i" } } },
        { $group: { _id: "$status", count: { $sum: 1 }, amount: { $sum: "$amount" } } },
        { $project: { _id: 0, status: "$_id", count: 1, amount: 1 } },
      ]),
      scope.createdAt ? Transaction.aggregate([
        { $match: { user_id: scope.user_id, status: "completed", $or: [
          { type: "deposit" },
          { type: "bonus", description: { $regex: "^Redeemed promo code:", $options: "i" } },
        ] } },
        { $group: { _id: null, amount: { $sum: "$amount" } } },
      ]) : Promise.resolve(null),
    ]);
  }
  const order_stats = { total_orders: 0, successful_orders: 0, total_revenue: 0 };
  for (const row of orders) {
    order_stats.total_orders += Number(row.count);
  }
  if (successfulOrderRows?.[0]) {
    order_stats.successful_orders = Number(successfulOrderRows[0].count || 0);
    order_stats.total_revenue = money(Number(successfulOrderRows[0].amount || 0));
  }
  const deposit_stats = {
    successful_deposits: 0, successful_deposits_count: 0,
    pending_deposits: 0, pending_deposits_count: 0,
    failed_deposits: 0, failed_deposits_count: 0,
    total_spent: 0, total_refunded: 0, total_bonuses: 0,
  };
  const transaction_counts = Object.fromEntries(Object.keys(TABS).map(tab => [tab, 0]));
  for (const row of transactions) {
    const count = Number(row.count), amount = Number(row.amount || 0);
    transaction_counts.all += count;
    if (row.type === "deposit") {
      const key = row.status === "completed" ? "successful" : row.status === "pending" ? "pending" : "failed";
      deposit_stats[`${key}_deposits`] = money(deposit_stats[`${key}_deposits`] + amount);
      deposit_stats[`${key}_deposits_count`] += count;
      if (key === "successful") transaction_counts.success_deposits += count;
      if (key === "pending") transaction_counts.pending_deposits += count;
    }
    if (["purchase", "deduction"].includes(row.type)) {
      transaction_counts.purchases += count;
      if (row.status === "completed") deposit_stats.total_spent = money(deposit_stats.total_spent + Math.abs(amount));
    }
    if (row.type === "refund") {
      transaction_counts.refunds += count;
      if (row.status === "completed") deposit_stats.total_refunded = money(deposit_stats.total_refunded + amount);
    }
    if (row.type === "bonus" && row.status === "completed") deposit_stats.total_bonuses = money(deposit_stats.total_bonuses + amount);
  }
  for (const row of promoTransactions) {
    if (row.status !== "completed") continue;
    const count = Number(row.count), amount = Number(row.amount || 0);
    deposit_stats.successful_deposits = money(deposit_stats.successful_deposits + amount);
    deposit_stats.successful_deposits_count += count;
    transaction_counts.success_deposits += count;
  }
  deposit_stats.total_successful_deposits = lifetimeDepositRows
    ? money(lifetimeDepositRows.reduce((sum, row) => sum + Number(row.amount || 0), 0))
    : deposit_stats.successful_deposits;
  return { order_stats, deposit_stats, transaction_counts };
}

module.exports = { PAGE_SIZE, userPeriod, userScope, historyPage, userSummary };
