function getEarlyCancel(order, now = Date.now()) {
  if (!order || String(order.otp || "").trim() || (Array.isArray(order.all_otps) && order.all_otps.some(value => String(value || "").trim()))) {
    return null;
  }
  const timestamp = order.min_cancel_at ? new Date(order.min_cancel_at).getTime() : 0;
  if (!Number.isFinite(timestamp) || timestamp <= now) return null;
  return {
    code: "EARLY_CANCEL_WAIT",
    retry_at: new Date(timestamp).toISOString(),
    retry_after_seconds: Math.max(1, Math.ceil((timestamp - now) / 1000)),
  };
}

module.exports = { getEarlyCancel };
