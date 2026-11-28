#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
// Read-only wallet and order refund audit. This script never updates data.
require("dotenv").config({ path: path.join(__dirname, ".env") });

const SCALE = 10000;
const BALANCE_TOLERANCE_UNITS = 1; // 0.0001 currency units
const BATCH_SIZE = 1000;
const STALE_PURCHASE_MS = 15 * 60 * 1000;

function units(value) {
  if (value === null || value === undefined || value === "") return null;
  const number = Number(value);
  return Number.isFinite(number) ? Math.round(number * SCALE) : null;
}

function money(value) {
  return value === null || value === undefined ? null : Number((value / SCALE).toFixed(4));
}

function idString(value) {
  if (value && typeof value === "object") value = value._id ?? value.id ?? value.toString();
  return value === null || value === undefined ? "" : String(value);
}

function normalizeOtpHistory(value) {
  if (Array.isArray(value)) return value;
  if (typeof value !== "string" || !value.trim()) return [];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function orderHasOtp(order) {
  return Boolean(String(order.otp ?? "").trim() ||
    normalizeOtpHistory(order.all_otps).some(value => typeof value === "string" && value.trim()));
}

function isTrue(value) {
  return value === true || value === 1 || value === "1" || String(value).toLowerCase() === "true";
}

function orderKey(userId, orderId) {
  return `${idString(userId)}\0${idString(orderId)}`;
}

function transactionSort(a, b) {
  const ta = new Date(a.createdAt || 0).getTime();
  const tb = new Date(b.createdAt || 0).getTime();
  return ta - tb || idString(a.id ?? a._id).localeCompare(idString(b.id ?? b._id), undefined, { numeric: true });
}

function effectiveTransactionDelta(transaction, hasCompletedRefund) {
  const amount = units(transaction.amount);
  if (amount === null) return null;
  const type = String(transaction.type || "").toLowerCase();
  const status = String(transaction.status || "").toLowerCase();
  if (status === "completed") return amount;
  if (type === "purchase" && status === "pending") return amount;
  // A failed reservation did debit the wallet before it was reversed; retain
  // that debit in the ledger sum so its completed refund nets it back to zero.
  if (type === "purchase" && status === "failed" && hasCompletedRefund) return amount;
  return 0;
}

function transactionBuckets(transactions) {
  const buckets = new Map();
  for (const transaction of transactions) {
    const key = `${transaction.type || "unknown"}/${transaction.status || "unknown"}`;
    const bucket = buckets.get(key) || { type: transaction.type || "unknown", status: transaction.status || "unknown", count: 0, amountUnits: 0 };
    bucket.count++;
    bucket.amountUnits += units(transaction.amount) || 0;
    buckets.set(key, bucket);
  }
  return [...buckets.values()].map(bucket => ({
    type: bucket.type, status: bucket.status, count: bucket.count, amount: money(bucket.amountUnits),
  })).sort((a, b) => a.type.localeCompare(b.type) || a.status.localeCompare(b.status));
}

function auditOrder(order, transactions) {
  const orderId = idString(order.order_id);
  const status = String(order.status || "").toLowerCase();
  const hasOtp = orderHasOtp(order);
  const purchaseRows = transactions.filter(tx => tx.type === "purchase");
  const completedPurchases = purchaseRows.filter(tx => tx.status === "completed");
  const pendingPurchases = purchaseRows.filter(tx => tx.status === "pending");
  const failedPurchases = purchaseRows.filter(tx => tx.status === "failed");
  const refundRows = transactions.filter(tx => tx.type === "refund" && tx.status === "completed");
  const pendingRefundRows = transactions.filter(tx => tx.type === "refund" && tx.status === "pending");
  const failedRefundRows = transactions.filter(tx => tx.type === "refund" && tx.status === "failed");
  const purchaseUnits = completedPurchases.reduce((sum, tx) => sum + Math.abs(units(tx.amount) || 0), 0);
  const refundUnits = refundRows.reduce((sum, tx) => sum + (units(tx.amount) || 0), 0);
  const costUnits = units(order.cost) || 0;
  const issues = [];

  if (units(order.cost) === null) issues.push("invalid_order_cost");
  if (completedPurchases.length !== 1) {
    if (completedPurchases.length > 1) issues.push("multiple_completed_purchase_rows");
    else if (pendingPurchases.length) issues.push("order_purchase_still_pending");
    else issues.push("order_missing_completed_purchase");
  }
  if (completedPurchases.length === 1 && Math.abs(purchaseUnits - costUnits) > BALANCE_TOLERANCE_UNITS) {
    issues.push("purchase_amount_does_not_match_order_cost");
  }
  if (pendingPurchases.length > 0 && completedPurchases.length > 0) issues.push("order_has_pending_and_completed_purchase_rows");
  if (failedPurchases.length > 0) issues.push("order_has_failed_purchase_row");
  if (refundRows.length > 1) issues.push("duplicate_completed_refunds");
  if (pendingRefundRows.length) issues.push("refund_transaction_pending");
  if (failedRefundRows.length) issues.push("refund_transaction_failed");
  if (refundUnits < -BALANCE_TOLERANCE_UNITS) issues.push("refund_amount_is_negative");
  if (refundUnits > purchaseUnits + BALANCE_TOLERANCE_UNITS) issues.push("refund_exceeds_completed_purchase");
  if (refundUnits > BALANCE_TOLERANCE_UNITS && purchaseUnits > 0 &&
      Math.abs(refundUnits - purchaseUnits) > BALANCE_TOLERANCE_UNITS) issues.push("refund_is_not_full_purchase_amount");
  if (refundUnits > BALANCE_TOLERANCE_UNITS && hasOtp) issues.push("order_with_otp_was_refunded");
  if (refundUnits > BALANCE_TOLERANCE_UNITS && !["cancelled", "expired", "refunded"].includes(status)) {
    issues.push("refund_exists_but_order_is_not_terminal");
  }
  if (isTrue(order.refund_issued) && !hasOtp && ["cancelled", "expired", "refunded"].includes(status) && refundRows.length === 0) {
    issues.push("refund_flag_set_without_refund_transaction");
  }
  if (refundRows.length && !completedPurchases.length) issues.push("refund_has_no_completed_purchase");
  if (status === "completed" && !hasOtp) issues.push("completed_order_has_no_otp");

  return {
    order_id: orderId,
    status,
    cost: money(costUnits),
    has_otp: hasOtp,
    purchase_amount: money(purchaseUnits),
    refund_amount: money(refundUnits),
    refund_count: refundRows.length,
    issues: [...new Set(issues)],
  };
}

function auditAccount(user, transactions, orders, { includeAllOrders = false } = {}) {
  const userId = idString(user._id ?? user.id);
  const actualUnits = units(user.balance);
  const txByOrder = new Map();
  const refundKeys = new Set();
  for (const transaction of transactions) {
    if (transaction.type === "refund" && transaction.status === "completed" && transaction.order_id) {
      refundKeys.add(orderKey(userId, transaction.order_id));
    }
    if (!transaction.order_id) continue;
    const key = orderKey(userId, transaction.order_id);
    const rows = txByOrder.get(key) || [];
    rows.push(transaction);
    txByOrder.set(key, rows);
  }

  let ledgerDeltaUnits = 0;
  let cumulativeUnits = 0;
  const snapshots = [];
  const effectiveRows = transactions.map(transaction => ({
    transaction,
    delta: effectiveTransactionDelta(transaction, refundKeys.has(orderKey(userId, transaction.order_id))),
  })).filter(entry => entry.delta !== null && entry.delta !== 0)
    .sort((a, b) => transactionSort(a.transaction, b.transaction));

  for (const { transaction, delta } of effectiveRows) {
    ledgerDeltaUnits += delta;
    cumulativeUnits += delta;
    const recordedAfter = units(transaction.balance_after);
    if (recordedAfter !== null) snapshots.push(recordedAfter - cumulativeUnits);
  }

  const openingBalanceUnits = snapshots.length ? snapshots[0] : null;
  let snapshotSpreadUnits = null;
  if (snapshots.length) {
    let minSnapshot = snapshots[0], maxSnapshot = snapshots[0];
    for (const snapshot of snapshots) {
      if (snapshot < minSnapshot) minSnapshot = snapshot;
      if (snapshot > maxSnapshot) maxSnapshot = snapshot;
    }
    snapshotSpreadUnits = maxSnapshot - minSnapshot;
  }
  const snapshotConsistent = snapshotSpreadUnits === null || snapshotSpreadUnits <= BALANCE_TOLERANCE_UNITS;
  const expectedUnits = openingBalanceUnits === null ? null : openingBalanceUnits + ledgerDeltaUnits;
  const differenceUnits = actualUnits === null || expectedUnits === null ? null : actualUnits - expectedUnits;
  let balanceStatus = "baseline_unknown";
  if (expectedUnits !== null) {
    if (actualUnits === null) balanceStatus = "actual_balance_unknown";
    else balanceStatus = snapshotConsistent
      ? Math.abs(differenceUnits) <= BALANCE_TOLERANCE_UNITS ? "balanced" : "mismatch"
      : "ledger_snapshot_conflict";
  }

  const orderAudits = orders.map(order => auditOrder(order,
    txByOrder.get(orderKey(userId, order.order_id)) || []));
  const orderIds = new Set(orders.map(order => idString(order.order_id)));
  const unmatchedRefunds = [];
  const transactionIssues = [];
  for (const [key, rows] of txByOrder) {
    const refundRows = rows.filter(tx => tx.type === "refund" && tx.status === "completed");
    const orderId = String(rows[0].order_id);
    const failedPurchase = rows.filter(tx => tx.type === "purchase" && tx.status === "failed")
      .reduce((sum, tx) => sum + Math.abs(units(tx.amount) || 0), 0);
    const creditedRefund = refundRows.reduce((sum, tx) => sum + (units(tx.amount) || 0), 0);
    if (failedPurchase > 0 && Math.abs(failedPurchase - creditedRefund) > BALANCE_TOLERANCE_UNITS) {
      transactionIssues.push({ order_id: orderId, issue: "failed_purchase_refund_total_mismatch",
        failed_purchase_amount: money(failedPurchase), refund_amount: money(creditedRefund) });
    }
    if (!refundRows.length || orderIds.has(orderId)) continue;
    const isAllocationReversal = failedPurchase > 0 &&
      Math.abs(failedPurchase - creditedRefund) <= BALANCE_TOLERANCE_UNITS;
    if (!isAllocationReversal) unmatchedRefunds.push({
      order_id: orderId,
      refund_count: refundRows.length,
      refund_amount: money(creditedRefund),
      classification: "refund_without_matching_order",
    });
  }
  const now = Date.now();
  for (const [key, rows] of txByOrder) {
    const orderId = String(rows[0].order_id);
    if (orderIds.has(orderId)) continue;
    for (const transaction of rows) {
      if (transaction.type !== "purchase") continue;
      if (transaction.status === "completed" && String(transaction.reference || "").startsWith("PROVIDER-ORDER:")) {
        transactionIssues.push({ order_id: orderId, issue: "completed_provider_purchase_without_order" });
      } else if (transaction.status === "pending") {
        const age = now - new Date(transaction.createdAt || now).getTime();
        if (Number.isFinite(age) && age > STALE_PURCHASE_MS) transactionIssues.push({
          order_id: orderId,
          issue: "stale_pending_purchase_without_order",
          age_minutes: Math.floor(age / 60000),
        });
      }
    }
  }

  const orderIssues = orderAudits.filter(order => order.issues.length);
  const revenueUnits = orders.reduce((sum, order) => sum + (orderHasOtp(order) ? (units(order.cost) || 0) : 0), 0);
  return {
    user_id: userId,
    actual_balance: money(actualUnits),
    expected_balance: money(expectedUnits),
    difference_actual_minus_expected: money(differenceUnits),
    balance_status: balanceStatus,
    opening_balance_inferred: money(openingBalanceUnits),
    opening_balance_basis: snapshots.length ? "inferred from transaction balance_after snapshots" : null,
    ledger_net_change: money(ledgerDeltaUnits),
    ledger_snapshot_count: snapshots.length,
    ledger_snapshot_spread: money(snapshotSpreadUnits),
    transaction_totals: transactionBuckets(transactions),
    order_count: orders.length,
    orders_audited: orders.length,
    successful_otp_order_count: orders.filter(orderHasOtp).length,
    successful_otp_order_revenue: money(revenueUnits),
    order_refund_issue_count: orderIssues.length,
    order_refund_issues: orderIssues,
    ...(includeAllOrders ? { order_audits: orderAudits } : {}),
    transaction_issue_count: transactionIssues.length,
    transaction_issues: transactionIssues,
    unmatched_refund_transactions: unmatchedRefunds,
  };
}

function parseArgs(argv) {
  const options = { userId: null, json: false, output: null, allOrders: false, help: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--user-id") options.userId = argv[++i] || null;
    else if (arg.startsWith("--user-id=")) options.userId = arg.slice("--user-id=".length);
    else if (arg === "--json") options.json = true;
    else if (arg === "--all-orders") options.allOrders = true;
    else if (arg === "--out") options.output = argv[++i] || null;
    else if (arg.startsWith("--out=")) options.output = arg.slice("--out=".length);
    else if (arg === "--help" || arg === "-h") options.help = true;
    else throw new Error(`Unknown option: ${arg}`);
  }
  if (argv.some(arg => arg === "--user-id" || arg.startsWith("--user-id=")) && !options.userId) {
    throw new Error("--user-id requires a value");
  }
  if (argv.some(arg => arg === "--out" || arg.startsWith("--out=")) && !options.output) {
    throw new Error("--out requires a value");
  }
  return options;
}

function helpText() {
  return [
    "Read-only wallet/order audit",
    "  node audit-wallet-balances.js [--user-id USER_ID] [--all-orders] [--json] [--out report.json]",
    "",
    "With no --user-id, audits all users, orders, and transaction rows.",
    "Reads DB_TYPE and connection settings from .env / environment variables.",
    "No database records are modified.",
  ].join("\n");
}

async function readMongo(options) {
  const mongoose = require("mongoose");
  const uri = process.env.MONGO_URI;
  if (!uri) throw new Error("MONGO_URI is not configured");
  await mongoose.connect(uri, { serverSelectionTimeoutMS: 10000 });
  try {
    const db = mongoose.connection.db;
    const userId = options.userId;
    const userFilter = userId
      ? { _id: mongoose.isValidObjectId(userId) ? new mongoose.Types.ObjectId(userId) : userId }
      : {};
    const users = await db.collection("users").find(userFilter, { projection: { balance: 1 } }).toArray();
    const userIds = new Set(users.map(user => idString(user._id)));
    const data = new Map(users.map(user => [idString(user._id), { user, transactions: [], orders: [] }]));
    const transactionFilter = userId ? { user_id: String(userId) } : {};
    const transactionProjection = { user_id: 1, type: 1, status: 1, amount: 1, balance_after: 1, order_id: 1, reference: 1, createdAt: 1 };
    for await (const transaction of db.collection("transactions").find(transactionFilter, { projection: transactionProjection }).batchSize(BATCH_SIZE)) {
      const key = idString(transaction.user_id);
      if (!userIds.has(key)) continue;
      data.get(key).transactions.push(transaction);
    }
    const orderFilter = userId ? { user_id: String(userId) } : {};
    const orderProjection = { user_id: 1, order_id: 1, cost: 1, status: 1, refund_issued: 1, otp: 1, all_otps: 1 };
    for await (const order of db.collection("orders").find(orderFilter, { projection: orderProjection }).batchSize(BATCH_SIZE)) {
      const key = idString(order.user_id);
      if (!userIds.has(key)) continue;
      data.get(key).orders.push(order);
    }
    return [...data.values()];
  } finally {
    await mongoose.disconnect();
  }
}

async function readMysql(options) {
  const mysql = require("mysql2/promise");
  for (const key of ["DB_HOST", "DB_NAME", "DB_USER"]) {
    if (!process.env[key]) throw new Error(`${key} is not configured`);
  }
  const connection = await mysql.createConnection({
    host: process.env.DB_HOST,
    port: Number(process.env.DB_PORT || 3306),
    user: process.env.DB_USER,
    password: process.env.DB_PASS || "",
    database: process.env.DB_NAME,
    decimalNumbers: false,
  });
  const fetchRows = async (table, columns, userColumn) => {
    const results = [];
    let lastId = 0;
    for (;;) {
      const where = options.userId ? `WHERE id > ? AND ${userColumn} = ?` : "WHERE id > ?";
      const params = options.userId ? [lastId, options.userId, BATCH_SIZE] : [lastId, BATCH_SIZE];
      const [rows] = await connection.execute(
        `SELECT ${columns} FROM \`${table}\` ${where} ORDER BY id ASC LIMIT ?`, params);
      if (!rows.length) break;
      results.push(...rows);
      lastId = Number(rows[rows.length - 1].id);
    }
    return results;
  };
  try {
    await connection.query("START TRANSACTION READ ONLY");
    const users = [];
    let lastUserId = 0;
    for (;;) {
      const where = options.userId ? "WHERE id > ? AND id = ?" : "WHERE id > ?";
      const params = options.userId ? [lastUserId, options.userId, BATCH_SIZE] : [lastUserId, BATCH_SIZE];
      const [rows] = await connection.execute(`SELECT id, balance FROM \`Users\` ${where} ORDER BY id ASC LIMIT ?`, params);
      if (!rows.length) break;
      users.push(...rows);
      lastUserId = Number(rows[rows.length - 1].id);
    }
    const userIds = new Set(users.map(user => idString(user.id)));
    const data = new Map(users.map(user => [idString(user.id), { user, transactions: [], orders: [] }]));
    const transactions = await fetchRows("Transactions",
      "id, user_id, type, status, amount, balance_after, order_id, reference, createdAt", "user_id");
    for (const transaction of transactions) {
      const key = idString(transaction.user_id);
      if (userIds.has(key)) data.get(key).transactions.push(transaction);
    }
    const orders = await fetchRows("Orders",
      "id, user_id, order_id, cost, status, refund_issued, otp, all_otps", "user_id");
    for (const order of orders) {
      const key = idString(order.user_id);
      if (userIds.has(key)) data.get(key).orders.push(order);
    }
    await connection.rollback();
    return [...data.values()];
  } catch (error) {
    try { await connection.rollback(); } catch (_) {}
    throw error;
  } finally {
    await connection.end();
  }
}

function buildReport(database, records, options = {}) {
  const users = records.map(({ user, transactions, orders }) => auditAccount(user, transactions, orders, options));
  const orderCount = users.reduce((sum, user) => sum + user.order_count, 0);
  const report = {
    read_only: true,
    database,
    generated_at: new Date().toISOString(),
    users_scanned: users.length,
    orders_scanned: orderCount,
    balance_mismatch_count: users.filter(user => user.balance_status === "mismatch").length,
    unverifiable_balance_count: users.filter(user => ["baseline_unknown", "ledger_snapshot_conflict", "actual_balance_unknown"].includes(user.balance_status)).length,
    order_refund_issue_count: users.reduce((sum, user) => sum + user.order_refund_issue_count, 0),
    transaction_issue_count: users.reduce((sum, user) => sum + user.transaction_issue_count, 0),
    unmatched_refund_count: users.reduce((sum, user) => sum + user.unmatched_refund_transactions.length, 0),
    users,
  };
  return report;
}

function printText(report) {
  console.log(`Wallet audit (${report.database}, read-only)`);
  console.log(`Users: ${report.users_scanned} | Orders checked: ${report.orders_scanned}`);
  console.log(`Balance mismatches: ${report.balance_mismatch_count} | Balances needing review: ${report.unverifiable_balance_count}`);
  console.log(`Order refund issues: ${report.order_refund_issue_count} | Failed-purchase ledger issues: ${report.transaction_issue_count} | Unmatched refund rows: ${report.unmatched_refund_count}`);
  for (const user of report.users) {
    console.log(`${user.user_id} | ${user.balance_status} | actual ${user.actual_balance ?? "unknown"} | expected ${user.expected_balance ?? "unknown"} | delta ${user.difference_actual_minus_expected ?? "unknown"} | orders ${user.order_count} | revenue ${user.successful_otp_order_revenue ?? 0}`);
    for (const order of user.order_refund_issues) {
      console.log(`  order ${order.order_id}: ${order.issues.join(", ")} (cost ${order.cost}, purchase ${order.purchase_amount}, refund ${order.refund_amount})`);
    }
    if (user.order_audits) {
      for (const order of user.order_audits) {
        console.log(`  checked order ${order.order_id} | ${order.status} | OTP ${order.has_otp ? "yes" : "no"} | cost ${order.cost} | purchase ${order.purchase_amount} | refund ${order.refund_amount} | ${order.issues.length ? order.issues.join(", ") : "OK"}`);
      }
    }
    for (const refund of user.unmatched_refund_transactions) {
      console.log(`  refund ${refund.order_id}: ${refund.classification} (${refund.refund_amount})`);
    }
    for (const issue of user.transaction_issues) {
      console.log(`  transaction ${issue.order_id}: ${issue.issue} (failed purchase ${issue.failed_purchase_amount}, refund ${issue.refund_amount})`);
    }
  }
}

async function main(argv = process.argv.slice(2)) {
  const options = parseArgs(argv);
  if (options.help) {
    console.log(helpText());
    return 0;
  }
  const database = String(process.env.DB_TYPE || "mongodb").toLowerCase();
  if (!["mongodb", "mysql"].includes(database)) throw new Error(`Unsupported DB_TYPE: ${database}`);
  const records = database === "mysql" ? await readMysql(options) : await readMongo(options);
  if (options.userId && !records.length) throw new Error("User was not found");
  const report = buildReport(database, records, { includeAllOrders: options.allOrders });
  if (options.output) {
    const outputPath = path.resolve(options.output);
    fs.writeFileSync(outputPath, JSON.stringify(report, null, 2), { flag: "wx" });
    console.log(`Wrote read-only audit report to ${outputPath}`);
  }
  if (options.json) console.log(JSON.stringify(report, null, 2));
  else printText(report);
  return report.balance_mismatch_count || report.unverifiable_balance_count || report.order_refund_issue_count ||
    report.transaction_issue_count || report.unmatched_refund_count ? 2 : 0;
}

if (require.main === module) {
  main().then(code => { process.exitCode = code; }).catch(error => {
    console.error(`Wallet audit failed: ${error.code || error.name || "ERROR"}`);
    process.exitCode = 1;
  });
}

module.exports = { auditAccount, auditOrder, buildReport, effectiveTransactionDelta, hasOtp: orderHasOtp, main, parseArgs };
