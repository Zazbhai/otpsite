// Process-local, bounded timing samples. These describe watcher cycles,
// including database work and provider I/O, rather than provider HTTP latency.
const samples = new Map();
const WINDOW_MS = 60000;
const MAX_SERVERS = 1000;

function recordPollingCycle(order, durationMs, now = Date.now()) {
  const key = String(order.server_id || `name:${order.server_name || ""}`);
  if (!samples.has(key)) {
    if (samples.size >= MAX_SERVERS) samples.delete(samples.keys().next().value);
    samples.set(key, { startedAt: now, buckets: new Map() });
  }
  const entry = samples.get(key);
  const second = Math.floor(now / 1000);
  const bucket = entry.buckets.get(second) || { count: 0, durationMs: 0 };
  bucket.count++;
  bucket.durationMs += Math.max(0, durationMs);
  entry.buckets.set(second, bucket);
  for (const timestamp of entry.buckets.keys()) {
    if (timestamp <= second - 60) entry.buckets.delete(timestamp);
  }
}

function getPollingMetrics(server, now = Date.now()) {
  const entry = samples.get(String(server._id || server.id)) || samples.get(`name:${server.name || ""}`);
  if (!entry) return null;
  let count = 0, durationMs = 0;
  for (const [second, bucket] of entry.buckets) {
    if (second * 1000 <= now - WINDOW_MS) continue;
    count += bucket.count;
    durationMs += bucket.durationMs;
  }
  return {
    sampled_cycles: count,
    average_cycle_ms: count ? Math.round(durationMs / count) : null,
    cycles_per_second: count / Math.min(60, Math.max(1, (now - entry.startedAt) / 1000)),
    scope: "this_process",
  };
}

module.exports = { recordPollingCycle, getPollingMetrics };
