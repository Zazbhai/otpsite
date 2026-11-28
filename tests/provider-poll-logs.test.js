const { test } = require("node:test");
const assert = require("node:assert/strict");
const { classifyPollFailure, safeMessage } = require("../utils/providerPollLogger");

test("poll failures are classified into stable admin filter values", () => {
  assert.equal(classifyPollFailure({ rate_limited: true }), "rate_limited");
  assert.equal(classifyPollFailure({ timed_out: true }), "timeout");
  assert.equal(classifyPollFailure({ status: 403 }), "http_error");
  assert.equal(classifyPollFailure({ transient: true }), "network_error");
  assert.equal(classifyPollFailure({ error: "Ambiguous provider activation; polling paused" }), "ambiguous_activation");
  assert.equal(classifyPollFailure({ error: "Provider returned invalid data" }), "provider_error");
});

test("poll log message redaction removes URLs, credentials and possible OTP codes", () => {
  const message = safeMessage("GET https://provider.example/status?api_key=secret returned 403 token=abc OTP 123456");
  assert.doesNotMatch(message, /provider\.example|secret|abc|123456/);
  assert.match(message, /\[provider URL\]/);
  assert.match(message, /\[redacted\]/);
  assert.match(message, /\[code\]/);
  assert.ok(message.length <= 500);
});
