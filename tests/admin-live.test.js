const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { EventEmitter } = require("node:events");
const root = path.resolve(__dirname, "..");
const source = file => fs.readFileSync(path.join(root, file), "utf8");

function clock() {
  let now = 10000, id = 0;
  const jobs = new Map();
  const timer = (fn, delay, repeat = false) => {
    const key = ++id;
    jobs.set(key, { fn, at: now + delay, delay, repeat });
    return key;
  };
  return {
    Date: class extends Date { static now() { return now; } },
    setTimeout: (fn, ms) => timer(fn, ms), clearTimeout: key => jobs.delete(key),
    setInterval: (fn, ms) => timer(fn, ms, true), clearInterval: key => jobs.delete(key),
    async advance(ms) {
      const end = now + ms;
      for (;;) {
        const next = [...jobs.entries()].filter(([, j]) => j.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
        if (!next) break;
        const [key, job] = next;
        now = job.at;
        if (job.repeat) job.at += job.delay; else jobs.delete(key);
        job.fn();
        for (let i = 0; i < 6; i++) await Promise.resolve();
      }
      now = end;
    },
  };
}

function events(target = {}) {
  const listeners = new Map();
  target.addEventListener = (name, fn) => {
    if (!listeners.has(name)) listeners.set(name, new Set());
    listeners.get(name).add(fn);
  };
  target.removeEventListener = (name, fn) => listeners.get(name)?.delete(fn);
  target.fire = (name, event = {}) => listeners.get(name)?.forEach(fn => fn(event));
  return target;
}

function client() {
  const timers = clock();
  const streams = [];
  let modal = false;
  const document = events({ visibilityState: "visible", querySelector: () => modal });
  const window = events();
  class EventSource {
    constructor(url) { events(this); this.url = url; streams.push(this); }
    close() { this.closed = true; }
  }
  vm.runInNewContext(source("public/js/admin-live.js"), { window, document, EventSource, console, ...timers });
  return { window, document, streams, timers, modal: value => { modal = value; } };
}

function server() {
  const timers = clock();
  const module = { exports: {} };
  vm.runInNewContext(source("utils/adminRealtime.js"), { module, exports: module.exports, ...timers });
  function response() {
    return Object.assign(new EventEmitter(), {
      statusCode: 200, headers: {}, messages: [],
      setHeader(key, value) { this.headers[key] = value; }, flushHeaders() {},
      write(value) { this.messages.push(value); return true; },
    });
  }
  return { ...module.exports, timers, response };
}

test("admin stream batches updates and removes closed subscribers", async () => {
  const s = server(), res = s.response();
  s.streamAdminChanges({}, res);
  assert.equal(res.headers["Content-Type"], "text/event-stream");
  s.notifyAdminChange(); s.notifyAdminChange();
  await s.timers.advance(250);
  assert.equal(res.messages.filter(m => m.startsWith("event: change")).length, 1);
  res.emit("close");
  s.notifyAdminChange();
  await s.timers.advance(30000);
  assert.equal(res.messages.length, 2);
});

test("admin changes reach SSE clients connected to another worker", async () => {
  const watchers = [];
  const sharedFs = {
    mkdirSync() {},
    watch(_directory, callback) {
      const watcher = Object.assign(new EventEmitter(), { callback, unref() {}, close() {} });
      watchers.push(watcher);
      return watcher;
    },
    writeFile(file, _value, callback) {
      const name = require("node:path").basename(file);
      for (const watcher of watchers) watcher.callback("change", name);
      callback?.(null);
    },
  };
  const createWorker = () => {
    const timers = clock();
    const module = { exports: {} };
    const customRequire = name => {
      if (name === "node:fs") return sharedFs;
      if (name === "node:os") return { tmpdir: () => "/tmp" };
      return require(name);
    };
    vm.runInNewContext(source("utils/adminRealtime.js"), {
      module, exports: module.exports, require: customRequire,
      process: { cwd: () => "/srv/otpsite" }, ...timers,
    });
    const response = () => Object.assign(new EventEmitter(), {
      statusCode: 200, destroyed: false, writableEnded: false, messages: [],
      setHeader() {}, flushHeaders() {}, write(value) { this.messages.push(value); return true; },
    });
    return { ...module.exports, timers, response };
  };
  const first = createWorker(), second = createWorker();
  const firstStream = first.response(), secondStream = second.response();
  first.streamAdminChanges({}, firstStream);
  second.streamAdminChanges({}, secondStream);
  first.notifyAdminChange();
  await first.timers.advance(250);
  assert.ok(secondStream.messages.some(message => message.startsWith("event: change")));
});

test("successful website/API writes invalidate admin data; reads and failures do not", async () => {
  const s = server(), stream = s.response();
  s.streamAdminChanges({}, stream);
  const finish = async (path, method, statusCode, query = {}) => {
    const res = s.response(); res.statusCode = statusCode;
    let next = false;
    s.trackAdminChanges({ path, method, query }, res, () => { next = true; });
    assert.equal(next, true); res.emit("finish");
    await s.timers.advance(250);
  };
  await finish("/api/user/orders", "POST", 200);
  await finish("/api/payment/eaglepay/callback", "POST", 200);
  await finish("/api/auth/register", "POST", 201);
  await finish("/api/admin/users/1", "PATCH", 200);
  await finish("/stubs/handler_api.php", "GET", 200, { action: "getNumber" });
  assert.equal(stream.messages.length, 6);
  await finish("/api/user/orders", "POST", 500);
  await finish("/api/admin/analytics", "GET", 200);
  await finish("/stubs/handler_api.php", "GET", 200, { action: "getStatus" });
  await finish("/unrelated", "POST", 200);
  assert.equal(stream.messages.length, 6);
});

test("client coalesces events, serializes refreshes and refreshes after reconnect", async () => {
  const c = client();
  let calls = 0, release;
  c.window.subscribeAdminUpdates(async () => { calls++; await new Promise(resolve => { release = resolve; }); });
  assert.equal(c.streams[0].url, "/api/admin/events");
  c.streams[0].fire("connected"); c.streams[0].fire("change");
  await c.timers.advance(300);
  assert.equal(calls, 1);
  c.streams[0].fire("change");
  await c.timers.advance(5000);
  assert.equal(calls, 1);
  release(); for (let i = 0; i < 8; i++) await Promise.resolve();
  await c.timers.advance(300);
  assert.equal(calls, 2);
  release(); for (let i = 0; i < 8; i++) await Promise.resolve();
  c.streams[0].fire("connected");
  await c.timers.advance(3000);
  assert.equal(calls, 3);
});

test("client defers refreshes while hidden or editing, polls and cleans up", async () => {
  const c = client(); let calls = 0;
  const stop = c.window.subscribeAdminUpdates(async () => { calls++; });
  c.document.visibilityState = "hidden"; c.streams[0].fire("change");
  await c.timers.advance(2000); assert.equal(calls, 0);
  c.document.visibilityState = "visible"; c.modal(true);
  await c.timers.advance(2000); assert.equal(calls, 0);
  c.modal(false);
  await c.timers.advance(1000); assert.equal(calls, 1);
  await c.timers.advance(26000); assert.equal(calls, 2);
  stop(); assert.equal(c.streams[0].closed, true);
  await c.timers.advance(60000); assert.equal(calls, 2);
});

test("back/forward cache navigation reconnects the admin stream", async () => {
  const c = client(); let calls = 0;
  c.window.subscribeAdminUpdates(async () => { calls++; });
  c.window.fire("pagehide", { persisted: true });
  assert.equal(c.streams[0].closed, true);
  c.window.fire("pageshow", { persisted: true });
  assert.equal(c.streams.length, 2);
  await c.timers.advance(300); assert.equal(calls, 1);
});

function adminRouter(dbType, overrides = {}, runtime = {}) {
  const distribution = [{ _id: "completed", count: 7 }, { _id: "active", count: 3 }, { _id: "cancelled", count: 2 }];
  const models = {
    User: { countDocuments: async () => 20, aggregate: async () => [], findAll: async () => [] },
    Order: {
      count: async options => options?.where?.status === 'completed' || Object.getOwnPropertySymbols(options?.where || {}).length ? 7 : options?.where?.status === 'active' ? 3 : 12,
      countDocuments: async filter => filter?.$and || filter?.$or ? 7 : 12,
      aggregate: async pipeline => pipeline[0].$project?.normalizedStatus ? distribution : pipeline[0].$group?.orders ? [{ orders: 12, successful: 7, active: 3 }] : pipeline[0].$match?.createdAt ? [{ orders: 12, successful: 7, active: 3 }] : [],
      findAll: async options => options.group?.[0] === "status"
        ? distribution.map(row => ({ status: row._id, get: () => String(row.count) }))
        : [],
    },
    ProviderApiFailure: {},
    Transaction: { aggregate: async () => [], findAll: async () => [] },
    ...overrides,
  };
  const authorized = (req, res, next) => next();
  const module = { exports: {} };
  const customRequire = name => {
    if (name.startsWith("../models/")) return models[path.basename(name)] || {};
    if (name === "../middleware/auth") return { adminRequired: authorized };
    if (name === "../utils/db") return { DB_TYPE: dbType };
    if (name === "../utils/analyticsPeriod") return { resolveAnalyticsPeriod: (query = {}) => query.range === "all"
      ? ({ key: "all", date: null, start: null, end: null, timezone: "Asia/Calcutta", label: "All time" })
      : query.range === "yesterday"
        ? ({ key: "yesterday", date: "2026-11-22", start: new Date(-86400000), end: new Date(0), timezone: "Asia/Calcutta", label: "Yesterday" })
        : ({ key: "today", date: "2026-11-23", start: new Date(0), end: new Date(86400000), timezone: "Asia/Calcutta", label: "Today" }) };
    if (name === "../utils/orderSuccess") return require("../utils/orderSuccess");
    if (name === "../utils/adminRevenueBreakdown") return { getRevenueBreakdown: overrides.getRevenueBreakdown };
    if (name === "../utils/adminUserDiagnostics") return overrides.adminUserDiagnostics || {};
    if (name === "../utils/pollingMetrics") return { getPollingMetrics: server => String(server._id || server.id) === "poll"
      ? { sampled_cycles: 100, average_cycle_ms: 500, cycles_per_second: 38, scope: "this_process" } : null };
    if (name === "../utils/adminRealtime") return { streamAdminChanges: (req, res) => res.json({ streamed: true }) };
    if (name === "../utils/orderRescheduler") return { rescheduleActiveOrdersForServer: async server => {
      const alternatives = [{ server_id: String(server.id || server._id) }, { server_name: server.name }];
      const changes = { next_check_at: new Date(), ...(server.check_interval === undefined ? {} : { check_interval: server.check_interval }) };
      if (dbType === "mysql") {
        const { Op } = require("sequelize");
        return models.Order.update(changes, { where: { status: "active", [Op.or]: alternatives } });
      }
      return models.Order.updateMany({ status: "active", $or: alternatives }, { $set: changes });
    } };
    if (name.startsWith("../utils/")) return {};
    return require(name);
  };
  vm.runInNewContext(source("routes/admin.js"), { require: customRequire, module, __dirname: path.join(root, "routes"), console, process: { env: {} }, ...runtime });
  return { router: module.exports, authorized };
}

test("OTP-success filter includes active OTP orders and excludes orders with no persisted OTP", () => {
  const sift = require("sift").default;
  const { mongoOrderSuccessFilter } = require("../utils/orderSuccess");
  const matches = sift(mongoOrderSuccessFilter());
  assert.equal(matches({ status: "active", otp: "001234", all_otps: ["001234"] }), true);
  assert.equal(matches({ status: "active", otp: "", all_otps: ["", null] }), false);
  assert.equal(matches({ status: "completed", otp: "", all_otps: [] }), false);
});

test("concurrent analytics requests share one snapshot, expire after ten seconds and preserve period filters", async () => {
  const clock = watcherAnalyticsClock();
  let reads = 0, release;
  const gate = new Promise(resolve => { release = resolve; });
  const { router } = adminRouter("mongodb", {
    User: { countDocuments: async () => { reads++; await gate; return 20; }, aggregate: async () => [] },
  }, { Date: clock.Date });
  const handler = router.stack.find(layer => layer.route?.path === "/analytics").route.stack[0].handle;
  const results = [];
  const request = range => handler({ query: { range } }, {
    json(data) { results.push(data); }, status(code) { assert.fail(`unexpected ${code}`); return this; },
  });
  const running = Array.from({ length: 25 }, () => request("today"));
  assert.equal(reads, 2, "only one historical analytics build starts across all concurrent tabs");
  release(); await Promise.all(running);
  assert.equal(results.length, 25);
  assert.ok(results.every(result => result === results[0]));
  await request("today"); assert.equal(reads, 2);
  clock.advance(10001);
  await request("today"); assert.equal(reads, 4);
  await request("yesterday"); assert.equal(reads, 6);
  assert.equal(results.at(-1).period.label, "Yesterday");
});

function watcherAnalyticsClock() {
  let now = Date.now();
  return { Date: class extends Date {
    constructor(...args) { super(...(args.length ? args : [now])); }
    static now() { return now; }
  }, advance(ms) { now += ms; } };
}

test("failed analytics builds are released so later dashboard refreshes can retry", async () => {
  let broken = true, reads = 0;
  const { router } = adminRouter("mongodb", {
    User: { countDocuments: async () => { reads++; if (broken) throw new Error("temporary database failure"); return 20; }, aggregate: async () => [] },
  }, { console: { error() {} } });
  const handler = router.stack.find(layer => layer.route?.path === "/analytics").route.stack[0].handle;
  const response = () => ({ code: 200, status(code) { this.code = code; return this; }, json(data) { this.data = data; } });
  const failed = response(); await handler({ query: { range: "today" } }, failed);
  assert.equal(failed.code, 500);
  broken = false;
  const recovered = response(); await handler({ query: { range: "today" } }, recovered);
  assert.equal(recovered.code, 200);
  assert.equal(recovered.data.metrics.totalUsers, 20);
  assert.equal(reads, 4);
});

for (const dbType of ["mongodb", "mysql"]) {
  test(`${dbType}: admin users include each user's current active order count`, async () => {
    const { Op } = require("sequelize");
    const users = [
      { _id: "u1", username: "alice", email: "alice@example.test" },
      { _id: "u2", username: "bob", email: "bob@example.test" },
    ];
    let activeQuery;
    const User = {
      countDocuments: async () => users.length,
      find: () => ({
        select() { return this; }, sort() { return this; }, skip() { return this; }, limit() { return this; },
        lean: async () => users.map(user => ({ ...user })),
      }),
    };
    const Order = dbType === "mysql"
      ? { findAll: async options => { activeQuery = options; return [{ user_id: "u1", active_orders: "3" }]; } }
      : { aggregate: async pipeline => { activeQuery = pipeline; return [{ _id: "u1", active_orders: 3 }]; } };
    const { router } = adminRouter(dbType, { User, Order });
    const handler = router.stack.find(layer => layer.route?.path === "/users" && layer.route.methods.get).route.stack[0].handle;
    let result;
    await handler({ query: { page: 1, limit: 30 } }, { json(data) { result = data; }, status() { return this; } });
    assert.deepEqual(result.users.map(user => user.active_orders), [3, 0]);
    if (dbType === "mysql") {
      assert.equal(activeQuery.where.status, "active");
      assert.deepEqual([...activeQuery.where.user_id[Op.in]], ["u1", "u2"]);
      assert.deepEqual(Array.from(activeQuery.group), ["user_id"]);
    } else {
      assert.equal(JSON.stringify(activeQuery[0].$match), JSON.stringify({ status: "active", user_id: { $in: ["u1", "u2"] } }));
      assert.equal(JSON.stringify(activeQuery[1].$group), JSON.stringify({ _id: "$user_id", active_orders: { $sum: 1 } }));
    }
  });
}

for (const dbType of ["mongodb", "mysql"]) {
  test(`${dbType}: admin getNumber failures are paginated and return only safe fields`, async () => {
    const row = { action: "getNumber", server_id: "srv", server_name: "Provider", user_id: "u1", order_id: "ORD-1", service: "app", country: "22", failure_type: "timeout", message: "Provider request timed out", http_status: 408, attempts: 2, request_id: "req-1", createdAt: new Date() };
    let observed;
    const ProviderApiFailure = dbType === "mysql"
      ? { count: async ({ where }) => { observed = where; return 1; }, findAll: async options => { observed = options.where; assert.equal(options.limit, 10); assert.equal(options.offset, 10); return [{ ...row, id: 1 }]; } }
      : { countDocuments: async filter => { observed = filter; return 1; }, find(filter) { observed = filter; const query = { select(value) { assert.match(value, /request_id/); return this; }, sort() { return this; }, skip(value) { assert.equal(value, 10); return this; }, limit(value) { assert.equal(value, 10); return this; }, lean: async () => [row] }; return query; } };
    const User = dbType === "mysql"
      ? { findAll: async options => { assert.ok(Object.getOwnPropertySymbols(options.where.id).length); return [{ id: "u1", username: "alice", display_name: "Alice", email: "alice@example.test" }]; } }
      : { find: filter => ({ select(fields) { assert.match(fields, /email/); return this; }, lean: async () => [{ _id: "u1", username: "alice", display_name: "Alice", email: "alice@example.test" }] }) };
    const { router } = adminRouter(dbType, { ProviderApiFailure, User });
    const handler = router.stack.find(layer => layer.route?.path === "/api-failures").route.stack[0].handle;
    let result;
    await handler({ query: { page: "2", limit: "10", server_id: "srv", failure_type: "timeout", q: "ORD-1" } }, { json(value) { result = value; }, status(code) { assert.fail(`unexpected ${code}`); return this; } });
    assert.equal(result.total, 1);
    assert.equal(result.logs[0].failure_type, "timeout");
    assert.equal(result.logs[0].action, "getNumber");
    assert.equal(result.logs[0].user.username, "alice");
    assert.equal(result.logs[0].user.email, "alice@example.test");
    assert.equal(observed.server_id, "srv");
    assert.equal(observed.failure_type, "timeout");
  });

  test(`${dbType}: polling health separates active, polling, in-flight and due orders`, async () => {
    let countCall = 0;
    const Order = dbType === "mysql"
      ? { findAll: async () => [{ active: 200, polled: 190, fresh: 180 }], count: async ({ where }) => { countCall++; assert.ok(Object.getOwnPropertySymbols(where).length); return [4, 12, 8][(countCall - 1) % 3]; } }
      : { aggregate: async () => [{ active: 200, polled: 190, fresh: 180 }], countDocuments: async filter => { countCall++; assert.ok(filter.$and?.length >= 2); return [4, 12, 8][(countCall - 1) % 3]; } };
    const Server = dbType === "mysql"
      ? { findAll: async () => [{ id: "poll", name: "Polling server", check_interval: 5, otp_webhook_enabled: false, api_check_status_url: "https://provider/status" }, { id: "hook", name: "Webhook server", check_interval: 2, otp_webhook_enabled: true, api_check_status_url: "https://provider/status" }] }
      : { find: () => ({ select() { return this; }, sort() { return this; }, lean: async () => [{ _id: "poll", name: "Polling server", check_interval: 5, otp_webhook_enabled: false, api_check_status_url: "https://provider/status" }, { _id: "hook", name: "Webhook server", check_interval: 2, otp_webhook_enabled: true, api_check_status_url: "https://provider/status" }] }) };
    const { router } = adminRouter(dbType, { Order, Server });
    const handler = router.stack.find(layer => layer.route?.path === "/polling-health").route.stack[0].handle;
    let result;
    await handler({}, { json(data) { result = data; }, status(code) { assert.fail(`unexpected ${code}`); } });
    assert.equal(result.servers[0].active_orders, 200);
    assert.equal(result.servers[0].polling_orders, 200);
    assert.equal(result.servers[0].polling_now, 4);
    assert.equal(result.servers[0].due_orders, 12);
    assert.equal(result.servers[0].waiting_for_poll_slot, 8);
    assert.equal(result.servers[0].poll_interval_seconds, 5);
    assert.equal(result.servers[0].polled_at_least_once, 190);
    assert.equal(result.servers[0].not_yet_polled, 10);
    assert.equal(result.servers[0].all_active_polled_once, false);
    assert.equal(result.servers[0].continuous_polling_misses, 20);
    assert.equal(result.servers[0].continuous_polling_ok, false);
    assert.equal(result.servers[0].required_checks_per_second, 40);
    assert.equal(result.servers[0].timing.average_cycle_ms, 500);
    assert.equal(result.servers[0].estimated_concurrency_required, 20);
    assert.equal(result.servers[1].active_orders, 200);
    assert.equal(result.servers[1].polling_enabled, false);
    assert.equal(result.servers[1].polled_at_least_once, 0);
    assert.equal(result.servers[1].all_active_polled_once, false);
    assert.equal(result.servers[1].required_checks_per_second, 0);
    assert.equal(result.servers[1].polling_orders, 0);
    assert.equal(result.servers[1].polling_now, 0);
    assert.equal(result.totals.active_orders, 400);
    assert.equal(result.totals.polling_orders, 200);
    assert.equal(result.totals.waiting_for_poll_slot, 8);
  });

  test(`${dbType}: admin polling logs apply server, date, failure type, order search and pagination filters`, async () => {
    const { Op } = require("sequelize");
    const observed = {};
    const logs = [{ _id: "log-1", id: 1, server_id: "server-1", server_name: "Provider One", order_id: "local-1",
      provider_order_id: "external-1", failure_type: "timeout", message: "Provider polling timed out", http_status: 408,
      attempts: 3, createdAt: new Date("2026-11-23T01:00:00Z") }];
    const ProviderPollFailure = dbType === "mysql" ? {
      count: async ({ where }) => { observed.filter = where; return 1; },
      findAll: async options => { observed.options = options; return logs; },
    } : {
      countDocuments: async filter => { observed.filter = filter; return 1; },
      find(filter) {
        observed.filter = filter;
        const query = {
          select(fields) { observed.fields = fields; return query; },
          sort(value) { observed.sort = value; return query; },
          skip(value) { observed.skip = value; return query; },
          limit(value) { observed.limit = value; return query; },
          lean: async () => logs,
        };
        return query;
      },
    };
    const { router } = adminRouter(dbType, {
      ProviderPollFailure,
      Server: dbType === "mysql"
        ? { findAll: async options => { observed.serverOptions = options; return [{ id: "server-1", name: "Provider One" }]; } }
        : { find: () => ({ select() { return this; }, sort() { return this; }, lean: async () => [{ _id: "server-1", name: "Provider One" }] }) },
    });
    const route = router.stack.find(layer => layer.route?.path === "/polling-logs").route;
    let result, statusCode;
    const res = { json(value) { result = value; }, status(code) { statusCode = code; return this; } };
    await route.stack[0].handle({ query: {
      page: "2", limit: "25", server_id: "server-1", from: "2026-11-23", to: "2026-11-23",
      failure_type: "timeout", q: "external+1",
    } }, res);
    assert.equal(statusCode, undefined);
    assert.equal(result.total, 1);
    assert.equal(result.page, 2);
    assert.equal(result.logs[0].order_id, "local-1");
    if (dbType === "mysql") {
      assert.equal(observed.options.limit, 25);
      assert.equal(observed.options.offset, 25);
      assert.equal(observed.filter.server_id, "server-1");
      assert.equal(observed.filter.failure_type, "timeout");
      assert.equal(new Date(observed.filter.createdAt[Op.gte]).toISOString(), "2026-11-22T18:30:00.000Z");
      assert.ok(observed.filter[Op.or]);
    } else {
      assert.equal(observed.skip, 25);
      assert.equal(observed.limit, 25);
      assert.equal(observed.filter.server_id, "server-1");
      assert.equal(observed.filter.failure_type, "timeout");
      assert.equal(observed.filter.createdAt.$gte.toISOString(), "2026-11-22T18:30:00.000Z");
      assert.ok(observed.filter.$or[1].provider_order_id.$regex.includes("\\+"));
    }
  });
}

for (const dbType of ["mysql", "mongodb"]) test(`${dbType}: admin can find orders by literal external ID with pagination and status filters`, async () => {
  const sift = require("sift").default;
  const records = [
    { order_id: "local-1", external_order_id: "provider.a+1", user_id: "u1", status: "active" },
    { order_id: "local-2", external_order_id: "provider.a+1", user_id: "u1", status: "completed" },
    { order_id: "local-3", external_order_id: "providerXa111", user_id: "u1", status: "active" },
    { order_id: "local-4", external_order_id: "provider.a+1", user_id: "u2", status: "active" },
    { order_id: "local-5", external_order_id: "e4f4b2e3e46a79666b2f07d8", user_id: "u1", status: "active" },
  ];
  const Order = {
    countDocuments: async filter => records.filter(sift(filter)).length,
    find(filter) {
      let offset = 0, size = 30;
      return { sort() { return this; }, skip(value) { offset = value; return this; }, limit(value) { size = value; return this; },
        lean: async () => records.filter(sift(filter)).slice(offset, offset + size) };
    },
  };
  const { router } = adminRouter(dbType, { Order, User: { find: () => ({ lean: async () => [] }) } });
  const handler = router.stack.find(layer => layer.route?.path === "/orders" && layer.route.methods.get).route.stack[0].handle;
  let result, statusCode;
  const res = { json(data) { result = data; }, status(code) { statusCode = code; return this; } };
  await handler({ query: { q: "provider.a+1", status: "active", user_id: "u1", limit: 1 } }, res);
  assert.equal(result.total, 1);
  assert.equal(result.orders[0].order_id, "local-1");
  assert.equal(result.orders[0].external_order_id, "provider.a+1");
  await handler({ query: { q: "e4f4b2e3e46a79666b2f07d8", status: "all" } }, res);
  assert.equal(result.total, 1);
  assert.equal(result.orders[0].order_id, "local-5");
  await handler({ query: { q: { $ne: "" } } }, res);
  assert.equal(statusCode, 400);
});

for (const dbType of ["mysql", "mongodb"]) {
  test(`${dbType}: server saves normalize mode values, preserve omitted flags and verify persistence`, async () => {
    let stored = { _id: "s1", name: "Provider", otp_webhook_enabled: "false", otp_webhook_secret: "preserved-secret" };
    let writes = 0, persist = true;
    const { router } = adminRouter(dbType, {
      Server: {
        findById: async () => ({ ...stored }),
        findByIdAndUpdate: async (_id, fields) => { writes++; if (persist) stored = { ...stored, ...fields }; return { ...stored, ...fields }; },
        create: async fields => { stored = { _id: "s1", ...fields }; return stored; },
      },
      Order: { update: async () => {}, updateMany: async () => {} },
    });
    const handler = router.stack.find(layer => layer.route?.path === "/servers/:id" && layer.route.methods.put).route.stack.at(-1).handle;
    const create = router.stack.find(layer => layer.route?.path === "/servers" && layer.route.methods.post).route.stack.at(-1).handle;
    let result, status;
    const response = { json(value) { result = value; }, status(value) { status = value; return this; } };
    const save = async flag => {
      status = 200;
      await handler({ params: { id: "s1" }, body: { country_id: "country", ...(flag === undefined ? {} : { otp_webhook_enabled: flag }) } }, response);
    };
    for (const flag of [true, "true", 1, "1", false, "false", 0, "0"]) {
      await save(flag);
      assert.equal(status, 200);
      assert.equal(stored.otp_webhook_enabled, [true, "true", 1, "1"].includes(flag));
    }
    stored.otp_webhook_enabled = "false";
    await save(undefined);
    assert.equal(stored.otp_webhook_enabled, false);
    const before = writes;
    await save("invalid");
    assert.equal(status, 400);
    assert.equal(writes, before);
    persist = false;
    await save(true);
    assert.equal(status, 400);
    assert.match(result.error, /mode was not saved/);
    persist = true;
    for (const flag of ["true", "false"]) {
      await create({ body: { country_id: "country", name: "Provider", otp_webhook_enabled: flag } }, response);
      assert.equal(status, 201);
      assert.equal(stored.otp_webhook_enabled, flag === "true");
    }
  });

  test(`${dbType}: changing server delivery mode reschedules its active orders`, async () => {
    const updates = [];
    let enabled = true;
    const { router } = adminRouter(dbType, {
      Server: {
        findById: async () => ({ _id: "s1", id: "s1", name: "Provider", otp_webhook_enabled: enabled, otp_webhook_secret: "preserved-secret" }),
        findByIdAndUpdate: async (_id, fields) => { enabled = fields.otp_webhook_enabled; return { _id: "s1", id: "s1", name: "Provider", ...fields }; },
      },
      Order: { update: async (...args) => updates.push(args), updateMany: async (...args) => updates.push(args) },
    });
    const handler = router.stack.find(layer => layer.route?.path === "/servers/:id" && layer.route.methods.put).route.stack.at(-1).handle;
    let result;
    const response = { json(value) { result = value; }, status() { return this; } };
    await handler({ params: { id: "s1" }, body: { country_id: "country", otp_webhook_enabled: false } }, response);
    assert.equal(result.otp_webhook_enabled, false);
    assert.equal(result.otp_webhook_secret, "preserved-secret");
    assert.equal(updates.length, 1);
    const filter = dbType === "mysql" ? updates[0][1].where : updates[0][0];
    assert.equal(filter.status, "active");
    const alternatives = dbType === "mysql" ? filter[require("sequelize").Op.or] : filter.$or;
    assert.deepEqual(alternatives, [{ server_id: "s1" }, { server_name: "Provider" }]);
    await handler({ params: { id: "s1" }, body: { country_id: "country", otp_webhook_enabled: false } }, response);
    assert.equal(updates.length, 1);
  });

  test(`${dbType}: editing the server interval updates active orders even when delivery mode is unchanged`, async () => {
    const updates = [];
    let stored = { _id: "s1", id: "s1", name: "Provider", check_interval: 30, otp_webhook_enabled: false, otp_webhook_secret: "secret" };
    const { router } = adminRouter(dbType, {
      Server: {
        findById: async () => ({ ...stored }),
        findByIdAndUpdate: async (_id, fields) => (stored = { ...stored, ...fields }),
      },
      Order: { update: async (...args) => updates.push(args), updateMany: async (...args) => updates.push(args) },
    });
    const handler = router.stack.find(layer => layer.route?.path === "/servers/:id" && layer.route.methods.put).route.stack.at(-1).handle;
    let status = 200;
    const res = { json() {}, status(value) { status = value; return this; } };
    const save = check_interval => handler({ params: { id: "s1" }, body: { country_id: "country", check_interval } }, res);
    await save(1);
    assert.equal(status, 200);
    assert.equal(updates.length, 1);
    const fields = dbType === "mysql" ? updates[0][0] : updates[0][1].$set;
    assert.equal(fields.check_interval, 1);
    assert.equal(fields.poll_lease_until, undefined);
    await save(1);
    assert.equal(updates.length, 1, "unchanged interval should not reschedule all active orders");
    for (const invalid of [0, -1, 1.5, 61, "invalid"]) {
      await save(invalid);
      assert.equal(status, 400);
    }
    assert.equal(updates.length, 1);
  });
}

test("admin Deposits includes existing promo credits while preserving search, status and user filters", async () => {
  const sift = require("sift").default;
  const records = [
    { type: "deposit", description: "Payment", status: "completed", user_id: "u1" },
    { type: "bonus", description: "Redeemed promo code: WELCOME", status: "completed", user_id: "u1" },
    { type: "bonus", description: "Referral bonus WELCOME", status: "completed", user_id: "u1" },
    { type: "bonus", description: "Redeemed promo code: WELCOME", status: "completed", user_id: "u2" },
    { type: "bonus", description: "Redeemed promo code: WELCOME", status: "failed", user_id: "u1" },
  ];
  const Transaction = {
    countDocuments: async filter => records.filter(sift(filter)).length,
    find(filter) {
      let offset = 0;
      const query = {
        sort: () => query,
        skip(value) { offset = value; return query; },
        limit: async limit => records.filter(sift(filter)).slice(offset, offset + limit),
      };
      return query;
    },
  };
  const { router } = adminRouter("mongodb", { Transaction });
  const handler = router.stack.find(layer => layer.route?.path === "/transactions").route.stack[0].handle;
  async function run(query) {
    let result;
    await handler({ query }, { json(data) { result = data; }, status() { return this; } });
    return result;
  }
  const deposits = await run({ type: "deposit", status: "completed", user_id: "u1", limit: 1 });
  assert.equal(deposits.total, 2);
  assert.equal(deposits.pages, 2);
  const promoPage = await run({ type: "deposit", status: "completed", user_id: "u1", limit: 1, page: 2 });
  assert.equal(promoPage.transactions[0].description, "Redeemed promo code: WELCOME");
  const search = await run({ type: "deposit", q: "WELCOME", status: "completed", user_id: "u1" });
  assert.equal(search.total, 1);
  assert.equal(search.transactions[0].type, "bonus");
  assert.equal((await run({ type: "bonus" })).total, 4);
});

for (const dbType of ["mongodb", "mysql"]) {
  test(`admin dashboard and analytics deposit totals include promo credits in ${dbType} mode`, async () => {
    const { Op } = require("sequelize");
    const observed = [];
    const Transaction = {
      aggregate: async pipeline => {
        observed.push(pipeline);
        if (pipeline[0].$match?.$or?.some(clause => clause.type === "bonus")) {
          return [{ total: 125, period: 25 }];
        }
        return [];
      },
      findAll: async options => {
        observed.push(options);
        if (options.where?.[Op.or]?.some(clause => clause.type === "bonus")) {
          if (options.group) return [];
          return [{ total: options.where.createdAt ? "25" : "125" }];
        }
        return [];
      },
    };
    const { router } = adminRouter(dbType, { Transaction });
    const route = router.stack.find(layer => layer.route?.path === "/analytics").route;
    let result;
    await route.stack[0].handle({ query: { range: "today" } }, {
      json(data) { result = data; }, status() { return this; },
    });
    assert.equal(result.metrics.totalDeposits, 125);
    assert.equal(result.period.deposits, 25);
    if (dbType === "mysql") {
      assert.ok(observed.some(query => query.where?.[Op.or]?.some(clause => clause.type === "bonus" && clause.description?.[Op.like] === "Redeemed promo code:%")));
    } else {
      assert.ok(observed.some(pipeline => pipeline[0].$match?.$or?.some(clause => clause.type === "bonus" && clause.description?.$regex === "^Redeemed promo code:")));
    }
  });
}

for (const dbType of ["mongodb", "mysql"]) {
  test(`admin dashboard all-time filter returns lifetime orders, users, deposits and revenue in ${dbType} mode`, async () => {
    const { router } = adminRouter(dbType);
    const handler = router.stack.find(layer => layer.route?.path === "/analytics").route.stack[0].handle;
    let result;
    await handler({ query: { range: "all" } }, {
      json(data) { result = data; }, status() { return this; },
    });
    assert.equal(result.period.label, "All time");
    assert.equal(result.period.orders, 12);
    assert.equal(result.period.successfulOrders, 7);
    assert.equal(result.period.users, 20);
    assert.equal(result.period.deposits, result.metrics.totalDeposits);
    assert.equal(result.period.revenue, result.metrics.totalRevenue);
  });

  test(`analytics returns total successful orders in ${dbType} mode`, async () => {
    const { router } = adminRouter(dbType);
    const route = router.stack.find(layer => layer.route?.path === "/analytics");
    let result;
    await route.route.stack[0].handle({}, { json(data) { result = data; }, status() { return this; } });
    assert.equal(result.metrics.successfulOrders, 7);
    assert.equal(result.metrics.totalOrders, 12);
    assert.equal(result.metrics.activeOrders, 3);
    assert.equal(result.metrics.successRate, 7 / 12);
    assert.equal(result.period.label, "Today");
    assert.equal(result.period.successfulOrders, 7);
    assert.equal(result.period.revenue, 0);
  });
}

for (const dbType of ["mongodb", "mysql"]) {
  test(`${dbType}: analytics returns top ten OTP buyers for the selected period`, async () => {
    const { Op } = require("sequelize");
    const selectedStart = new Date(-86400000), selectedEnd = new Date(0);
    const buyers = Array.from({ length: 10 }, (_, index) => ({
      user_id: `user-${index + 1}`, username: `buyer${index + 1}`,
      display_name: `Buyer ${index + 1}`, email: `buyer${index + 1}@example.test`, otp_orders: 20 - index,
    }));
    let result, topBuyerQuery;
    const User = {
      countDocuments: async () => 20,
      aggregate: async () => [],
      findAll: async options => {
        if (options.where?.id) {
          assert.deepEqual([...options.where.id[Op.in]], buyers.map(buyer => buyer.user_id));
          return buyers.map(({ user_id, ...user }) => ({ id: user_id, ...user }));
        }
        return [];
      },
    };
    const Order = dbType === "mysql" ? {
      count: async options => options?.where?.status === "active" ? 3 : 7,
      findAll: async options => {
        if (options.group?.includes("user_id")) {
          topBuyerQuery = options;
          return buyers.map(buyer => ({ user_id: buyer.user_id, otp_orders: String(buyer.otp_orders) }));
        }
        if (options.group?.[0] === "status") return [];
        return [];
      },
    } : {
      countDocuments: async filter => filter?.$and || filter?.$or ? 7 : 12,
      aggregate: async pipeline => {
        if (pipeline.some(stage => stage.$group?.otp_orders)) {
          topBuyerQuery = pipeline;
          return buyers.map(buyer => ({ ...buyer }));
        }
        if (pipeline[0]?.$project?.normalizedStatus) return [{ _id: "completed", count: 7 }, { _id: "active", count: 3 }];
        if (pipeline.some(stage => stage.$group?.orders)) return [{ orders: 12, active: 3 }];
        return [];
      },
    };
    const Transaction = dbType === "mysql"
      ? { findAll: async () => [] }
      : { aggregate: async () => [] };
    const { router } = adminRouter(dbType, { Order, User, Transaction });
    const handler = router.stack.find(layer => layer.route?.path === "/analytics").route.stack[0].handle;
    await handler({ query: { range: "yesterday" } }, {
      json(data) { result = data; }, status() { return this; },
    });

    assert.equal(result.topOtpBuyers.length, 10);
    assert.deepEqual(result.topOtpBuyers.map(buyer => buyer.otp_orders), buyers.map(buyer => buyer.otp_orders));
    assert.equal(result.topOtpBuyers[0].display_name, "Buyer 1");
    assert.equal(result.topOtpBuyers[0].email, "buyer1@example.test");
    if (dbType === "mysql") {
      assert.equal(topBuyerQuery.limit, 10);
      assert.equal(topBuyerQuery.where.createdAt[Op.gte].getTime(), selectedStart.getTime());
      assert.equal(topBuyerQuery.where.createdAt[Op.lt].getTime(), selectedEnd.getTime());
      assert.ok(topBuyerQuery.where[Op.or], "only orders with a saved OTP count");
    } else {
      const match = topBuyerQuery[0].$match.$and;
      assert.equal(match[1].createdAt.$gte.getTime(), selectedStart.getTime());
      assert.equal(match[1].createdAt.$lt.getTime(), selectedEnd.getTime());
      assert.equal(topBuyerQuery.find(stage => stage.$limit)?.$limit, 10);
      const lookup = topBuyerQuery.find(stage => stage.$lookup)?.$lookup;
      assert.equal(lookup.from, "users");
      assert.equal(lookup.let.orderUserId.$convert.input, "$_id");
      assert.equal(lookup.let.orderUserId.$convert.to, "objectId");
      assert.ok(lookup.pipeline.some(stage => stage.$match?.$expr?.$eq?.[0] === "$_id"), "join converts the string stored on orders to User._id");
    }

    await handler({ query: { range: "all" } }, {
      json(data) { result = data; }, status() { return this; },
    });
    assert.equal(result.period.label, "All time");
    if (dbType === "mysql") {
      assert.equal(topBuyerQuery.where.createdAt, undefined);
    } else {
      assert.equal(topBuyerQuery[0].$match.createdAt, undefined);
      assert.ok(topBuyerQuery[0].$match.$or, "all-time ranking keeps the saved-OTP filter without a date bound");
    }
  });
}

for (const dbType of ["mongodb", "mysql"]) {
  test(`${dbType}: OTP received on an active multi-OTP order appears in revenue and success metrics`, async () => {
    const { Op } = require("sequelize");
    const successQueries = [];
    let Order;
    if (dbType === "mysql") {
      Order = {
        count: async options => {
          if (options?.where?.[Op.or]) { successQueries.push(options.where); return 1; }
          return 1;
        },
        findAll: async options => {
          if (options.where?.[Op.or]) {
            successQueries.push(options.where);
            if (options.group) return [{ service_name: "WhatsApp", get: field => field === "count" ? 1 : 12 }];
            return [{ total: "12" }];
          }
          if (options.group?.[0] === "status") return [{ status: "active", get: () => 1 }];
          return [];
        },
      };
    } else {
      const successFilter = filter => filter?.$or?.some(branch => branch.otp || branch.all_otps)
        || filter?.$and?.some(branch => branch.$or?.some(candidate => candidate.otp || candidate.all_otps));
      Order = {
        countDocuments: async filter => { if (successFilter(filter)) { successQueries.push(filter); return 1; } return 1; },
        aggregate: async pipeline => {
          const match = pipeline[0]?.$match;
          const otpRevenueQuery = match && successFilter(match);
          if (pipeline[0]?.$project?.normalizedStatus) return [{ _id: "active", count: 1 }];
          if (pipeline.some(stage => stage.$group?.orders)) return [{ orders: 1, active: 1 }];
          if (otpRevenueQuery && pipeline.some(stage => stage.$group?.total)) return [{ total: 12, period: 12 }];
          if (otpRevenueQuery && pipeline.some(stage => stage.$group?.revenue)) return [{ _id: "WhatsApp", count: 1, revenue: 12 }];
          return [];
        },
      };
    }
    const { router } = adminRouter(dbType, { Order });
    const handler = router.stack.find(layer => layer.route?.path === "/analytics").route.stack[0].handle;
    let result;
    await handler({ query: { range: "today" } }, {
      json(data) { result = data; }, status() { return this; },
    });
    assert.equal(result.metrics.totalRevenue, 12);
    assert.equal(result.period.revenue, 12);
    assert.equal(result.metrics.successfulOrders, 1);
    assert.equal(result.period.successfulOrders, 1);
    assert.equal(result.metrics.activeOrders, 1);
    assert.equal(result.period.averageRevenuePerOrder, 12);
    assert.ok(Math.abs(result.period.revenuePerMinute - (12 / 1440)) < 1e-12);
    assert.ok(successQueries.length > 0);
    if (dbType === "mysql") assert.ok(successQueries.some(where => where[Op.or].some(branch => branch.otp || branch.all_otps)));
    else assert.ok(successQueries.some(filter => filter.$or || filter.$and));
  });
}

test("admin event route is behind admin authorization", () => {
  const { router, authorized } = adminRouter("mongodb");
  const authIndex = router.stack.findIndex(layer => layer.handle === authorized);
  const streamIndex = router.stack.findIndex(layer => layer.route?.path === "/events");
  assert.ok(authIndex >= 0 && streamIndex > authIndex);
});

test("user failure and CSV routes enforce admin middleware, user ownership scope and filter validation", async () => {
  const userId = "6b0d3e0b585d2f7ddf7d9933";
  const calls = [];
  const adminUserDiagnostics = {
    async failureBreakdown(input) { calls.push(["failures", input]); if (input.query.from_time === "bad") throw new Error("Invalid from time"); return { total_failures: 1, recent: [] }; },
    async streamFailureCsv(input) { calls.push(["failure-csv", input]); input.res.setHeader("Content-Type", "text/csv"); input.res.end(); },
    async streamOrdersCsv(input) { calls.push(["orders-csv", input]); input.res.setHeader("Content-Type", "text/csv"); input.res.end(); },
  };
  const user = { findById: () => ({ select: async () => ({ _id: userId }) }) };
  const { router, authorized } = adminRouter("mongodb", { User: user, adminUserDiagnostics });
  const response = () => ({ statusCode: 200, headers: {}, status(code) { this.statusCode = code; return this; }, json(data) { this.body = data; return this; },
    setHeader(key, value) { this.headers[key] = value; }, end() { this.ended = true; } });
  const invoke = async (routePath, query = {}) => {
    const route = router.stack.find(layer => layer.route?.path === routePath);
    assert.ok(route);
    const authIndex = router.stack.findIndex(layer => layer.handle === authorized);
    assert.ok(router.stack.indexOf(route) > authIndex);
    const res = response();
    await route.route.stack[0].handle({ params: { id: userId }, query }, res);
    return res;
  };
  const failures = await invoke("/users/:id/failures", { range: "today", from_time: "09:00", to_time: "10:00" });
  assert.equal(failures.statusCode, 200);
  assert.equal(calls[0][1].userId, userId);
  assert.equal(calls[0][1].query.from_time, "09:00");
  const bad = await invoke("/users/:id/failures", { from_time: "bad" });
  assert.equal(bad.statusCode, 400);
  const failureCsv = await invoke("/users/:id/failures.csv", { range: "yesterday" });
  const ordersCsv = await invoke("/users/:id/orders.csv", { range: "date", date: "2026-11-30" });
  assert.equal(failureCsv.headers["Content-Type"], "text/csv");
  assert.equal(ordersCsv.headers["Content-Type"], "text/csv");
  assert.deepEqual(calls.slice(-2).map(([name]) => name), ["failure-csv", "orders-csv"]);
});

test("revenue breakdown is admin-only, uncached by browsers and validates requests", async () => {
  let failure = null;
  const { router, authorized } = adminRouter("mongodb", { getRevenueBreakdown: async query => {
    if (failure) throw new Error(failure);
    return { period: query.range, users: [] };
  } }, { console: { error() {} } });
  const authIndex = router.stack.findIndex(layer => layer.handle === authorized);
  const index = router.stack.findIndex(layer => layer.route?.path === "/revenue-breakdown");
  assert.ok(authIndex >= 0 && index > authIndex);
  const handler = router.stack[index].route.stack[0].handle;
  const response = () => ({ code: 200, headers: {},
    setHeader(key, value) { this.headers[key] = value; },
    status(code) { this.code = code; return this; }, json(data) { this.data = data; } });
  const success = response();
  await handler({ query: { range: "all" } }, success);
  assert.equal(success.headers["Cache-Control"], "no-store");
  assert.equal(success.data.period, "all");
  for (const message of ["Invalid revenue pagination", "Invalid analytics date", "private database failure"]) {
    failure = message; const res = response();
    await handler({ query: {} }, res);
    assert.equal(res.code, message.startsWith("Invalid") ? 400 : 500);
    if (res.code === 500) assert.equal(res.data.error, "Could not load revenue breakdown");
  }
});

for (const dbType of ["mongodb", "mysql"]) {
  test(`${dbType}: coverage badge requires all currently active polling orders to have a durable provider timestamp`, async () => {
    for (const [active, polled, mode, expected] of [[200, 200, false, true], [200, 199, false, false], [0, 0, false, false], [200, 200, true, false]]) {
      const server = { id: "s", _id: "s", name: "Coverage", check_interval: 3,
        api_check_status_url: "https://provider/status", otp_webhook_enabled: mode };
      const Order = dbType === "mysql"
        ? { findAll: async options => {
          assert.match(options.attributes[1][0].val, /last_provider_poll_at IS NOT NULL/);
          return [{ active, polled }];
        }, count: async () => 0 }
        : { aggregate: async pipeline => {
          assert.match(JSON.stringify(pipeline), /last_provider_poll_at/);
          assert.match(JSON.stringify(pipeline), /\$type/);
          return [{ active, polled }];
        }, countDocuments: async () => 0 };
      const Server = dbType === "mysql" ? { findAll: async () => [server] }
        : { find: () => ({ select() { return this; }, sort() { return this; }, lean: async () => [server] }) };
      const { router } = adminRouter(dbType, { Order, Server });
      const handler = router.stack.find(layer => layer.route?.path === "/polling-health").route.stack[0].handle;
      let data;
      await handler({}, { json(value) { data = value; }, status(code) { assert.fail(`unexpected ${code}`); } });
      assert.equal(data.servers[0].all_active_polled_once, expected);
      assert.equal(data.totals.all_active_polled_once, expected);
    }
  });
}

test("coverage UI renders OK only for verified full coverage and N/A for webhook servers", () => {
  const html = source("views/admin/polling-logs.html");
  const fn = html.slice(html.indexOf("    function pollCoverageHtml"), html.indexOf("    window.loadPollingHealth"));
  const browser = {};
  vm.runInNewContext(fn, browser);
  assert.match(browser.pollCoverageHtml({ polling_enabled: true, active_orders: 10, polled_at_least_once: 10, all_active_polled_once: true }), />OK</);
  assert.match(browser.pollCoverageHtml({ polling_enabled: true, active_orders: 10, polled_at_least_once: 9, all_active_polled_once: false }), />Pending</);
  assert.match(browser.pollCoverageHtml({ polling_enabled: true, active_orders: 0 }), /No active orders/);
  assert.match(browser.pollCoverageHtml({ polling_enabled: false }), />N\/A</);
  assert.match(browser.pollContinuityHtml({ polling_enabled: true, active_orders: 10, continuous_polling_misses: 0 }), />OK</);
  assert.match(browser.pollContinuityHtml({ polling_enabled: true, active_orders: 10, continuous_polling_misses: 3 }), /MISSES: 3/);
});

test("admin users table displays the active order count returned by its list API", () => {
  const html = source("views/admin/users.html");
  assert.match(html, /<th>Active Orders<\/th>/);
  assert.match(html, /data-label="Active Orders"[^\n]*u\.active_orders/);
  assert.match(html, /colspan="7"/);
});

test("modified browser scripts and inline admin scripts parse", () => {
  new vm.Script(source("public/js/admin-live.js"));
  for (const file of ["index", "orders", "users", "transactions", "analytics"]) {
    const html = source(`views/admin/${file}.html`);
    assert.ok(html.includes('/js/admin-live.js?v=1'));
    for (const match of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
      if (!/src\s*=|application\/ld\+json/.test(match[1])) new vm.Script(match[2], { filename: `${file}.html` });
    }
  }
  for (const file of ["buy", "orders", "api-docs", "admin/servers", "admin/polling-logs"]) {
    const html = source(`views/${file}.html`);
    for (const match of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
      if (!/src\s*=|application\/ld\+json/.test(match[1])) new vm.Script(match[2], { filename: `${file}.html` });
    }
  }
  const orderDetail = source("views/order-detail.html");
  assert.ok(orderDetail.includes("modern-otp-received-at"));
  assert.ok(orderDetail.includes("event?.message === m"));
  for (const match of orderDetail.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
    if (!/src\s*=|application\/ld\+json/.test(match[1])) new vm.Script(match[2], { filename: "order-detail.html" });
  }
  assert.match(orderDetail, /o\.can_rebuy && !o\.rebuy_order_id/);
  assert.match(orderDetail, /o\.can_rebuy_after_cancel/);
  assert.match(source("views/admin/servers.html"), /id="srv-rebuy-url"/);
  assert.match(source("views/admin/index.html"), /<option value="all">All time<\/option>/);
  for (const file of ["index", "analytics"]) {
    assert.match(source(`views/admin/${file}.html`), /href="\/admin\/transactions\?type=deposit&amp;status=completed">Details<\/a>/);
  }
  assert.match(source("views/admin/transactions.html"), /URLSearchParams\(window\.location\.search\)/);
  assert.match(source("views/admin/transactions.html"), /status=\$\{txStatus\}/);
});

test("order pages load their reference renderer even with cached main.js missing the helper", () => {
  for (const file of ["admin/orders", "admin/user-detail", "orders", "order-detail"]) {
    const html = source(`views/${file}.html`);
    const context = vm.createContext({});
    // A browser with an older cached shared bundle has no order reference helper.
    vm.runInContext("function copyToClipboard() {}", context);
    const renderPosition = html.indexOf("${orderReferencesHtml(o)}");
    assert.ok(renderPosition > 0, file);
    const dependencies = [...html.slice(0, renderPosition).matchAll(/<script\b([^>]*)src="([^"]+)"([^>]*)><\/script>/g)];
    const references = dependencies.find(match => match[2] === "/js/order-references.js?v=1");
    assert.ok(references, `${file} loads the renderer before using it`);
    assert.ok(!/\b(async|defer|module)\b/.test(references[1] + references[3]), file);
    const sharedIndex = dependencies.findIndex(match => match[2].startsWith("/js/main.js"));
    assert.ok(sharedIndex >= 0 && sharedIndex < dependencies.indexOf(references), file);
    vm.runInContext(source("public/js/order-references.js"), context);
    context.o = { order_id: "local-1", external_order_id: "provider-2" };
    const expression = html.slice(renderPosition).match(/^\$\{(orderReferencesHtml\(o\))\}/)[1];
    const rendered = vm.runInContext(expression, context);
    assert.ok(rendered.includes("local-1"), file);
    assert.ok(rendered.includes("provider-2"), file);
    // The same script also works alongside the shared helper in newer bundles.
    vm.runInContext(source("public/js/main.js").split("const API =")[0], context);
    vm.runInContext(source("public/js/order-references.js"), context);
    assert.equal(vm.runInContext(expression, context), rendered, file);
  }
});

test("order cards preserve local numbers starting with 91 when displaying and copying", () => {
  const html = source("views/order-detail.html");
  let copied;
  const browser = {
    isCheckerSupported: () => false, getServiceIcon: () => "", fmtMoney: () => "",
    orderReferencesHtml: () => "", renderInitialModernTimers: () => "",
    copyText: value => { copied = value; },
  };
  browser.window = browser;
  const context = vm.createContext(browser);
  vm.runInContext(html.match(/window\.getModernUIHTML = function[\s\S]*?\n    };/)[0], context);
  vm.runInContext(html.match(/window\.copyPhone = function[^\n]+/)[0], context);
  const cases = [
    ["9142683082", "9142683082", "9142683082"],
    [9142683082, "9142683082", "9142683082"],
    ["9876543210", "9876543210", "9876543210"],
    ["919142683082", "+919142683082", "9142683082"],
    ["+919142683082", "+919142683082", "9142683082"],
    ["+441234567890", "+441234567890", "+441234567890"],
    ["", "Pending...", ""],
  ];
  for (const [phone, display, expectedCopy] of cases) {
    for (const index of [null, 1]) {
      const card = browser.getModernUIHTML({ order_id: "ORD-TEST", phone, status: "active", all_otps: [], createdAt: new Date() }, index);
      assert.ok(card.includes(`<div class="modern-phone-number">${display}</div>`), String(phone));
      const copyAction = card.match(/onclick="([^"]+)" title="Copy Number"/)[1];
      vm.runInContext(copyAction, context);
      assert.equal(copied, expectedCopy, String(phone));
    }
  }
});

test("displaying and copying provider IDs escapes attribute and HTML characters", () => {
  const context = vm.createContext({});
  vm.runInContext(source("public/js/order-references.js"), context);
  const html = context.orderReferencesHtml({ order_id: "local-1", external_order_id: '\"><img src=x onerror=alert(1)>' });
  assert.ok(html.includes("External order ID"));
  assert.ok(html.includes("local-1"));
  assert.ok(html.includes("&quot;&gt;&lt;img"));
  assert.ok(html.includes("copyToClipboard(this.dataset.orderReference)"));
  assert.ok(!html.includes("<img"));
});
