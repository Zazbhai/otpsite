// Admin streams carry invalidation signals only. Pages fetch fresh data through
// their existing authenticated APIs after a change has committed.
const clients = new Set();
let pending = null;
let sharedSignal = null;
let sharedWatcher = null;
let signalWriteInFlight = false;

// PM2/cluster workers keep separate SSE client sets. A small shared marker
// lets a write handled by one worker wake dashboards connected to another.
// It contains no request data or credentials.
function setupSharedSignal() {
  if (sharedWatcher || typeof require !== "function") return;
  try {
    const fs = require("node:fs");
    const os = require("node:os");
    const path = require("node:path");
    const crypto = require("node:crypto");
    const dir = path.join(os.tmpdir(), "otpsite-admin-realtime");
    fs.mkdirSync(dir, { recursive: true });
    const key = crypto.createHash("sha1").update(process.cwd()).digest("hex").slice(0, 16);
    sharedSignal = path.join(dir, `${key}.signal`);
    sharedWatcher = fs.watch(dir, (_event, filename) => {
      if (filename && String(filename) === path.basename(sharedSignal)) broadcastToClients();
    });
    sharedWatcher.unref?.();
    sharedWatcher.on?.("error", () => { sharedWatcher?.close?.(); sharedWatcher = null; });
  } catch {
    sharedSignal = null;
  }
}

function broadcastToClients() {
  for (const res of clients) {
    if (res.destroyed || res.writableEnded) {
      clients.delete(res);
      continue;
    }
    try { res.write("event: change\ndata: {}\n\n"); }
    catch { clients.delete(res); }
  }
}

setupSharedSignal();

function notifyAdminChange() {
  setupSharedSignal();
  if (pending) return;
  pending = setTimeout(() => {
    pending = null;
    broadcastToClients();
    if (sharedSignal && typeof require === "function" && !signalWriteInFlight) {
      signalWriteInFlight = true;
      try {
        require("node:fs").writeFile(sharedSignal, `${Date.now()}\n`, () => {
          signalWriteInFlight = false;
        });
      } catch {
        signalWriteInFlight = false;
      }
    }
  }, 250);
  pending.unref?.();
}

// Mount only after adminRequired. Cookie authentication keeps JWTs out of URLs.
function streamAdminChanges(req, res) {
  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache, no-store");
  res.setHeader("Connection", "keep-alive");
  res.setHeader("X-Accel-Buffering", "no");
  res.flushHeaders();
  clients.add(res);
  res.write("event: connected\ndata: {}\n\n");
  const heartbeat = setInterval(() => {
    try { res.write(": heartbeat\n\n"); }
    catch { res.end(); }
  }, 25000);
  heartbeat.unref?.();
  res.on("close", () => { clearInterval(heartbeat); clients.delete(res); });
}

function trackAdminChanges(req, res, next) {
  const path = req.path;
  const isWrite = ["POST", "PUT", "PATCH", "DELETE"].includes(req.method);
  const isAppWrite = isWrite && /^\/api\/(admin|user|accounts|auth|payment)(\/|$)/.test(path);
  const isPaymentCallback = /^\/api\/payment\/[^/]+\/(callback|webhook|payout-callback)$/.test(path);
  const action = req.method === "POST" ? req.body?.action : req.query?.action;
  const isGatewayWrite = path === "/stubs/handler_api.php" && ["getNumber", "setStatus", "rebuy", "reBuy", "cancelForRebuy", "cancel_for_rebuy"].includes(action);
  if (isAppWrite || isPaymentCallback || isGatewayWrite) {
    res.on("finish", () => {
      if (res.statusCode >= 200 && res.statusCode < 300) notifyAdminChange();
    });
  }
  next();
}

module.exports = { notifyAdminChange, streamAdminChanges, trackAdminChanges };
