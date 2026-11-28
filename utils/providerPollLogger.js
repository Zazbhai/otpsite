const ProviderPollFailure = require("../models/ProviderPollFailure");
const { DB_TYPE } = require("./db");

function classifyPollFailure(result = {}) {
  const message = String(result.error || "").toLowerCase();
  if (result.rate_limited || /rate.?limit|too many requests/.test(message)) return "rate_limited";
  if (result.timed_out || /timed?\s?out|timeout|abort/.test(message)) return "timeout";
  if (Number(result.status) > 0) return "http_error";
  if (/ambiguous provider activation/.test(message)) return "ambiguous_activation";
  if (result.transient) return "network_error";
  return "provider_error";
}

function safeMessage(value) {
  return String(value || "Provider polling failed")
    .replace(/https?:\/\/\S+/gi, "[provider URL]")
    .replace(/\b(api[_-]?key|token|secret|authorization)\s*[:=]\s*\S+/gi, "$1=[redacted]")
    .replace(/\b\d{4,8}\b/g, "[code]")
    .slice(0, 500);
}

async function logProviderPollFailure(order, server, result) {
  const log = {
    server_id: String(server?._id || server?.id || order?.server_id || ""),
    server_name: String(server?.name || order?.server_name || "").slice(0, 255),
    order_id: String(order?.order_id || "").slice(0, 255),
    provider_order_id: String(order?.provider_order_id || order?.external_order_id || "").slice(0, 255),
    failure_type: classifyPollFailure(result),
    message: safeMessage(result?.error),
    http_status: Number.isInteger(Number(result?.status)) && Number(result.status) > 0 ? Number(result.status) : null,
    attempts: Math.max(1, Number(result?.attempts) || 1),
  };
  if (DB_TYPE === "mysql") return ProviderPollFailure.create(log);
  return ProviderPollFailure.create(log);
}

module.exports = { classifyPollFailure, logProviderPollFailure, safeMessage };
