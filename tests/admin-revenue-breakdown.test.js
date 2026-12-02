const assert = require("node:assert/strict");
const { test } = require("node:test");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { Op } = require("sequelize");
const sift = require("sift").default;
const root = path.resolve(__dirname, "..");

function matchesSql(row, where) {
  return Reflect.ownKeys(where).every(key => {
    const expected = where[key];
    if (key === Op.and) return expected.every(part => matchesSql(row, part));
    if (key === Op.or) return expected.some(part => matchesSql(row, part));
    if (!expected || typeof expected !== "object" || expected instanceof Date) {
      return expected instanceof Date ? row[key]?.getTime() === expected.getTime() : row[key] === expected;
    }
    return Reflect.ownKeys(expected).every(operator => {
      const value = row[key];
      if (operator === Op.gte) return value >= expected[operator];
      if (operator === Op.lt) return value < expected[operator];
      if (operator === Op.ne) return value !== expected[operator];
      if (operator === Op.notIn) return !expected[operator].includes(value);
      throw new Error("Unexpected SQL filter");
    });
  });
}

function fixture(dbType = "mongodb", extra = {}) {
  let time = Date.parse("2026-12-01T08:00:00Z"), builds = 0, fail = false;
  const ids = dbType === "mysql" ? ["1", "2", "3", "4"]
    : ["000000000000000000000001", "000000000000000000000002", "000000000000000000000003", "000000000000000000000004"];
  const order = (user, cost, date, otp = "received", all = [], status = "completed") => ({
    user_id: ids[user], cost, createdAt: new Date(date), otp,
    all_otps: dbType === "mysql" ? JSON.stringify(all) : all, status,
  });
  const orders = [
    order(0, 10.25, "2026-11-30T18:30:00Z"),
    order(0, 5.125, "2026-12-01T01:00:00Z", "", ["received"], "active"),
    order(1, 20, "2026-12-01T03:00:00Z"),
    order(2, 2.5, "2026-12-01T04:00:00Z"),
    order(0, 7, "2026-11-30T18:29:59Z"),
    order(1, 8, "2026-12-01T18:30:00Z"),
    order(1, 99, "2026-12-01T05:00:00Z", "", [], "cancelled"),
    order(0, 99, "2026-12-01T05:00:00Z", ""),
    order(2, 6, "2026-12-01T06:00:00Z", "", [], "active"),
    order(3, 8.75, "2026-12-01T07:00:00Z", "", [], "active"),
  ];
  const users = [
    { id: ids[0], _id: ids[0], username: "alice", email: "alice@example.test", balance: 100 },
    { id: ids[1], _id: ids[1], username: "bob", email: "bob@example.test", balance: 4.75 },
  ];
  function hasOtp(row) {
    const history = Array.isArray(row.all_otps) ? row.all_otps : (() => {
      try { return JSON.parse(row.all_otps || "[]"); } catch { return []; }
    })();
    return Boolean(String(row.otp || "").trim() || history.some(value => String(value || "").trim()));
  }
  async function group(where, kind = "otp") {
    builds++;
    if (extra.gate) await extra.gate;
    if (fail) throw new Error("database unavailable");
    const grouped = new Map();
    for (const row of orders.filter(dbType === "mysql" ? row => matchesSql(row, where) : sift(where))) {
      if (kind === "otp" && !hasOtp(row)) continue;
      const current = grouped.get(row.user_id) || { _id: row.user_id, user_id: row.user_id,
        successful_spent: 0, successful_orders: 0, total_orders: 0, otp_orders: 0,
        completed_otp_orders: 0, active_value: 0, active_orders: 0 };
      if (kind === "otp") {
        current.successful_spent += row.cost; current.successful_orders++;
        if (row.status === "completed") current.completed_otp_orders++;
      }
      else {
        current.total_orders++;
        if (hasOtp(row)) current.otp_orders++;
        if (hasOtp(row) && row.status === "completed") current.completed_otp_orders++;
        if (row.status === "active") { current.active_value += row.cost; current.active_orders++; }
      }
      grouped.set(row.user_id, current);
    }
    return [...grouped.values()];
  }
  const Order = dbType === "mysql" ? { findAll(options) {
    assert.equal(options.raw, true);
    assert.equal(options.group[0], "user_id");
    const aliases = options.attributes.filter(Array.isArray).map(attribute => attribute[1]);
    const otp = !aliases.includes("total_orders");
    return group(options.where, otp ? "otp" : "all");
  } } : { aggregate(pipeline) { return { option(options) {
    assert.equal(options.maxTimeMS, 15000);
    return group(pipeline[0].$match, pipeline[1].$group.total_orders ? "all" : "otp");
  } }; } };
  const User = dbType === "mysql" ? { findAll(options) {
    assert.deepEqual(Array.from(options.attributes), ["id", "username", "display_name", "email", "balance"]);
    return users.filter(user => options.where.id[Op.in].includes(user.id));
  } } : { find(filter) { return { select(fields) {
    assert.equal(fields, "username display_name email balance"); return this;
  }, lean: async () => users.filter(user => filter._id.$in.includes(user._id)) }; } };
  const module = { exports: {} };
  vm.runInNewContext(fs.readFileSync(path.join(root, "utils/adminRevenueBreakdown.js"), "utf8"), {
    module, Date: class extends Date {
      constructor(...args) { super(...(args.length ? args : [time])); }
      static now() { return time; }
    },
    require(name) {
      if (name === "../models/Order") return Order;
      if (name === "../models/User") return User;
      if (name === "./db") return { DB_TYPE: dbType };
      if (name.startsWith("./")) return require(path.join(root, "utils", name));
      return require(name);
    },
  });
  return { get: module.exports.getRevenueBreakdown, users, orders, ids,
    builds: () => builds, advance: ms => { time += ms; }, fail: value => { fail = value; } };
}

for (const dbType of ["mongodb", "mysql"]) {
  test(dbType + ": revenue breakdown matches OTP-success totals, current balances and missing users", async () => {
    const f = fixture(dbType), data = await f.get();
    assert.equal(data.period.label, "Today");
    assert.equal(data.summary.successful_spent, 37.875);
    assert.equal(data.summary.successful_orders, 4);
    assert.equal(data.summary.users, 3);
    assert.equal(data.summary.active_users, 3);
    assert.equal(data.summary.active_orders, 3);
    assert.equal(data.summary.active_value, 19.875);
    assert.equal(data.summary.total_orders, 8);
    assert.equal(data.summary.otp_orders, 4);
    assert.equal(data.summary.completed_otp_orders, 3);
    assert.equal(data.summary.otp_ratio, 0.5);
    assert.equal(data.summary.otp_success_rate, 0.75);
    assert.equal(data.users[0].username, "bob");
    assert.equal(data.users[1].successful_orders, 2, "active orders with OTPs are successful");
    assert.equal(data.users[1].active_orders, 1, "OTP-received orders can remain active");
    assert.equal(data.users[1].active_value, 5.125);
    assert.equal(data.users[1].total_orders, 3);
    assert.equal(data.users[1].otp_orders, 2);
    assert.equal(data.users[1].otp_ratio, 2 / 3);
    assert.equal(data.users[1].otp_success_rate, 0.5);
    assert.equal(data.users[1].average_spent, 7.6875);
    assert.equal(data.users[1].current_balance, 100);
    assert.equal(data.users[2].user_exists, false);
    assert.equal(data.users[2].current_balance, null);
    assert.equal(data.users[3].successful_orders, 0, "active-only users stay visible in the breakdown");
    assert.equal(data.users[3].active_orders, 1);
    assert.equal(data.users[3].active_value, 8.75);
    assert.equal(data.users[3].total_orders, 1);
    assert.equal(data.users[3].otp_ratio, 0);
    assert.equal(data.users[3].otp_success_rate, 0);
    assert.ok(Math.abs(data.users.reduce((sum, user) => sum + user.revenue_share, 0) - 1) < 1e-12);
  });
  test(dbType + ": periods use purchase date and India midnight boundaries", async () => {
    const f = fixture(dbType);
    assert.equal((await f.get({ range: "yesterday" })).summary.successful_spent, 7);
    assert.equal((await f.get({ range: "date", date: "2026-12-02" })).summary.successful_spent, 8);
    assert.equal((await f.get({ range: "all" })).summary.successful_spent, 52.875);
    const empty = await f.get({ range: "date", date: "2025-01-01" });
    assert.equal(empty.pages, 0); assert.equal(empty.users.length, 0);
  });
  test(dbType + ": paginated rows retain full totals and refresh balances without regrouping", async () => {
    const f = fixture(dbType), first = await f.get({ limit: "1" });
    assert.equal(first.users.length, 1); assert.equal(first.pages, 4);
    f.users[1].balance = 9;
    assert.equal((await f.get({ limit: 1 })).users[0].current_balance, 9);
    const second = await f.get({ page: 2, limit: 1 });
    assert.equal(second.users[0].username, "alice");
    assert.equal(second.summary.successful_spent, first.summary.successful_spent);
    assert.equal((await f.get({ page: 99, limit: 1 })).page, 4);
    assert.equal(f.builds(), 2);
    f.advance(10001); await f.get(); assert.equal(f.builds(), 4);
  });
}

test("concurrent breakdown requests share grouped data and failures can retry", async () => {
  let release; const gate = new Promise(resolve => { release = resolve; });
  const f = fixture("mongodb", { gate });
  const requests = Array.from({ length: 20 }, () => f.get());
  assert.equal(f.builds(), 2); release(); await Promise.all(requests);
  f.advance(10001); f.fail(true);
  await assert.rejects(f.get(), /database unavailable/);
  f.fail(false); const data = await f.get();
  assert.equal(data.summary.successful_orders, 4);
  assert.equal(data.summary.active_orders, 3);
  assert.equal(f.builds(), 6);
});

test("invalid pagination and dates reject before running aggregates", async () => {
  const f = fixture();
  for (const query of [{ page: 0 }, { page: "abc" }, { page: 1.5 }, { limit: 0 }, { limit: 101 }, { limit: -1 }]) {
    await assert.rejects(f.get(query), /Invalid revenue pagination/);
  }
  await assert.rejects(f.get({ range: "date", date: "2026-02-31" }), /Invalid analytics date/);
  assert.equal(f.builds(), 0);
});
