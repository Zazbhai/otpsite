const { test } = require("node:test");
const assert = require("node:assert/strict");
const { auditAccount, effectiveTransactionDelta } = require("../audit-wallet-balances");

const user = balance => ({ _id: "user-1", balance });
const tx = (type, status, amount, balance_after, order_id = "", id = 1) => ({
  _id: String(id), user_id: "user-1", type, status, amount, balance_after, order_id,
  createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, id)),
});

test("balance reconciliation includes successful deposits, purchases and one valid refund", () => {
  const transactions = [
    tx("deposit", "completed", 100, 100, "", 1),
    tx("purchase", "completed", -30, 70, "order-1", 2),
    tx("refund", "completed", 30, 100, "order-1", 3),
  ];
  const order = { user_id: "user-1", order_id: "order-1", cost: 30, status: "refunded", refund_issued: true, otp: "", all_otps: [] };
  const report = auditAccount(user(100), transactions, [order]);
  assert.equal(report.expected_balance, 100);
  assert.equal(report.balance_status, "balanced");
  assert.equal(report.order_refund_issue_count, 0);
  const detailed = auditAccount(user(100), transactions, [order], { includeAllOrders: true });
  assert.equal(detailed.orders_audited, 1);
  assert.equal(detailed.order_audits[0].order_id, "order-1");
});

test("reconciliation flags duplicate refunds even when the user balance matches the ledger", () => {
  const transactions = [
    tx("deposit", "completed", 100, 100, "", 1),
    tx("purchase", "completed", -30, 70, "order-1", 2),
    tx("refund", "completed", 30, 100, "order-1", 3),
    tx("refund", "completed", 30, 130, "order-1", 4),
  ];
  const order = { user_id: "user-1", order_id: "order-1", cost: 30, status: "refunded", refund_issued: true };
  const report = auditAccount(user(130), transactions, [order]);
  assert.equal(report.balance_status, "balanced");
  assert.ok(report.order_refund_issues[0].issues.includes("duplicate_completed_refunds"));
  assert.ok(report.order_refund_issues[0].issues.includes("refund_exceeds_completed_purchase"));
});

test("a balance that diverges from transaction snapshots is reported with the expected value", () => {
  const transactions = [tx("deposit", "completed", 100, 100, "", 1), tx("purchase", "completed", -30, 70, "order-1", 2)];
  const report = auditAccount(user(80), transactions, []);
  assert.equal(report.expected_balance, 70);
  assert.equal(report.difference_actual_minus_expected, 10);
  assert.equal(report.balance_status, "mismatch");
});

test("pending purchases count as reserved debits and failed purchases are offset by their reversal", () => {
  const pending = auditAccount(user(40), [
    tx("deposit", "completed", 50, 50, "", 1),
    tx("purchase", "pending", -10, 40, "pending-order", 2),
  ], []);
  assert.equal(pending.expected_balance, 40);
  assert.equal(pending.balance_status, "balanced");

  const reversed = auditAccount(user(100), [
    tx("deposit", "completed", 100, 100, "", 1),
    tx("purchase", "failed", -10, 90, "failed-order", 2),
    { ...tx("refund", "completed", 10, 100, "failed-order", 3), reference: "ORDER-REFUND:failed-order" },
  ], []);
  assert.equal(reversed.expected_balance, 100);
  assert.equal(reversed.balance_status, "balanced");
  assert.equal(reversed.unmatched_refund_transactions.length, 0);
  assert.equal(effectiveTransactionDelta(tx("purchase", "failed", -10, 90, "failed-order"), true), -100000);
  assert.equal(effectiveTransactionDelta(tx("purchase", "failed", -10, 90, "failed-order"), false), 0);
});

test("failed reservation without its matching credit-back is reported", () => {
  const report = auditAccount(user(90), [
    tx("deposit", "completed", 100, 100, "", 1),
    tx("purchase", "failed", -10, 90, "failed-order", 2),
  ], []);
  assert.equal(report.expected_balance, 100);
  assert.equal(report.transaction_issue_count, 1);
  assert.equal(report.transaction_issues[0].issue, "failed_purchase_refund_total_mismatch");
});

test("completed provider purchases with no order row are reported", () => {
  const purchase = { ...tx("purchase", "completed", -10, 40, "missing-order", 2), reference: "PROVIDER-ORDER:abc" };
  const report = auditAccount(user(40), [tx("deposit", "completed", 50, 50, "", 1), purchase], []);
  assert.equal(report.balance_status, "balanced");
  assert.equal(report.transaction_issues[0].issue, "completed_provider_purchase_without_order");
});

test("accounts with no transaction snapshots are marked unverifiable instead of assuming zero opening funds", () => {
  const report = auditAccount(user(28.5), [], []);
  assert.equal(report.expected_balance, null);
  assert.equal(report.balance_status, "baseline_unknown");
});
