const { createHash } = require("node:crypto");

// Coalesce only simultaneous reads. Keep no completed authentication/balance
// cache, so bans, key rotations and discounts are read afresh on the next call.
const pending = new Map();
async function lookupApiUser(User, apiKey, dbType) {
  const key = createHash("sha256").update(apiKey).digest("hex");
  if (pending.has(key)) return pending.get(key);
  const lookup = (async () => {
    let query = User.findOne({ api_key: apiKey });
    if (typeof query.select === "function") query = query.select("_id balance is_banned discounts");
    return dbType !== "mysql" && typeof query.lean === "function" ? await query.lean() : await query;
  })();
  if (pending.size < 1000) pending.set(key, lookup);
  try { return await lookup; }
  finally { if (pending.get(key) === lookup) pending.delete(key); }
}

module.exports = { lookupApiUser };
