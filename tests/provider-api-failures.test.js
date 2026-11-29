const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const root = path.resolve(__dirname, "..");

test("getNumber failure records redact URLs, credentials, and short codes", async () => {
  let saved, notified = 0;
  const module = { exports: {} };
  vm.runInNewContext(fs.readFileSync(path.join(root, "utils/providerApiFailureLogger.js"), "utf8"), {
    module, exports: module.exports, console,
    require(name) {
      if (name === "../models/ProviderApiFailure") return { create: async record => { saved = record; return record; } };
      if (name === "./db") return { DB_TYPE: "mongodb" };
      if (name === "./providerPollLogger") return { safeMessage: value => String(value).replace(/https?:\/\/\S+/gi, "[provider URL]").replace(/\b\d{4,8}\b/g, "[code]").slice(0, 500) };
      if (name === "./adminRealtime") return { notifyAdminChange() { notified++; } };
      throw new Error(`Unexpected dependency ${name}`);
    },
  });
  const { logProviderApiFailure, classifyApiFailure } = module.exports;
  await logProviderApiFailure({
    req: { apiTiming: { requestId: "req-1" } }, user: { _id: "user-1" }, service: "App", country: "22",
    server: { _id: "server-1", name: "Provider" }, orderId: "ORD-1",
    result: { error: "Request failed https://provider.invalid/path?api_key=secret 123456", originalError: "BAD_SERVICE", status: 503, attempts: 2 },
  });
  assert.equal(saved.user_id, "user-1");
  assert.equal(saved.server_id, "server-1");
  assert.equal(saved.order_id, "ORD-1");
  assert.equal(saved.failure_type, "http_error");
  assert.equal(saved.http_status, 503);
  assert.equal(saved.attempts, 2);
  assert.equal(saved.request_id, "req-1");
  assert.doesNotMatch(saved.message, /secret|123456|https?:\/\//);
  assert.equal(JSON.stringify(saved).includes("api_key"), false);
  assert.equal(notified, 1);
  assert.equal(classifyApiFailure({ error: "Provider rate limited", rate_limited: true }), "rate_limited");
  assert.equal(classifyApiFailure({ error: "NO_NUMBERS" }), "no_numbers");
});
