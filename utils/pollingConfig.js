// Bound concurrent I/O without imposing a fixed batch delay on every order.
const configured = Number(process.env.ORDER_POLL_CONCURRENCY);
const POLL_CONCURRENCY = Number.isInteger(configured) && configured >= 1
  ? Math.min(configured, 4096) : 256;
const WATCH_INTERVAL_MS = 250;

function pollingIntervalSeconds(value, fallback = 3) {
  const seconds = Number(value);
  return Number.isInteger(seconds) && seconds >= 1 && seconds <= 60 ? seconds : fallback;
}

module.exports = { POLL_CONCURRENCY, WATCH_INTERVAL_MS, pollingIntervalSeconds };
