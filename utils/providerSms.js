// Prefer the full SMS when a JSON provider supplies both a message and a
// separately extracted numeric code. Protocol/error messages are not SMSes.
function providerSms(body = {}) {
  const nested = body.data && typeof body.data === "object" ? body.data : {};
  const status = String(body.status || body.state || nested.status || nested.state || "").toUpperCase();
  if (body.error || nested.error || body.success === false || nested.success === false ||
      ["ERROR", "FAILED", "FAILURE", "CANCELLED", "CANCELED", "EXPIRED", "REFUNDED"].includes(status)) return null;
  const sources = [body, nested];
  const value = candidate => {
    if (typeof candidate === "string" && candidate.trim()) return candidate.trim();
    if (typeof candidate === "number" && Number.isFinite(candidate)) return String(candidate);
    return null;
  };
  const pick = names => {
    for (const source of sources) for (const name of names) {
      const found = value(source[name]);
      if (found) return found;
    }
    return null;
  };
  const sms = pick(["full_sms", "sms_text", "sms_message", "sms"]);
  if (sms) return sms;
  const otp = pick(["otp", "otp_code", "verification_code"]);
  const code = pick(["code"]);
  const numericCode = code && /^\d{3,12}$/.test(code) ? code : null;
  const success = ["COMPLETED", "SUCCESS", "SUCCESSFUL", "RECEIVED", "TRUE", "STATUS_OK"].includes(status);
  const message = pick(["message", "text"]);
  if (message && (otp || numericCode || success) &&
      !/^(?:SUCCESS|SUCCESSFUL|COMPLETED|RECEIVED|OK|STATUS_OK|STATUS_WAIT_CODE|WAITING|PENDING)$/i.test(message)) {
    return message.toUpperCase().startsWith("STATUS_OK:") ? message.slice("STATUS_OK:".length).trim() : message;
  }
  return otp || numericCode;
}

module.exports = { providerSms };
