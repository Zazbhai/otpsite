const fs = require("node:fs");
const path = require("node:path");

// Startup exits immediately on failure. Bypass console filters and buffered
// log writes so PM2 and app.log retain the actual error before process.exit.
function reportStartupFailure(error, { logFile = path.join(__dirname, "../app.log") } = {}) {
  const message = String(error?.stack || error?.message || error)
    .replace(/mongodb(?:\+srv)?:\/\/[^\s"']+/gi, "[MongoDB URI redacted]")
    .slice(0, 16000);
  const line = `[${new Date().toISOString()}] [STARTUP_FATAL] ${message}\n`;
  try { fs.writeSync(2, line); } catch (_) { /* Preserve the startup failure. */ }
  try { fs.appendFileSync(logFile, line); } catch (_) { /* stderr still reports it. */ }
}

module.exports = { reportStartupFailure };
