const { test } = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { spawnSync } = require("node:child_process");

test("polling concurrency defaults high for I/O parallelism and caps unsafe values", () => {
  const modulePath = path.join(__dirname, "..", "utils/pollingConfig.js");
  const readConfig = value => {
    const script = `process.env.ORDER_POLL_CONCURRENCY = ${JSON.stringify(value)}; console.log(require(${JSON.stringify(modulePath)}).POLL_CONCURRENCY)`;
    const result = spawnSync(process.execPath, ["-e", script], { encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    return Number(result.stdout.trim());
  };
  assert.equal(readConfig(undefined), 256);
  assert.equal(readConfig("512"), 512);
  assert.equal(readConfig("1024"), 1024);
  assert.equal(readConfig("9000"), 4096);
  assert.equal(readConfig("0"), 256);
});

test("wallet queue serializes one user but lets different users proceed independently", async () => {
  const { runWalletTask } = load("utils/walletQueue.js");
  let active = 0, peak = 0, release;
  const gate = new Promise(resolve => { release = resolve; });
  const running = Array.from({ length: 30 }, () => runWalletTask("same", async () => {
    active++; peak = Math.max(peak, active);
    await gate;
    active--;
  }));
  await Promise.resolve();
  assert.equal(active, 1);
  await assert.rejects(runWalletTask("same", async () => "cleanup", { background: true }), /WALLET_BUSY/);
  let otherFinished = false;
  await runWalletTask("other", async () => { otherFinished = true; });
  assert.equal(otherFinished, true);
  release();
  await Promise.all(running);
  assert.equal(peak, 1);
  await assert.rejects(runWalletTask("same", async () => { throw Error("rollback"); }), /rollback/);
  assert.equal(await runWalletTask("same", async () => "recovered"), "recovered");
  assert.equal(await runWalletTask("same", async () => "cleanup", { background: true }), "cleanup");
});

test("wallet queue bounds bursts and releases capacity after rejected work", async () => {
  const { runWalletTask } = load("utils/walletQueue.js");
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const running = Array.from({ length: 256 }, () => runWalletTask("busy", () => gate));
  await assert.rejects(runWalletTask("busy", () => "overflow"), /WALLET_BUSY/);
  release(); await Promise.all(running);
  assert.equal(await runWalletTask("busy", async () => "ok"), "ok");
});

test("API authentication coalesces concurrent reads, then reads bans, balances and key revocations afresh", async () => {
  const { lookupApiUser } = load("utils/apiUserLookup.js");
  let reads = 0, release, current = { _id: "owner", balance: 20, is_banned: false };
  const User = { findOne() {
    reads++;
    return { select(fields) { assert.equal(fields, "_id balance is_banned discounts"); return this; },
      lean: () => new Promise(resolve => { release = () => resolve(current); }) };
  } };
  const requests = Array.from({ length: 100 }, () => lookupApiUser(User, "secret-test-key", "mongodb"));
  assert.equal(reads, 1);
  release(); assert.ok((await Promise.all(requests)).every(user => user.balance === 20));
  current = { _id: "owner", balance: 4, is_banned: true };
  const banned = lookupApiUser(User, "secret-test-key", "mongodb");
  release(); assert.equal((await banned).is_banned, true);
  current = null;
  const revoked = lookupApiUser(User, "secret-test-key", "mongodb");
  release(); assert.equal(await revoked, null);
  assert.equal(reads, 3);
});

test("failed API authentication lookups do not poison future requests", async () => {
  const { lookupApiUser } = load("utils/apiUserLookup.js");
  let fail = true;
  const User = { findOne: async () => { if (fail) throw Error("database unavailable"); return { _id: "owner", balance: 5 }; } };
  await assert.rejects(lookupApiUser(User, "key", "mysql"), /database unavailable/);
  fail = false;
  assert.equal((await lookupApiUser(User, "key", "mysql")).balance, 5);
});

test("full provider SMS wins over extracted codes without treating protocol messages as SMS", () => {
  const { providerSms } = require("../utils/providerSms");
  const sms = "Your login code is 001234. Valid for 10 minutes.\nDo not share: example.test #token";
  for (const body of [
    { otp: "001234", sms }, { code: "001234", message: sms },
    { otp: "001234", data: { sms } }, { status: "completed", data: { message: sms } },
    { status: "success", text: sms }, { code: "001234", full_sms: sms },
    { otp_code: "001234", sms_text: sms }, { verification_code: "001234", sms_message: sms },
  ]) assert.equal(providerSms(body), sms);
  assert.equal(providerSms({ status: "waiting", message: "Waiting for SMS" }), null);
  assert.equal(providerSms({ status: "cancelled", code: "NO_ACTIVATION", message: "Order ended" }), null);
  assert.equal(providerSms({ status: "error", code: 500, message: "Server error" }), null);
  assert.equal(providerSms({ status: "success", otp: "001234", message: "SUCCESS" }), "001234");
  assert.equal(providerSms({ otp: "", code: "001234" }), "001234");
});

function load(file, dependencies = {}, extra = {}) {
  const module = { exports: {} };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, "..", file), "utf8"), {
    module, Date, console, require: name => name in dependencies ? dependencies[name] : require(name), ...extra,
  });
  return module.exports;
}

test("polling timings report recent cycle duration and expire old samples", () => {
  const metrics = load("utils/pollingMetrics.js");
  const start = 100000;
  metrics.recordPollingCycle({ server_id: "scale" }, 500, start);
  metrics.recordPollingCycle({ server_id: "scale" }, 1500, start + 1000);
  const snapshot = metrics.getPollingMetrics({ _id: "scale" }, start + 2000);
  assert.equal(snapshot.sampled_cycles, 2);
  assert.equal(snapshot.average_cycle_ms, 1000);
  assert.equal(snapshot.cycles_per_second, 1);
  assert.equal(snapshot.scope, "this_process");
  metrics.recordProviderRequest({ _id: "scale" }, 250, start + 1000);
  const transport = metrics.getPollingMetrics({ _id: "scale" }, start + 2000);
  assert.equal(transport.average_cycle_ms, 1000);
  assert.equal(transport.average_provider_http_ms, 250);
  assert.equal(transport.provider_requests_per_second, 0.5);
  assert.equal(metrics.getPollingMetrics({ _id: "unknown" }), null);
  const expired = metrics.getPollingMetrics({ _id: "scale" }, start + 61000);
  assert.equal(expired.sampled_cycles, 0);
  assert.equal(expired.average_cycle_ms, null);
  metrics.recordPollingCycle({ server_name: "legacy" }, 250, start);
  assert.equal(metrics.getPollingMetrics({ _id: "new-id", name: "legacy" }, start + 1000).average_cycle_ms, 250);
});

test("provider poll coverage callback only fires for real HTTP requests, not cooldown or webhook short-circuits", async () => {
  let requests = 0, observed = 0;
  const provider = load("utils/providerApi.js", {
    "./batchedLog": { createBatchedLog: () => () => {} },
    "./pollingMetrics": { recordProviderRequest() {} },
  }, {
    __dirname: path.join(__dirname, "..", "utils"), setTimeout, clearTimeout, AbortSignal,
    fetch: async () => { requests++; return { status: 429, ok: false, text: async () => "Too many requests" }; },
  });
  const server = { _id: "coverage-server", api_check_status_url: "https://provider.test/coverage?id=$id" };
  await provider.checkStatus(server, "first", { onRequest() { observed++; } });
  await provider.checkStatus(server, "second", { onRequest() { observed++; } });
  await provider.checkStatus({ ...server, otp_webhook_enabled: true }, "third", { onRequest() { observed++; } });
  assert.equal(requests, 1);
  assert.equal(observed, 1);
});

test("concurrent API middleware requests share one settings read and invalidation rejects stale cache writes", async () => {
  const pending = [];
  const cache = load("utils/settingsCache.js", { "../models/Setting": { find: () => new Promise(resolve => pending.push(resolve)) } });
  const requests = Array.from({ length: 100 }, () => cache.getCachedSettings());
  assert.equal(pending.length, 1);
  cache.clearSettingsCache();
  const refreshed = cache.getCachedSettings();
  assert.equal(pending.length, 2);
  pending[1]([{ key: "maintenance_mode", value: true }]);
  assert.equal((await refreshed).maintenance_mode, true);
  pending[0]([{ key: "maintenance_mode", value: false }]);
  await Promise.all(requests);
  assert.equal((await cache.getCachedSettings()).maintenance_mode, true);
  assert.equal(pending.length, 2);
});

test("failed settings reads release the shared request so the next request can retry", async () => {
  let calls = 0;
  const cache = load("utils/settingsCache.js", { "../models/Setting": { find: async () => {
    if (++calls === 1) throw new Error("Database unavailable");
    return [{ key: "maintenance_mode", value: false }];
  } } });
  await cache.getCachedSettings();
  assert.equal((await cache.getCachedSettings()).maintenance_mode, false);
  assert.equal(calls, 2);
});

test("service cache evicts old user/search keys, expires entries, and preserves scoped invalidation", () => {
  let now = 0;
  const cache = load("utils/apiCache.js", {}, { Date: class extends Date { static now() { return now; } } });
  for (let i = 0; i < 1000; i++) cache.setToCache(`services_user_${i}`, { user: i });
  assert.equal(cache.getFromCache("services_user_899"), null);
  assert.equal(cache.getFromCache("services_user_900").user, 900);
  assert.equal(cache.getFromCache("services_user_999").user, 999);
  cache.setToCache("countries", ["in"]);
  cache.clearCache("services_");
  assert.equal(cache.getFromCache("services_user_999"), null);
  assert.deepEqual(cache.getFromCache("countries"), ["in"]);
  now = 60000;
  assert.equal(cache.getFromCache("countries"), null);
  cache.setToCache("services_fresh", "new");
  assert.equal(cache.getFromCache("services_fresh"), "new");
  cache.clearCache();
  assert.equal(cache.getFromCache("services_fresh"), null);
});

test("gateway timing identifies the blocked stage without credentials or changing a response", () => {
  let now = 0, timer, cleared = false;
  const logs = [];
  const { trackGatewayTiming } = load("utils/apiTiming.js", {}, {
    Date: class extends Date { static now() { return now; } },
    setTimeout: callback => { timer = callback; return 1; }, clearTimeout: () => { cleared = true; },
    console: { warn: (...args) => logs.push(args) },
  });
  const req = { path: "/stubs/handler_api.php", method: "GET", query: { action: "getNumber", api_key: "private-key", id: "private-order" } };
  const headers = {};
  const res = Object.assign(new EventEmitter(), { setHeader: (name, value) => { headers[name] = value; }, writeHead() { this.headersSent = true; return this; } });
  let next = false;
  trackGatewayTiming(req, res, () => { next = true; });
  assert.equal(next, true);
  now = 50; req.apiTiming.mark("provider_getNumber");
  now = 8000; timer();
  const pending = JSON.parse(logs[0][1]);
  assert.equal(pending.outcome, "still_pending");
  assert.equal(pending.stage, "provider_getNumber");
  assert.equal(pending.stages_ms.provider_getNumber, 7950);
  assert.equal(res.headersSent, undefined);
  now = 9000; res.writeHead(200); res.emit("finish"); res.emit("close");
  assert.equal(cleared, true);
  assert.equal(logs.length, 2);
  assert.match(headers["Server-Timing"], /provider_getNumber;dur=8950/);
  assert.ok(headers["X-Request-ID"]);
  assert.doesNotMatch(JSON.stringify(logs), /private-key|private-order|api_key/);
});

test("API lookup index migration is additive and skips existing SQL indexes", async () => {
  const { ensureApiQueryIndexes } = require("../utils/apiQueryIndexes");
  const existing = new Set(), writes = [];
  const sequelize = { query: async (sql, options) => {
    if (options) return existing.has(options.replacements.name) ? [{ INDEX_NAME: options.replacements.name }] : [];
    writes.push(sql);
    existing.add(sql.match(/CREATE INDEX `([^`]+)`/)[1]);
  } };
  await ensureApiQueryIndexes({ DB_TYPE: "mysql", sequelize });
  await ensureApiQueryIndexes({ DB_TYPE: "mysql", sequelize });
  assert.equal(writes.length, 7);
  assert.ok(writes.every(sql => sql.startsWith("CREATE INDEX")));
  assert.ok(writes[0].includes("`api_key`"));
  assert.ok(writes[1].includes("`external_order_id`"));
  assert.ok(writes[2].includes("`price`"));
  assert.match(writes[3], /\(`status`, `next_check_at`, `id`\)/);
  assert.match(writes[4], /\(`server_id`, `provider_order_id`\)/);
  assert.match(writes[5], /\(`user_id`, `provider_order_id`, `createdAt`\)/);
  assert.match(writes[6], /\(`server_name`, `provider_order_id`\)/);
});

test("MongoDB watcher index covers status, scheduled time and stable queue ordering", async () => {
  const { ensureApiQueryIndexes } = require("../utils/apiQueryIndexes");
  const writes = [];
  const model = { collection: { indexes: async () => [], createIndex: async (fields, options) => writes.push({ fields, options }) } };
  await ensureApiQueryIndexes({ DB_TYPE: "mongodb", models: { User: model, Order: model, Service: model } });
  const queue = writes.find(write => write.options.name === "idx_orders_due_queue");
  assert.deepEqual(queue.fields, { status: 1, next_check_at: 1, _id: 1 });
  assert.deepEqual(writes.find(write => write.options.name === "idx_orders_user_provider_created_desc").fields,
    { user_id: 1, provider_order_id: 1, createdAt: -1 });
});

test("MongoDB lookup index reuses an existing equivalent index regardless of name", async () => {
  const { ensureApiQueryIndexes } = require("../utils/apiQueryIndexes");
  const writes = [];
  const emptyCollection = { indexes: async () => [], createIndex: async (fields, options) => writes.push({ fields, options }) };
  const orderCollection = {
    indexes: async () => [
      { name: "_id_", key: { _id: 1 } },
      { name: "server_id_1_provider_order_id_1", key: { server_id: 1, provider_order_id: 1 } },
    ],
    createIndex: async (fields, options) => writes.push({ fields, options }),
  };
  await ensureApiQueryIndexes({ DB_TYPE: "mongodb", models: {
    User: { collection: emptyCollection },
    Order: { collection: orderCollection },
    Service: { collection: emptyCollection },
  } });
  assert.equal(writes.some(write => write.options.name === "idx_orders_server_provider"), false);
  assert.ok(writes.some(write => write.options.name === "idx_orders_due_queue"));
});

for (const legacyKey of [
  { user_id: 1, provider_order_id: 1 },
  { user_id: 1, provider_order_id: 1, createdAt: 1 },
]) {
  test(`MongoDB startup preserves a conflicting legacy provider index and reruns safely (${JSON.stringify(legacyKey)})`, async () => {
    const { ensureApiQueryIndexes } = require("../utils/apiQueryIndexes");
    const existing = [{ name: "idx_orders_user_provider", key: legacyKey }], writes = [];
    const orderCollection = {
      indexes: async () => existing,
      createIndex: async (key, options) => {
        assert.ok(!existing.some(index => index.name === options.name), "never overwrite an existing named index");
        writes.push({ key, name: options.name });
        existing.push({ key, name: options.name });
      },
      dropIndex() { assert.fail("startup must not drop indexes"); },
    };
    const other = { indexes: async () => [], createIndex: async () => {} };
    const options = { DB_TYPE: "mongodb", models: {
      User: { collection: other }, Order: { collection: orderCollection }, Service: { collection: other },
    } };
    await ensureApiQueryIndexes(options);
    const count = writes.length;
    await ensureApiQueryIndexes(options);
    assert.equal(writes.length, count, "a second startup must reuse the new index");
    const provider = writes.filter(index => index.name === "idx_orders_user_provider_created_desc");
    assert.equal(provider.length, 1);
    assert.deepEqual(provider[0].key, { user_id: 1, provider_order_id: 1, createdAt: -1 });
    assert.deepEqual(existing[0], { name: "idx_orders_user_provider", key: legacyKey });
  });
}

test("MongoDB provider index reuses an equivalent key under its legacy name", async () => {
  const { ensureApiQueryIndexes } = require("../utils/apiQueryIndexes");
  const writes = [];
  const order = { indexes: async () => [{
    name: "idx_orders_user_provider", key: { user_id: 1, provider_order_id: 1, createdAt: -1 },
  }], createIndex: async (key, options) => writes.push({ key, name: options.name }) };
  const other = { indexes: async () => [], createIndex: async () => {} };
  await ensureApiQueryIndexes({ DB_TYPE: "mongodb", models: {
    User: { collection: other }, Order: { collection: order }, Service: { collection: other },
  } });
  assert.equal(writes.some(index => index.name === "idx_orders_user_provider_created_desc"), false);
});

test("Mongoose model auto-indexing uses the same conflict-free provider index name as startup", () => {
  const mongoose = new (require("mongoose").Mongoose)();
  const Order = load("models/Order.js", {
    mongoose,
    "../utils/money": {},
    "../utils/db": { DB_TYPE: "mongodb" },
  });
  const index = Order.schema.indexes().find(([, options]) => options.name === "idx_orders_user_provider_created_desc");
  assert.ok(index);
  assert.deepEqual({ ...index[0] }, { user_id: 1, provider_order_id: 1, createdAt: -1 });
  assert.equal(Order.schema.indexes().some(([, options]) => options.name === "idx_orders_user_provider"), false);
});

test("startup failures survive immediate exit and redact MongoDB credentials in stderr and app.log", t => {
  const directory = fs.mkdtempSync(path.join(require("node:os").tmpdir(), "otpsite-startup-test-"));
  const logFile = path.join(directory, "app.log");
  t.after(() => { if (fs.existsSync(logFile)) fs.unlinkSync(logFile); fs.rmdirSync(directory); });
  const script = `const { reportStartupFailure } = require(${JSON.stringify(path.join(__dirname, "..", "utils/startupFailure.js"))});
    console.error = () => {};
    reportStartupFailure(new Error("Index conflict connecting to mongodb://test-user:private-password@localhost/test"), { logFile: ${JSON.stringify(logFile)} });
    process.exit(1);`;
  const result = spawnSync(process.execPath, ["-e", script], { encoding: "utf8" });
  assert.equal(result.status, 1);
  const file = fs.readFileSync(logFile, "utf8");
  for (const output of [result.stderr, file]) {
    assert.match(output, /STARTUP_FATAL/);
    assert.match(output, /Index conflict/);
    assert.match(output, /\[MongoDB URI redacted\]/);
    assert.doesNotMatch(output, /private-password|test-user/);
  }
});

test("file logging batches bursts and bounds outstanding writes when disk is slow", async () => {
  const jobs = [], writes = [], completions = [];
  const { createBatchedLog } = load("utils/batchedLog.js", {}, {
    setTimeout(callback) { jobs.push(callback); return 1; },
  });
  const append = createBatchedLog((batch, done) => { writes.push(batch); completions.push(done); });
  for (let i = 0; i < 100; i++) append(`request ${i}\n`);
  assert.equal(writes.length, 0);
  assert.equal(jobs.length, 1);
  jobs.shift()();
  assert.equal(writes.length, 1);
  assert.ok(writes[0].includes("request 99\n"));
  for (let i = 0; i < 20000; i++) append("x".repeat(1000) + "\n");
  assert.equal(writes.length, 1, "never append concurrently while disk is blocked");
  assert.equal(jobs.length, 0);
  completions.shift()();
  while (jobs.length) { jobs.shift()(); completions.shift()(); }
  assert.ok(writes.slice(1).every(batch => Buffer.byteLength(batch) <= 64 * 1024));
  assert.ok(writes.reduce((sum, batch) => sum + Buffer.byteLength(batch), 0) < 300 * 1024);
  assert.match(writes.join(""), /Dropped \d+ lines/);
  append("recovered\n"); jobs.shift()(); completions.shift()();
  assert.equal(writes.at(-1), "recovered\n");
});

test("file logging keeps accepting messages after append failures and truncates oversized records", () => {
  const jobs = [], writes = [];
  let failed = false;
  const { createBatchedLog } = load("utils/batchedLog.js", {}, {
    setTimeout(callback) { jobs.push(callback); return 1; },
  });
  const append = createBatchedLog((batch, done) => {
    if (!failed) { failed = true; throw new Error("disk unavailable"); }
    writes.push(batch); done();
  });
  append("first\n"); jobs.shift()();
  append("a".repeat(500000)); jobs.shift()();
  assert.match(writes[0], / \[truncated\]\n$/);
  assert.ok(Buffer.byteLength(writes[0]) < 64 * 1024);
});
