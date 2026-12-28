// Keys a mill's own systems send with each request. Only the hash is stored, so
// a copy of the database does not hand out working keys.

const crypto = require("node:crypto");

/**
 * A new key: shown to the mill once, kept here only as a SHA-256 hash. The
 * prefix is stored in clear so the screen can say which key is in use.
 * 24 random bytes is far beyond guessing, so a plain hash (not bcrypt) is
 * right and lets every request look the key up by its hash.
 */
function newApiKey(kind = "wk") {
  const prefix = crypto.randomBytes(4).toString("hex");
  const secret = crypto.randomBytes(24).toString("base64url");
  const key = `${kind}_${prefix}_${secret}`;
  return { key, prefix, hash: hashKey(key) };
}

const hashKey = (key) => crypto.createHash("sha256").update(String(key)).digest("hex");

/** The key from `X-Api-Key: wk_…` or `Authorization: Bearer wk_…` (another kind: bk_ for bale stock). */
function keyFromHeaders(headers = {}, kind = "wk") {
  const x = headers["x-api-key"];
  if (typeof x === "string" && x.trim().startsWith(`${kind}_`)) return x.trim();
  const auth = headers.authorization;
  if (typeof auth === "string") {
    const m = auth.trim().match(/^Bearer\s+(\S+)$/i);
    if (m && m[1].startsWith(`${kind}_`)) return m[1];
  }
  return null;
}

module.exports = { newApiKey, hashKey, keyFromHeaders };
