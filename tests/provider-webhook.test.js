const { test } = require("node:test");
const assert = require("node:assert/strict");
const { createHmac } = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const express = require("express");
const root = path.resolve(__dirname, "..");
const source = name => fs.readFileSync(path.join(root, name), "utf8");

function load(file, dependencies, extra = {}) {
  const module = { exports: {} };
  vm.runInNewContext(source(file), { module, exports: module.exports, Date,
    console: { info() {}, warn() {}, error() {} },
    require: name => name in dependencies ? dependencies[name] : name === "../public/js/provider-mode" ? require("../public/js/provider-mode") : require(name),
    ...extra,
  }, { filename: file });
  return module.exports;
}

async function fixture(t, dbType = "mongodb") {
  const serverConfig = { _id: "server-a", name: "Provider A", is_active: true, otp_webhook_enabled: true,
    otp_webhook_secret: "webhook-secret", api_key: "provider-api-key" };
  const orders = [], notifications = [], adminNotifications = [], callbacks = [], services = new Map();
  const matches = (row, filter) => Object.entries(filter).every(([key, value]) => {
    if (key === "$or") return value.some(branch => matches(row, branch));
    if (key === "$and") return value.every(branch => matches(row, branch));
    if (value && typeof value === "object" && "$in" in value) return value.$in.includes(row[key]);
    if (value && typeof value === "object" && "$ne" in value) return Array.isArray(row[key])
      ? !row[key].includes(value.$ne) : row[key] !== value.$ne;
    return Array.isArray(row[key]) ? row[key].includes(value) : row[key] === value;
  });
  const wrap = row => row && Object.assign({ ...row }, {
    set(fields) { Object.assign(this, fields); },
    async save() { Object.assign(row, this); return this; },
  });
  const Order = {
    async findOne(filter) { return wrap(orders.find(row => matches(row, filter))); },
    async findById(id) { return wrap(orders.find(row => row._id === id)); },
    find(filter) { return { sort: () => ({ limit: async n => orders.filter(row => matches(row, filter)).slice(-n).reverse().map(wrap) }) }; },
    async findOneAndUpdate(filter, update) {
      const row = orders.find(row => matches(row, filter));
      if (!row) return null;
      Object.assign(row, update.$set);
      if (update.$addToSet) row.all_otps.push(update.$addToSet.all_otps);
      if (update.$push?.otp_events) row.otp_events.push(update.$push.otp_events);
      return wrap(row);
    },
  };
  let transactionTail = Promise.resolve();
  const withTransaction = fn => {
    const result = transactionTail.then(() => fn({}));
    transactionTail = result.catch(() => {});
    return result;
  };
  const Callback = {
    async findOne(filter) { return callbacks.find(row => matches(row, filter)) || null; },
    async create(data) {
      if (callbacks.some(row => row.dedupe_key === data.dedupe_key)) { const error = new Error("duplicate"); error.code = 11000; throw error; }
      const row = { _id: `callback-${callbacks.length}`, attempts: 0, ...data }; callbacks.push(row); return row;
    },
    async findOneAndUpdate(filter, update) {
      const row = callbacks.find(row => matches(row, filter)); if (!row) return null;
      if (update.$inc) for (const [key, value] of Object.entries(update.$inc)) row[key] = Number(row[key] || 0) + value;
      if (update.$set) Object.assign(row, update.$set);
      return row;
    },
    find(filter) { return { sort: () => ({ limit: async n => callbacks.filter(row => matches(row, filter)).slice(0, n) }), limit: async n => callbacks.filter(row => matches(row, filter)).slice(0, n) }; },
  };
  const Server = { findById: async id => String(id) === String(serverConfig._id) ? serverConfig : null, findOne: async () => null };
  const orderMatcher = load("utils/providerWebhookMatch.js", {
    "../models/Order": Order,
    "../models/Service": { findById: async id => services.get(String(id)) || null },
  });
  const sms = load("utils/orderSms.js", {
    "../models/Order": Order, "../models/User": {}, "../models/Country": {},
    "../models/UserWebhook": { findOne: async () => null },
    "./db": { DB_TYPE: dbType, withTransaction },
    "./customerWebhook": {}, "./realtimeEmitter": { emitToUser: (...args) => notifications.push(args) },
    "./adminRealtime": { notifyAdminChange: () => adminNotifications.push(true) },
  });
  const queue = load("utils/providerWebhookQueue.js", {
    "../models/ProviderWebhookCallback": Callback, "../models/Order": Order, "../models/Server": Server,
    "./orderSms": sms, "./providerWebhookMatch": orderMatcher,
  });
  let beforeRetryCallback = null;
  const productionRetryCallback = queue.retryCallback;
  queue.retryCallback = (...args) => beforeRetryCallback
    ? beforeRetryCallback(productionRetryCallback, ...args)
    : productionRetryCallback(...args);
  const router = load("routes/providerWebhook.js", {
    "../models/Server": Server,
    "../models/Order": Order, "../utils/orderSms": sms,
    "../utils/providerWebhookQueue": queue,
    "../utils/providerWebhookMatch": orderMatcher,
  }, { setImmediate });
  const app = express(), logs = [];
  app.use(load("utils/webhookLogging.js", {}, { console: { info: (...args) => logs.push(args) } }).logProviderWebhook);
  app.use(express.json({ verify: (req, res, buf) => { req.rawBody = buf.toString("utf8"); } }));
  let maintenance = false;
  // Execute the production API policy and maintenance middleware so request
  // bursts and maintenance exemptions exercise the deployed middleware.
  const main = source("server.js");
  vm.runInNewContext(main.slice(main.indexOf("// API request policy:"), main.indexOf("// Database Health Check Middleware")), {
    app,
    require: name => name === "./utils/maintenance" ? { isMaintenanceOn: async () => maintenance } : { decodeToken: () => null },
  });
  vm.runInNewContext(main.slice(main.indexOf("// Provider callbacks authenticate"), main.indexOf("// Private operational endpoint")), {
    app, require: () => router,
  });
  app.get("/api/customer-test", (_, res) => res.json({ ok: true }));
  const listener = app.listen(0, "127.0.0.1");
  await new Promise(resolve => listener.once("listening", resolve));
  t.after(() => new Promise(resolve => { listener.close(resolve); listener.closeAllConnections(); }));
  const base = `http://127.0.0.1:${listener.address().port}`;
  const send = async (body, headers = { authorization: "Bearer webhook-secret" }, server = "server-a") => {
    const raw = typeof body === "string" ? body : JSON.stringify(body);
    const response = await fetch(`${base}/api/provider/webhook/${server}`, {
      method: "POST", headers: { "content-type": "application/json", ...headers }, body: raw,
    });
    const text = await response.text();
    let parsed; try { parsed = JSON.parse(text); } catch { parsed = text; }
    return { status: response.status, body: parsed };
  };
  const add = (fields = {}) => {
    const row = { _id: `db-${orders.length}`, order_id: `local-${orders.length}`, external_order_id: `external-${orders.length}`,
      server_id: "server-a", server_name: "Provider A", user_id: "owner", status: "active", otp: "", all_otps: [],
      otp_events: [],
      multi_otp_enabled: false, cost: 4, ...fields };
    orders.push(row);
    return row;
  };
  return { send, add, serverConfig, orders, callbacks, notifications, adminNotifications, base, Order, queue, services, logs,
    beforeRetryCallback: callback => { beforeRetryCallback = callback; }, maintenance: value => { maintenance = value; } };
}

for (const dbType of ["mysql", "mongodb"]) {
  for (const idField of ["order_id", "orderId", "external_order_id"]) {
    test(`${dbType}: provider ID in ${idField} saves the OTP once and acknowledges retries`, async t => {
      const f = await fixture(t, dbType), order = f.add();
      const payload = { [idField]: order.external_order_id, otp: "001234" };
      assert.equal((await f.send(payload)).status, 200);
      assert.equal(order.otp, "001234");
      assert.equal(order.status, "completed");
      assert.equal(order.refund_issued, true);
      assert.deepEqual(Array.from(order.all_otps), ["001234"]);
      assert.equal(order.otp_events.length, 1);
      assert.equal(order.otp_events[0].message, "001234");
      assert.ok(Number.isFinite(new Date(order.otp_events[0].received_at).getTime()));
      const retry = await f.send(payload);
      assert.equal(retry.status, 200);
      assert.equal(retry.body.duplicate, true);
      assert.equal(f.notifications.length, 1);
    });
  }
}

test("SMS Candy HMAC verifies the exact raw body with the configured API key or webhook secret", async t => {
  const f = await fixture(t);
  for (const key of ["provider-api-key", "webhook-secret"]) {
    const order = f.add();
    const body = ` { "orderId": "${order.external_order_id}", "code": "001234", "event": "sms.received" } `;
    const signature = createHmac("sha256", key).update(body).digest("hex");
    assert.equal((await f.send(body + " ", { "x-smscandy-signature": signature })).status, 401);
    assert.equal(order.otp, "");
    const accepted = await f.send(body, { "x-smscandy-signature": signature });
    assert.equal(accepted.status, 200);
    assert.equal(order.otp, "001234");
  }
});

test("missing, incorrect and malformed credentials never save an OTP", async t => {
  const f = await fixture(t), order = f.add();
  for (const headers of [{}, { authorization: "Bearer wrong" }, { "x-smscandy-signature": "bad-signature" },
    { "x-smscandy-signature": "0".repeat(64) }]) {
    const result = await f.send({ orderId: order.external_order_id, code: "001234" }, headers);
    assert.equal(result.status, 401);
    assert.equal(result.body.code, "INVALID_WEBHOOK_AUTH");
  }
  assert.equal(order.otp, "");
  assert.equal(f.notifications.length, 0);
});

test("authenticated malformed JSON and missing fields return 400", async t => {
  const f = await fixture(t);
  assert.equal((await f.send("{bad json")).status, 400);
  assert.equal((await f.send({ external_order_id: "client-id" })).status, 400);
  assert.equal(f.callbacks.length, 0);
});

test("legacy provider dashboard ID resolves through provider_order_id", async t => {
  const f = await fixture(t), order = f.add({ external_order_id: "client-stable-id", provider_order_id: "provider-dashboard-id" });
  const result = await f.send({ external_order_id: "provider-dashboard-id", otp: "001234" });
  assert.equal(result.status, 200);
  assert.equal(order.otp, "001234");
  assert.equal(result.body.order_id, "provider-dashboard-id");
});

test("callback before order mapping is durably queued and delivered when mapping appears", async t => {
  const f = await fixture(t);
  const payload = { external_order_id: "stable-client-order", otp: "001234" };
  const accepted = await f.send(payload);
  assert.equal(accepted.status, 200);
  assert.equal(accepted.body.queued, true);
  assert.equal(f.callbacks.length, 1);
  assert.equal(f.callbacks[0].state, "pending");

  const order = f.add({ external_order_id: payload.external_order_id });
  assert.equal(await f.queue.retryForOrder(order), 1);
  assert.equal(order.otp, payload.otp);
  assert.equal(order.status, "completed");
  assert.equal(f.callbacks[0].state, "matched");
  assert.equal((await f.send(payload)).status, 200);
  assert.deepEqual(order.all_otps, [payload.otp]);
});

test("queued callback is rechecked in the background when the order commits during the lookup race", async t => {
  const f = await fixture(t);
  const payload = { external_order_id: "commit-race-provider-id", otp: "001234" };
  let order;
  f.beforeRetryCallback(async (retryCallback, callbackId, server) => {
    // Simulate the allocation transaction committing after the first order
    // lookup but before the webhook performs its post-queue retry.
    order = f.add({ external_order_id: payload.external_order_id, provider_order_id: payload.external_order_id });
    return retryCallback(callbackId, server);
  });
  const result = await f.send(payload);
  assert.equal(result.status, 200);
  assert.equal(result.body.queued, true);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(order.otp, payload.otp);
  assert.equal(order.status, "completed");
  assert.equal(f.callbacks[0].state, "matched");
});

test("unmatched callback response does not wait for background order matching", async t => {
  const f = await fixture(t);
  const payload = { external_order_id: "slow-background-match", otp: "001234" };
  let order;
  f.beforeRetryCallback(async (retryCallback, callbackId, server) => {
    await new Promise(resolve => setTimeout(resolve, 150));
    order = f.add({ external_order_id: payload.external_order_id, provider_order_id: payload.external_order_id });
    return retryCallback(callbackId, server);
  });
  const started = Date.now();
  const result = await f.send(payload);
  const responseTime = Date.now() - started;
  assert.equal(result.status, 200);
  assert.equal(result.body.queued, true);
  assert.ok(responseTime < 130, `response waited ${responseTime}ms for the delayed matcher`);
  await new Promise(resolve => setTimeout(resolve, 180));
  assert.equal(order.otp, payload.otp);
  assert.equal(f.callbacks[0].state, "matched");
});

test("getNumber does not send an external_order_id parameter", async () => {
  const provider = require("../utils/providerApi"), originalFetch = global.fetch;
  let requestedUrl = "";
  try {
    global.fetch = async url => {
      requestedUrl = String(url);
      return { ok: true, status: 200, text: async () => "ACCESS_NUMBER:provider-dashboard-id:919000000000" };
    };
    const result = await provider.getNumber({ api_get_number_url: "https://provider.example/get?service={service}&country={country}&external_order_id={external_order_id}", retry_count: 1 },
      "wa", "22", { externalOrderId: "CLIENT-ORDER-123" });
    assert.equal(result.api_order_id, "provider-dashboard-id");
    assert.doesNotMatch(requestedUrl, /[?&]external_order_id=/);
  } finally { global.fetch = originalFetch; }
});

test("valid credentials distinguish polling mode and a disabled server from invalid authentication", async t => {
  const f = await fixture(t), order = f.add();
  f.serverConfig.otp_webhook_enabled = false;
  let result = await f.send({ order_id: order.external_order_id, otp: "001234" });
  assert.equal(result.status, 403);
  assert.equal(result.body.code, "WEBHOOK_DISABLED");
  f.serverConfig.otp_webhook_enabled = true;
  f.serverConfig.is_active = false;
  result = await f.send({ order_id: order.external_order_id, otp: "001234" });
  assert.equal(result.body.code, "SERVER_DISABLED");
  assert.equal(order.otp, "");
});

test("provider callbacks accept explicit enabled representations and reject disabled strings", async t => {
  const f = await fixture(t);
  for (const enabled of [true, 1, "1", "true", " TRUE "]) {
    f.serverConfig.otp_webhook_enabled = enabled;
    const order = f.add();
    assert.equal((await f.send({ external_order_id: order.external_order_id, otp: "001234" })).status, 200, String(enabled));
    assert.equal(order.otp, "001234");
  }
  for (const disabled of [false, 0, "0", "false", " FALSE ", null, undefined, "", "unexpected", {}]) {
    f.serverConfig.otp_webhook_enabled = disabled;
    const order = f.add();
    const result = await f.send({ external_order_id: order.external_order_id, otp: "001234" });
    assert.equal(result.body.code, "WEBHOOK_DISABLED", String(disabled));
    assert.equal(order.otp, "");
  }
});

test("Servers page displays normalized modes, verifies save responses and retains failed edits", async () => {
  const elements = new Map(), messages = [], saves = [];
  const element = id => {
    if (!elements.has(id)) elements.set(id, { value: "", checked: false, style: {}, classList: { remove() {} },
      setAttribute() {}, getAttribute() {}, innerHTML: "", textContent: "" });
    return elements.get(id);
  };
  let stored = { _id: "server-a", name: "Provider", country_id: "country-a", otp_webhook_enabled: "false" };
  let persist = true, closes = 0;
  const context = vm.createContext({
    location: { origin: "https://example.test" },
    document: { getElementById: element, querySelectorAll: () => [] },
    requireAdmin: async () => false, openModal() {}, closeModal() { closes++; },
    toast: (message, type) => messages.push({ message, type }),
    API: {
      get: async url => url.includes("countries") ? [{ _id: "country-a", name: "India" }] : [stored],
      put: async (_url, body) => { saves.push(body); if (persist) stored = { ...stored, ...body }; return stored; },
    },
  });
  context.window = context;
  vm.runInContext(source("public/js/provider-mode.js"), context);
  const html = source("views/admin/servers.html");
  assert.ok(html.indexOf('/js/provider-mode.js?v=1') < html.indexOf('ProviderMode.isProviderWebhookEnabled'));
  for (const script of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
    if (!/src\s*=/.test(script[1])) vm.runInContext(script[2], context);
  }
  await vm.runInContext("loadData()", context);
  context.openEdit("server-a");
  assert.equal(element("srv-delivery-mode").value, "polling", '"false" does not display as enabled');
  element("srv-delivery-mode").value = "webhook";
  await context.saveServer();
  assert.equal(saves[0].otp_webhook_enabled, true);
  assert.equal(stored.otp_webhook_enabled, true);
  await vm.runInContext("loadData()", context);
  context.openEdit("server-a");
  assert.equal(element("srv-delivery-mode").value, "webhook");
  persist = false;
  element("srv-delivery-mode").value = "polling";
  const closedBefore = closes;
  await context.saveServer();
  assert.equal(closes, closedBefore);
  assert.equal(messages.at(-1).type, "error");
  assert.match(messages.at(-1).message, /mode was not saved/);
  assert.equal(element("save-btn").disabled, false);
});

test("customer API accepts more than 1,000 requests in a minute, including parallel requests", { timeout: 15000 }, async t => {
  const f = await fixture(t);
  let accepted = 0;
  for (let batch = 0; batch < 34; batch++) {
    const responses = await Promise.all(Array.from({ length: 30 }, () => fetch(`${f.base}/api/customer-test`)));
    for (const response of responses) {
      assert.equal(response.status, 200);
      assert.equal(response.headers.get("ratelimit-limit"), null);
      assert.deepEqual(await response.json(), { ok: true });
      accepted++;
    }
  }
  assert.equal(accepted, 1020);
});

test("callbacks remain available during maintenance while customer buying is paused", async t => {
  const f = await fixture(t);
  assert.equal((await fetch(`${f.base}/api/customer-test`)).status, 200);
  f.maintenance(true);
  assert.equal((await fetch(`${f.base}/api/customer-test`)).status, 503);
  const order = f.add();
  assert.equal((await f.send({ orderId: order.external_order_id, otp: "001234" })).status, 200);
  assert.equal(order.status, "completed");
});

test("foreign, ambiguous, mismatched and refunded orders are never updated", async t => {
  const f = await fixture(t);
  // Reused provider names must not allow an order from another server to match.
  const foreign = f.add({ server_id: "other-server", server_name: "Provider A" });
  assert.equal((await f.send({ orderId: foreign.external_order_id, otp: "001234" })).status, 200);
  assert.equal(f.callbacks.length, 1);
  assert.equal(await f.queue.retryPendingCallbacks(100), 0);
  assert.equal(f.callbacks[0].state, "pending");
  assert.equal(foreign.otp, "");
  const first = f.add(), second = f.add({ external_order_id: first.external_order_id });
  assert.equal((await f.send({ orderId: first.external_order_id, otp: "001234" })).status, 409);
  assert.equal((await f.send({ local_order_id: first.order_id, external_order_id: "different", otp: "001234" })).body.code, "ORDER_ID_MISMATCH");
  const refunded = f.add({ status: "refunded" });
  assert.equal((await f.send({ orderId: refunded.external_order_id, otp: "001234" })).status, 409);
  assert.equal((await f.send({ local_order_id: refunded.order_id, otp: "001234" })).body.code, "ORDER_NOT_ACTIVE");
  assert.equal(f.notifications.length, 0);
  assert.equal(second.otp, "");
});

test("a late callback for a cancelled activation is not assigned to a newer active order with the same provider ID", async t => {
  const f = await fixture(t);
  const externalId = "late-cancelled-activation";
  const cancelled = f.add({ external_order_id: externalId, provider_order_id: externalId, status: "cancelled" });
  const active = f.add({ external_order_id: externalId, provider_order_id: externalId, status: "active" });
  const result = await f.send({ external_order_id: externalId, otp: "001234" });
  assert.equal(result.status, 200);
  assert.equal(result.body.queued, true);
  assert.equal(result.body.ambiguous, true);
  assert.equal(cancelled.otp, "");
  assert.equal(active.otp, "");
  assert.equal(f.callbacks.length, 1);
  assert.equal(f.callbacks[0].state, "pending");
});

test("callback matches a legacy order through its linked service after its server name changed", async t => {
  const f = await fixture(t);
  const order = f.add({ server_id: "", server_name: "Old provider name", service_id: "legacy-service" });
  f.services.set("legacy-service", { server_id: "server-a" });
  const result = await f.send({ external_order_id: order.external_order_id, otp: "001234" });
  assert.equal(result.status, 200);
  assert.equal(result.body.queued, undefined);
  assert.equal(order.otp, "001234");
  assert.equal(order.status, "completed");
});

test("queued callback replay resolves a legacy order through its linked service", async t => {
  const f = await fixture(t);
  const externalId = "queued-legacy-provider-id";
  await f.queue.saveUnmatchedCallback(f.serverConfig, externalId, "001234", {});
  const original = f.add({ external_order_id: externalId, provider_order_id: externalId,
    server_id: "", server_name: "Old provider name", service_id: "legacy-service" });
  f.services.set("legacy-service", { server_id: "server-a" });
  assert.equal(await f.queue.retryPendingCallbacks(100), 1);
  assert.equal(original.otp, "001234");
  assert.equal(original.status, "completed");
  assert.equal(f.callbacks[0].state, "matched");
});

test("queued callback refuses a reused provider ID without an explicit rebuy chain", async t => {
  const f = await fixture(t);
  const externalId = "reused-activation";
  await f.queue.saveUnmatchedCallback(f.serverConfig, externalId, "001234", {});
  const retired = f.add({ external_order_id: externalId, provider_order_id: externalId, status: "cancelled" });
  const active = f.add({ external_order_id: externalId, provider_order_id: externalId, status: "active" });
  assert.equal(await f.queue.retryPendingCallbacks(100), 0);
  assert.equal(retired.otp, "");
  assert.equal(active.otp, "");
  assert.equal(f.callbacks[0].state, "pending");
});

test("queued callback matches a reused provider ID only through an explicit rebuy chain", async t => {
  const f = await fixture(t);
  const externalId = "reused-rebuy-activation";
  await f.queue.saveUnmatchedCallback(f.serverConfig, externalId, "001234", {});
  const retired = f.add({ external_order_id: externalId, provider_order_id: externalId, status: "cancelled" });
  const active = f.add({ external_order_id: externalId, provider_order_id: externalId, status: "active", rebuy_of: retired.order_id });
  retired.rebuy_order_id = active.order_id;
  assert.equal(await f.queue.retryPendingCallbacks(100), 1);
  assert.equal(retired.otp, "");
  assert.equal(active.otp, "001234");
  assert.equal(f.callbacks[0].matched_order_id, active.order_id);
});

for (const dbType of ["mongodb", "mysql"]) test(`${dbType}: parallel distinct callbacks cannot overwrite the first OTP on a single-OTP order`, async t => {
  const f = await fixture(t, dbType), order = f.add();
  const [first, second] = await Promise.all([
    f.send({ external_order_id: order.external_order_id, otp: "111111" }),
    f.send({ external_order_id: order.external_order_id, otp: "222222" }),
  ]);
  assert.ok([200, 409].includes(first.status), JSON.stringify(first));
  assert.ok([200, 409].includes(second.status), JSON.stringify(second));
  assert.ok(["111111", "222222"].includes(order.otp));
  assert.deepEqual(Array.from(order.all_otps), [order.otp]);
  assert.equal(order.status, "completed");
});

test("parallel callbacks for separate orders save each OTP to its matching activation", async t => {
  const f = await fixture(t);
  const first = f.add(), second = f.add();
  const results = await Promise.all([
    f.send({ external_order_id: first.external_order_id, otp: "111111" }),
    f.send({ external_order_id: second.external_order_id, otp: "222222" }),
  ]);
  assert.deepEqual(results.map(result => result.status), [200, 200]);
  assert.equal(first.otp, "111111");
  assert.equal(second.otp, "222222");
  assert.deepEqual(Array.from(first.all_otps), ["111111"]);
  assert.deepEqual(Array.from(second.all_otps), ["222222"]);
});

test("a received OTP is durably attached to its matching order before admin revenue is invalidated", async t => {
  const f = await fixture(t);
  const first = f.add({ external_order_id: "activation-first", cost: 9 });
  const second = f.add({ external_order_id: "activation-second", cost: 14 });
  const result = await f.send({ external_order_id: second.external_order_id, otp: "002468" });
  assert.equal(result.status, 200);
  assert.equal(second.otp, "002468");
  assert.deepEqual(Array.from(second.all_otps), ["002468"]);
  assert.equal(second.status, "completed");
  assert.equal(first.otp, "");
  assert.equal(f.adminNotifications.length, 1);
});

test("provider webhook accepts concurrent bursts above 1,000 callbacks per minute", { timeout: 15000 }, async t => {
  const f = await fixture(t), order = f.add();
  const payload = { external_order_id: order.external_order_id, otp: "001234" };
  const responses = [];
  for (let i = 0; i < 1020; i++) responses.push(await f.send(payload));
  assert.equal(responses.length, 1020);
  assert.ok(responses.every(result => result.status >= 200 && result.status < 300));
  assert.equal(order.otp, payload.otp);
  assert.deepEqual(order.all_otps, [payload.otp]);
});

test("multi-OTP callbacks retain every distinct code and ignore the previous rebuy's SMS", async t => {
  const f = await fixture(t), order = f.add({ multi_otp_enabled: true, rebuy_ignored_otps: ["old-code"] });
  assert.equal((await f.send({ orderId: order.external_order_id, code: "old-code" })).body.ignored, true);
  for (const code of ["001234", "005678", "001234"]) {
    assert.equal((await f.send({ orderId: order.external_order_id, code })).status, 200);
  }
  assert.deepEqual(order.all_otps, ["001234", "005678"]);
  assert.equal(order.status, "active");
  assert.equal(f.notifications.length, 2);
});

test("a concurrent refund cannot produce a false acknowledgement for an unsaved OTP", async t => {
  const f = await fixture(t), order = f.add();
  f.Order.findOneAndUpdate = async () => { order.status = "refunded"; return null; };
  const result = await f.send({ orderId: order.external_order_id, otp: "001234" });
  assert.equal(result.status, 409);
  assert.equal(result.body.code, "OTP_NOT_SAVED");
  assert.equal(order.otp, "");
  assert.equal(f.notifications.length, 0);
});

test("terminal logs include webhook data and response while excluding credentials and other requests", async t => {
  const f = await fixture(t), order = f.add();
  await fetch(`${f.base}/api/customer-test?api_key=private-key`);
  assert.equal(f.logs.length, 0);
  await f.send({ orderId: order.external_order_id, code: "001234", api_key: "private-key", secret: "hidden" });
  await f.send({ orderId: order.external_order_id, code: "001234" }, {});
  assert.equal(f.logs.length, 2);
  const success = JSON.parse(f.logs[0][1]);
  assert.equal(success.http_status, 200);
  assert.equal(success.data.code, "001234");
  assert.equal(success.response.received, true);
  assert.equal(success.response.otp, "001234");
  const failure = JSON.parse(f.logs[1][1]);
  assert.equal(failure.http_status, 401);
  assert.equal(failure.response.code, "INVALID_WEBHOOK_AUTH");
  assert.doesNotMatch(JSON.stringify(f.logs), /webhook-secret|private-key|hidden|authorization/i);
});

test("terminal filter allows only webhook/callback messages and suppresses slow API warnings", () => {
  const output = [];
  const target = Object.fromEntries(["log", "info", "debug", "warn", "error"].map(method =>
    [method, (...args) => output.push({ method, args })]));
  require("../utils/terminalLogger").installTerminalLogging(target);
  target.log("HEADERS:", { Accept: "application/json" });
  target.info("Order Monitor: Syncing orders");
  target.debug("Provider URL containing a secret");
  target.info("[Provider webhook]", "OTP_SAVED");
  target.log("[OmniPay Deposit Callback]", "credited");
  target.warn("Provider failed");
  target.error("Database disconnected");
  target.warn("[Slow API request]", '{"outcome":"client_disconnected"}');
  target.warn("[Provider webhook]", "ORDER_NOT_FOUND");
  target.error("[Customer webhook]", "Callback failed");
  assert.deepEqual(output.map(item => item.method), ["info", "log", "warn", "error"]);
  assert.ok(output.every(item => /webhook|callback/i.test(item.args[0])));
});

test("read-only webhook diagnosis distinguishes absent, local, database and renamed-server IDs", async () => {
  const { diagnoseProviderWebhook } = require("../utils/providerWebhookDiagnosis");
  const rows = [
    { _id: "111111111111111111111111", order_id: "ORD-1", external_order_id: "external-1", server_name: "Current", status: "active" },
    { _id: "222222222222222222222222", order_id: "ORD-2", external_order_id: "external-2", server_name: "Old name", service_id: "service-1", status: "active" },
  ];
  const dependencies = {
    Server: { findById: async () => ({ _id: "server-1", name: "Current", is_active: true, otp_webhook_enabled: true, api_key: "private" }) },
    Order: { find: filter => ({ select: () => ({ limit: async () => rows.filter(row =>
      filter.$or.some(branch => Object.entries(branch).every(([key, value]) => row[key] === value))) }) }) },
    Transaction: { find: () => ({ select: () => ({ limit: async () => [{ status: "completed" }] }) }) },
    Service: { findById: async () => ({ server_id: "server-1" }) }, dbType: "mongodb",
  };
  const report = await diagnoseProviderWebhook(dependencies, "server-1", ["missing", "ORD-1", rows[0]._id, "external-1", "external-2"]);
  assert.equal(report.results[0].diagnosis, "NO_SAVED_ORDER_FOR_THIS_ID");
  assert.deepEqual(report.results[1].matches[0].matches_by, ["order_id"]);
  assert.deepEqual(report.results[2].matches[0].matches_by, ["database_id"]);
  assert.equal(report.results[3].diagnosis, "ACTIVE_EXTERNAL_ORDER_MATCH");
  assert.equal(report.results[4].diagnosis, "POSSIBLE_SERVER_RENAME");
  assert.doesNotMatch(JSON.stringify(report), /private|api_key|otp|phone/);
});

test("provider allocation diagnosis prints matching IDs without exposing URLs, credentials, phones or OTPs", () => {
  const { diagnoseProviderLog } = require("../utils/providerWebhookDiagnosis");
  const report = diagnoseProviderLog([
    'getNumber | URL=https://provider.example?api_key=private | RESP=ACCESS_NUMBER:provider-id:919123456789',
    'getNumber | URL=https://provider.example?api_key=private | RESP={"data":{"orderId":"nested-id","number":"919123456789","secret":"private"}}',
    'getNumber | URL=https://provider.example | RESP=ACCESS_NUMBER:unrelated-id:919123456789',
    'checkStatus | ID=provider-id | RESP=STATUS_OK:123456',
  ].join("\n"), ["provider-id", "nested-id"]);
  assert.equal(report.length, 2);
  assert.deepEqual(report[0].allocation_ids, { text_order_id: "provider-id" });
  assert.deepEqual(report[1].allocation_ids, { orderId: "nested-id" });
  assert.doesNotMatch(JSON.stringify(report), /private|919123456789|123456|unrelated-id|URL/);
});
