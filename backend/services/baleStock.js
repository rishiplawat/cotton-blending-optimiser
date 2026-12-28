// Bale stock: the pure part. What a bale from the mill's database must look
// like, where a deduction may be pushed, and how it is signed.

const crypto = require("node:crypto");
const dns = require("node:dns").promises;
const net = require("node:net");
const { isPrivateIp } = require("./safeAddress");

const MAX_BALES = 20000;

/** Test values a bale may carry, in the units the mill's HVI or ICC reports use, with sane ranges. */
const PROPS = {
  uhml: [15, 45], // upper half mean length, mm
  ml: [10, 40], // mean length, mm
  sl25: [15, 45], // 2.5 % span length, mm
  sl50: [8, 25], // 50 % span length, mm
  mic: [2, 7],
  str: [15, 50], // g/tex
  rd: [40, 95],
  b: [2, 20], // +b
  sfi: [0, 40], // %
  maturity: [40, 130], // %; a ratio (0.85) is taken as 85
  ui: [60, 95], // %
  elong: [2, 15], // %
};
const NUMS = { weightKg: [20, 500], candyRate: [1, 10_000_000], costPerBale: [1, 10_000_000], trashPct: [0, 40] };

const num = (v) => {
  if (v === null || v === undefined || v === "") return undefined;
  const n = typeof v === "number" ? v : Number(String(v).replace(/,/g, "").trim());
  return Number.isFinite(n) ? n : NaN;
};
const str = (v, max) => (v === null || v === undefined ? "" : String(v).trim().slice(0, max));

/**
 * Check one bale and put it in canonical form.
 * @returns {{ ok: true, value: object, warnings: string[] } | { ok: false, error: string }}
 */
function validateBale(b) {
  if (!b || typeof b !== "object" || Array.isArray(b)) return { ok: false, error: "Each bale must be an object." };
  const baleNo = str(b.baleNo ?? b.bale ?? b.baleNumber, 40);
  if (!baleNo) return { ok: false, error: "baleNo is missing." };
  const out = { baleNo, variety: str(b.variety, 60), lot: str(b.lot, 60), props: {} };
  const warnings = [];
  for (const [k, [lo, hi]] of Object.entries(NUMS)) {
    const v = num(b[k]);
    if (v === undefined) continue;
    if (Number.isNaN(v) || v < lo || v > hi) warnings.push(`${baleNo}: ${k} ${b[k]} is outside ${lo}–${hi} and was ignored.`);
    else out[k] = v;
  }
  for (const [k, [lo, hi]] of Object.entries(PROPS)) {
    let v = num(b[k] ?? b.props?.[k]);
    if (v === undefined) continue;
    if (k === "maturity" && v > 0 && v <= 1.5) v = Math.round(v * 1000) / 10;
    if (Number.isNaN(v) || v < lo || v > hi) warnings.push(`${baleNo}: ${k} ${b[k] ?? b.props?.[k]} is outside ${lo}–${hi} and was ignored.`);
    else out.props[k] = v;
  }
  if (!out.variety && !out.lot) return { ok: false, error: `${baleNo}: give a variety (or a lot), so the bale can be costed and reported.` };
  return { ok: true, value: out, warnings };
}

/** The body as a list of bales: { bales: [...] } or a bare array. */
function balesOf(body) {
  if (Array.isArray(body)) return body;
  if (body && Array.isArray(body.bales)) return body.bales;
  return null;
}

/* ───────────── pushing deductions to the mill's server ───────────── */

/**
 * Is this a web address we may post to? HTTPS on the public internet only:
 * never our own server or the mill's private network reached through ours.
 * @returns {Promise<string|null>} the reason it is refused, or null
 */
async function webhookRefusal(url) {
  let u;
  try {
    u = new URL(url);
  } catch {
    return "That is not a web address.";
  }
  if (u.protocol !== "https:") return "The address must start with https://.";
  if (u.username || u.password) return "Leave the user name and password out of the address; the signature proves the message is ours.";
  const host = u.hostname.replace(/^\[|\]$/g, "");
  let addrs;
  try {
    addrs = net.isIP(host) ? [{ address: host }] : await dns.lookup(host, { all: true });
  } catch {
    return "That address does not resolve.";
  }
  if (!addrs.length || addrs.some((a) => isPrivateIp(a.address))) return "The address must be reachable on the internet, not a private or local network.";
  return null;
}

/** The signature the mill's server checks: HMAC-SHA256 of the exact body with its secret. */
const sign = (secret, body) => `sha256=${crypto.createHmac("sha256", secret).update(body).digest("hex")}`;

const newSecret = () => `whsec_${crypto.randomBytes(24).toString("base64url")}`;

module.exports = { MAX_BALES, PROPS, validateBale, balesOf, webhookRefusal, sign, newSecret };
