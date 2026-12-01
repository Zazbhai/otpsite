const { DB_TYPE } = require("./db");
const { resolveAnalyticsPeriod } = require("./analyticsPeriod");

const MAX_RECENT = 100;
const MAX_CAUSES = 3000;
const MAX_EXPORT_BATCH = 500;

function parseMinute(value, label) {
  if (value == null || value === "") return null;
  if (!/^\d{2}:\d{2}$/.test(String(value))) throw new Error("Invalid " + label);
  const [hours, minutes] = String(value).split(":").map(Number);
  if (hours > 23 || minutes > 59) throw new Error("Invalid " + label);
  return hours * 60 + minutes;
}

function userPeriod(query = {}) {
  const period = resolveAnalyticsPeriod(query);
  const from = parseMinute(query.from_time, "from time");
  const to = parseMinute(query.to_time, "to time");
  if ((from != null || to != null) && period.key === "all") {
    throw new Error("Time window requires a selected day");
  }
  if (from != null && to != null && to <= from) throw new Error("Time window must end after it starts");
  if (from != null || to != null) {
    const start = from == null ? 0 : from;
    const end = to == null ? 24 * 60 : to;
    period.start = new Date(period.start.getTime() + start * 60000);
    period.end = new Date(period.start.getTime() + (end - start) * 60000);
    period.time_from = from == null ? "00:00" : String(query.from_time);
    period.time_to = to == null ? "24:00" : String(query.to_time);
  }
  return period;
}

function dateScope(userId, period) {
  return { user_id: String(userId), ...(period.start ? { createdAt: { $gte: period.start, $lt: period.end } } : {}) };
}

function sqlScope(userId, period, Op) {
  return { user_id: String(userId), ...(period.start ? { createdAt: { [Op.gte]: period.start, [Op.lt]: period.end } } : {}) };
}

function failureMatch(userId, period) {
  return { ...dateScope(userId, period), action: "getNumber" };
}

async function failureBreakdown({ ProviderApiFailure, userId, query = {} }) {
  const period = userPeriod(query);
  const limit = Number(query.limit ?? 25);
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_RECENT) throw new Error("Invalid failure limit");
  const causeLimit = Number(query.cause_limit ?? limit);
  if (!Number.isSafeInteger(causeLimit) || causeLimit < 1 || causeLimit > MAX_CAUSES) throw new Error("Invalid cause limit");
  const offset = Number(query.offset ?? 0);
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > 1000000) throw new Error("Invalid failure offset");
  let causes;
  let total = 0;
  if (DB_TYPE === "mysql") {
    const { Op, fn, col } = require("sequelize");
    const where = { ...sqlScope(userId, period, Op), action: "getNumber" };
    causes = await ProviderApiFailure.findAll({
      where,
      attributes: ["failure_type", "http_status", [fn("MIN", col("message")), "example_message"], [fn("COUNT", col("id")), "occurrences"], [fn("MIN", col("createdAt")), "first_seen"], [fn("MAX", col("createdAt")), "last_seen"]],
      group: ["failure_type", "http_status"],
      order: [[fn("COUNT", col("id")), "DESC"], ["failure_type", "ASC"]],
      limit: causeLimit, raw: true,
    });
    const countRows = await ProviderApiFailure.findAll({ where, attributes: [[fn("COUNT", col("id")), "count"]], raw: true });
    total = Number(countRows[0]?.count || 0);
  } else {
    const grouped = await ProviderApiFailure.aggregate([
      { $match: failureMatch(userId, period) },
      { $group: { _id: { failure_type: "$failure_type", http_status: "$http_status" }, example_message: { $first: "$message" }, occurrences: { $sum: 1 }, first_seen: { $min: "$createdAt" }, last_seen: { $max: "$createdAt" } } },
      { $sort: { occurrences: -1, "_id.failure_type": 1 } },
      { $limit: causeLimit },
      { $project: { _id: 0, failure_type: "$_id.failure_type", example_message: 1, http_status: "$_id.http_status", occurrences: 1, first_seen: 1, last_seen: 1 } },
    ]).option({ maxTimeMS: 15000 });
    causes = grouped;
    total = Number(await ProviderApiFailure.countDocuments(failureMatch(userId, period)) || 0);
  }
  const recent = DB_TYPE === "mysql"
    ? await ProviderApiFailure.findAll({ where: { ...sqlScope(userId, period, require("sequelize").Op), action: "getNumber" }, attributes: ["order_id", "service", "country", "failure_type", "message", "http_status", "attempts", "request_id", "createdAt"], order: [["createdAt", "DESC"], ["id", "DESC"]], limit, offset, raw: true })
    : await ProviderApiFailure.find(failureMatch(userId, period)).select("order_id service country failure_type message http_status attempts request_id createdAt").sort({ createdAt: -1, _id: -1 }).skip(offset).limit(limit).lean();
  return {
    period, total_failures: total,
    causes: (causes || []).map(row => ({ failure_type: String(row.failure_type || "provider_error"), message: String(row.example_message || row.message || ""), http_status: row.http_status == null ? null : Number(row.http_status), occurrences: Number(row.occurrences || 0), first_seen: row.first_seen || null, last_seen: row.last_seen || null })),
    recent: recent || [],
    recent_offset: offset,
    recent_limit: limit,
    has_more: recent.length === limit && offset + recent.length < total,
    next_offset: offset + recent.length,
  };
}

function csvCell(value) {
  let text = value == null ? "" : value instanceof Date ? value.toISOString() : String(value);
  if (/^[\s]*[=+\-@]/.test(text)) text = "'" + text;
  return "\"" + text.replace(/"/g, "\"\"").replace(/\r?\n/g, " ") + "\"";
}

function csvLine(values) {
  return values.map(csvCell).join(",") + "\r\n";
}

async function streamFailureCsv({ ProviderApiFailure, userId, query = {}, res }) {
  const data = await failureBreakdown({ ProviderApiFailure, userId, query: { ...query, limit: MAX_RECENT, cause_limit: MAX_CAUSES } });
  res.setHeader("Content-Type", "text/csv; charset=utf-8");
  res.setHeader("Content-Disposition", "attachment; filename=\"user-" + String(userId).replace(/[^a-zA-Z0-9_-]/g, "_") + "-number-failures.csv\"");
  if (!res.write(csvLine(["failure_type", "http_status", "example_message", "occurrences", "first_seen", "last_seen"]))) await new Promise(resolve => res.once("drain", resolve));
  for (const row of data.causes) {
    if (!res.write(csvLine([row.failure_type, row.http_status, row.message, row.occurrences, row.first_seen, row.last_seen]))) await new Promise(resolve => res.once("drain", resolve));
  }
  res.write(csvLine([]));
  res.write(csvLine(["total_failures", data.total_failures]));
  res.end();
}

const orderFields = () => ["order_id", "external_order_id", "provider_order_id", "server_id", "server_name", "service_name", "country", "phone", "cost", "status", "otp", "all_otps", "createdAt"];

async function streamOrdersCsv({ Order, userId, query = {}, res }) {
  const period = userPeriod(query);
  const fields = orderFields();
  res.setHeader("Content-Type", "text/csv; charset=utf-8");
  res.setHeader("Content-Disposition", "attachment; filename=\"user-" + String(userId).replace(/[^a-zA-Z0-9_-]/g, "_") + "-orders.csv\"");
  if (!res.write(csvLine(fields))) await new Promise(resolve => res.once("drain", resolve));
  if (DB_TYPE === "mysql") {
    const { Op } = require("sequelize");
    const baseWhere = sqlScope(userId, period, Op);
    let lastDate = null, lastId = null;
    for (;;) {
      const where = lastDate ? { [Op.and]: [baseWhere, { [Op.or]: [
        { createdAt: { [Op.lt]: lastDate } },
        { [Op.and]: [{ createdAt: lastDate }, { id: { [Op.lt]: lastId } }] },
      ] }] } : baseWhere;
      const rows = await Order.findAll({ where, attributes: [...fields, "id"], order: [["createdAt", "DESC"], ["id", "DESC"]], limit: MAX_EXPORT_BATCH, raw: true });
      if (!rows.length) break;
      for (const row of rows) {
        if (!res.write(csvLine(fields.map(field => Array.isArray(row[field]) ? JSON.stringify(row[field]) : row[field])))) await new Promise(resolve => res.once("drain", resolve));
      }
      lastDate = rows[rows.length - 1].createdAt;
      lastId = rows[rows.length - 1].id;
      if (rows.length < MAX_EXPORT_BATCH) break;
    }
  } else {
    const cursor = Order.find(dateScope(userId, period)).select(fields.join(" ")).sort({ createdAt: -1, _id: -1 }).cursor();
    for await (const row of cursor) {
      if (!res.write(csvLine(fields.map(field => Array.isArray(row[field]) ? JSON.stringify(row[field]) : row[field])))) await new Promise(resolve => res.once("drain", resolve));
    }
  }
  res.end();
}

module.exports = { MAX_RECENT, MAX_CAUSES, MAX_EXPORT_BATCH, userPeriod, failureBreakdown, streamFailureCsv, streamOrdersCsv };
