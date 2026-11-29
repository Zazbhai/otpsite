const ProviderApiFailure = require("../models/ProviderApiFailure");
const { DB_TYPE } = require("./db");
const { safeMessage } = require("./providerPollLogger");
const { notifyAdminChange } = require("./adminRealtime");

function classifyApiFailure(result = {}) {
  const message = String(result.error || result.message || "").toLowerCase();
  if (result.rate_limited || Number(result.status) === 429 || /rate.?limit|too many requests/.test(message)) return "rate_limited";
  if (result.timed_out || Number(result.status) === 408 || /timed?\s?out|timeout|abort/.test(message)) return "timeout";
  if (Number(result.status) >= 400) return "http_error";
  if (/no[_ ]numbers|number not available|inventory/.test(message)) return "no_numbers";
  if (/malformed/.test(message)) return "malformed_response";
  return "provider_error";
}

async function logProviderApiFailure({ req, user, service, country, server, orderId, result, error } = {}) {
  const source = result || error || {};
  const record = {
    action: "getNumber",
    server_id: String(server?._id || server?.id || "").slice(0, 255),
    server_name: String(server?.name || "").slice(0, 255),
    user_id: String(user?._id || user?.id || "").slice(0, 255),
    order_id: String(orderId || "").slice(0, 255),
    service: String(service || "").slice(0, 100),
    country: String(country || "").slice(0, 40),
    failure_type: classifyApiFailure(source),
    message: safeMessage([source.error || source.message || "getNumber failed", source.originalError].filter(Boolean).join(": ")),
    http_status: Number.isInteger(Number(source.status)) && Number(source.status) > 0 ? Number(source.status) : null,
    attempts: Math.max(1, Number(source.attempts) || 1),
    request_id: String(req?.apiTiming?.requestId || req?.get?.("x-request-id") || "").slice(0, 80),
  };
  try {
    const saved = await ProviderApiFailure.create(record);
    notifyAdminChange();
    return saved;
  } catch (loggingError) {
    // Failure telemetry must never turn an allocation failure into a second
    // customer-visible error.
    console.error("[API failure log]", loggingError.code || loggingError.message);
    return null;
  }
}

module.exports = { classifyApiFailure, logProviderApiFailure };
