// Bale stock: the mill's database sends its bales; bale-wise mixing loads
// them; a confirmed laydown deducts its bales, and a numbered event tells the
// mill's database which ones (collected by its system, or pushed to its
// webhook). See services/baleStock.js for the rules, and
// services/baleDelivery.js for how a message is sent until it arrives.

const Mill = require("../models/Mill");
const { BaleLink, Bale, BaleIssue, BaleEvent } = require("../models/BaleStock");
const { AppError } = require("../utils/appError");
const { newApiKey, hashKey, keyFromHeaders } = require("../services/apiKeys");
const bs = require("../services/baleStock");
const delivery = require("../services/baleDelivery");

/* ───────────── the mill's system, with its bale key ───────────── */

async function baleKeyAuth(req, res, next) {
  try {
    const key = keyFromHeaders(req.headers, "bk");
    if (!key) throw new AppError(401, "Send the bale stock key in the X-Api-Key header (or as Authorization: Bearer bk_…).");
    const link = await BaleLink.findOne({ keyHash: hashKey(key) });
    if (!link) throw new AppError(401, "This bale stock key is not valid. It may have been replaced: make a new one in Bale-wise mixing.");
    const mill = await Mill.findById(link.mill);
    if (!mill || mill.isActive === false) throw new AppError(403, "This mill's account is not active.");
    if (mill.effectivePlan() !== "pro") throw new AppError(402, "The bale stock connection needs a subscription.", { upgradeRequired: true });
    req.mill = mill;
    req.link = link;
    BaleLink.updateOne({ _id: link._id }, { lastUsedAt: new Date() }).catch(() => {});
    next();
  } catch (err) {
    next(err);
  }
}

/** POST /api/bales/stock — add or update bales; with replace: true, bales not sent are taken as gone. */
async function putStock(req, res, next) {
  try {
    const list = bs.balesOf(req.body);
    const syncId = typeof req.body?.syncId === "string" ? req.body.syncId.trim().slice(0, 40) : ""
    const complete = req.body?.complete === true
    if (!list && !(syncId && complete)) throw new AppError(400, 'Send { "bales": [ … ] } or an array of bales.');
    if (list && list.length > bs.MAX_BALES) throw new AppError(413, `At most ${bs.MAX_BALES} bales in one request.`);
    const rejected = [];
    const warnings = [];
    const seen = new Map();
    ;(list ?? []).forEach((b, index) => {
      const v = bs.validateBale(b);
      if (!v.ok) return rejected.push({ index, error: v.error });
      warnings.push(...v.warnings);
      seen.set(v.value.baleNo, v.value);
    });
    const ops = [...seen.values()].map((v) => ({
      updateOne: {
        filter: { mill: req.mill._id, baleNo: v.baleNo },
        // Status is left alone: a bale already issued stays issued even if the mill's database still lists it.
        update: { $set: { variety: v.variety, lot: v.lot, weightKg: v.weightKg, candyRate: v.candyRate, costPerBale: v.costPerBale, trashPct: v.trashPct, props: v.props, lastSyncId: syncId }, $setOnInsert: { status: "available" } },
        upsert: true,
      },
    }));
    let added = 0;
    let updated = 0;
    if (ops.length) {
      const r = await Bale.bulkWrite(ops, { ordered: false });
      added = r.upsertedCount;
      updated = r.matchedCount;
    }
    // A bale marked removed earlier and sent again is back in stock.
    if (seen.size) await Bale.updateMany({ mill: req.mill._id, baleNo: { $in: [...seen.keys()] }, status: "removed" }, { status: "available" });
    let removed = 0;
    if (req.body?.replace === true) {
      const r = await Bale.updateMany({ mill: req.mill._id, status: "available", baleNo: { $nin: [...seen.keys()] } }, { status: "removed" });
      removed = r.modifiedCount;
    }
    // A full stock sent in parts: the last part says complete, and bales the sync did not list are gone.
    if (syncId && complete) {
      const r = await Bale.updateMany({ mill: req.mill._id, status: "available", lastSyncId: { $ne: syncId } }, { status: "removed" });
      removed += r.modifiedCount;
    }
    const remove = Array.isArray(req.body?.remove) ? req.body.remove.map((x) => String(x).trim()).filter(Boolean) : [];
    if (remove.length) removed += (await Bale.updateMany({ mill: req.mill._id, status: "available", baleNo: { $in: remove } }, { status: "removed" })).modifiedCount;
    const available = await Bale.countDocuments({ mill: req.mill._id, status: "available" });
    await BaleLink.updateOne({ _id: req.link._id }, { lastStockAt: new Date(), lastStockCount: available });
    res.json({ status: "success", received: list?.length ?? 0, added, updated, removed, available, rejected: rejected.slice(0, 50), rejectedCount: rejected.length, warnings: warnings.slice(0, 50) });
  } catch (err) {
    next(err);
  }
}

/** GET /api/bales/events?after=<seq> — deductions (and cancellations) after the last one collected. */
async function listEvents(req, res, next) {
  try {
    const after = Number(req.query.after) || 0;
    const limit = Math.min(500, Math.max(1, Number(req.query.limit) || 100));
    const events = await BaleEvent.find({ mill: req.mill._id, seq: { $gt: after } }).sort({ seq: 1 }).limit(limit).lean();
    if (events.length) await BaleEvent.updateMany({ _id: { $in: events.map((e) => e._id) }, collectedAt: null }, { collectedAt: new Date() });
    res.json({ status: "success", events: events.map((e) => ({ seq: e.seq, type: e.type, createdAt: e.createdAt, ...e.payload })), last: events.length ? events[events.length - 1].seq : after });
  } catch (err) {
    next(err);
  }
}

/* ───────────── the web app ───────────── */

const linkView = (l) =>
  l
    ? { keyPrefix: l.keyHash ? l.keyPrefix : "", keyCreatedAt: l.keyCreatedAt, keyCreatedByName: l.keyCreatedByName, lastUsedAt: l.lastUsedAt, lastStockAt: l.lastStockAt, lastStockCount: l.lastStockCount, webhookUrl: l.webhookUrl }
    : null;

async function status(req, res, next) {
  try {
    const [link, counts, issues] = await Promise.all([
      BaleLink.findOne({ mill: req.mill._id }).lean(),
      Bale.aggregate([{ $match: { mill: req.mill._id } }, { $group: { _id: "$status", n: { $sum: 1 } } }]),
      BaleIssue.find({ mill: req.mill._id }).sort({ createdAt: -1 }).limit(10).lean(),
    ]);
    const events = await BaleEvent.find({ mill: req.mill._id, issueId: { $in: issues.map((i) => i._id) } }).select("issueId seq type delivered attempts lastError collectedAt nextAttemptAt gaveUpAt").lean();
    res.json({
      status: "success",
      link: linkView(link),
      counts: Object.fromEntries(counts.map((c) => [c._id, c.n])),
      issues: issues.map((i) => ({
        id: String(i._id),
        mixTitle: i.mixTitle,
        byName: i.byName,
        createdAt: i.createdAt,
        status: i.status,
        count: i.bales.length,
        totalKg: i.totalKg,
        events: events.filter((e) => String(e.issueId) === String(i._id)).map((e) => ({ seq: e.seq, type: e.type, delivered: e.delivered, attempts: e.attempts, lastError: e.lastError, collectedAt: e.collectedAt, nextAttemptAt: e.nextAttemptAt, gaveUpAt: e.gaveUpAt })),
      })),
    });
  } catch (err) {
    next(err);
  }
}

/** GET /api/bales/stock — the bales available for a mixing. */
async function getStock(req, res, next) {
  try {
    const bales = await Bale.find({ mill: req.mill._id, status: "available" }).select("-_id baleNo variety lot weightKg candyRate costPerBale trashPct props updatedAt").limit(bs.MAX_BALES).lean();
    res.json({ status: "success", bales });
  } catch (err) {
    next(err);
  }
}

async function createKey(req, res, next) {
  try {
    const { key, prefix, hash } = newApiKey("bk");
    const link = await BaleLink.findOneAndUpdate({ mill: req.mill._id }, { keyPrefix: prefix, keyHash: hash, keyCreatedAt: new Date(), keyCreatedByName: req.user.name || "" }, { upsert: true, new: true, setDefaultsOnInsert: true });
    res.status(201).json({ status: "success", apiKey: key, link: linkView(link) });
  } catch (err) {
    next(err);
  }
}

async function deleteKey(req, res, next) {
  try {
    await BaleLink.updateOne({ mill: req.mill._id }, { keyHash: null, keyPrefix: "" });
    res.json({ status: "success" });
  } catch (err) {
    next(err);
  }
}

/** PUT /api/bales/webhook — where to push deductions; blank to stop. The signing secret is shown once. */
async function putWebhook(req, res, next) {
  try {
    const url = String(req.body?.url ?? "").trim();
    if (url) {
      const refusal = await bs.webhookRefusal(url);
      if (refusal) throw new AppError(400, refusal);
    }
    const link = await BaleLink.findOne({ mill: req.mill._id });
    const fresh = Boolean(url) && (!link?.webhookSecret || req.body?.newSecret === true);
    const secret = fresh ? bs.newSecret() : (link?.webhookSecret ?? "");
    const saved = await BaleLink.findOneAndUpdate({ mill: req.mill._id }, { webhookUrl: url, webhookSecret: url ? secret : "" }, { upsert: true, new: true, setDefaultsOnInsert: true });
    // What is still waiting goes to the new address at once, or nowhere if pushing was switched off.
    if (url) await delivery.requeue({ mill: req.mill._id, nextAttemptAt: { $ne: null } });
    else await delivery.stopPushing(req.mill._id);
    if (url) delivery.deliverSoon(req.mill._id);
    res.json({ status: "success", link: linkView(saved), secret: fresh ? secret : undefined });
  } catch (err) {
    next(err);
  }
}

/** POST /api/bales/issue — the mill confirms a laydown: its bales leave the stock and the deduction is sent. */
async function issue(req, res, next) {
  try {
    const nos = [...new Set((Array.isArray(req.body?.baleNos) ? req.body.baleNos : []).map((x) => String(x).trim()).filter(Boolean))];
    if (!nos.length) throw new AppError(400, "No bales to issue.");
    if (nos.length > 5000) throw new AppError(413, "At most 5,000 bales in one laydown.");
    const found = await Bale.find({ mill: req.mill._id, baleNo: { $in: nos } }).lean();
    const byNo = new Map(found.map((b) => [b.baleNo, b]));
    const missing = nos.filter((n) => !byNo.has(n));
    const taken = nos.filter((n) => byNo.get(n)?.status === "issued");
    const gone = nos.filter((n) => byNo.get(n)?.status === "removed");
    if (missing.length || taken.length || gone.length) {
      throw new AppError(409, "Some of these bales are no longer available. Load the stock again and pick the bales again.", { missing: missing.slice(0, 50), alreadyIssued: taken.slice(0, 50), removed: gone.slice(0, 50) });
    }
    const doc = await BaleIssue.create({
      mill: req.mill._id,
      mixTitle: String(req.body?.mixTitle ?? "").trim().slice(0, 120),
      byName: req.user.name || "",
      bales: nos.map((n) => ({ baleNo: n, variety: byNo.get(n).variety, lot: byNo.get(n).lot, weightKg: byNo.get(n).weightKg ?? null })),
      totalKg: nos.reduce((s, n) => s + (byNo.get(n).weightKg ?? 0), 0),
      owes: "issued", // until its message is recorded; see finishInterrupted
    });
    // Claim the bales only if every one is still available: two people confirming at once cannot both have them.
    const r = await Bale.updateMany({ mill: req.mill._id, baleNo: { $in: nos }, status: "available" }, { status: "issued", issueId: doc._id });
    if (r.modifiedCount !== nos.length) {
      await delivery.releaseBales(doc);
      await BaleIssue.deleteOne({ _id: doc._id });
      throw new AppError(409, "Someone confirmed some of these bales at the same moment. Load the stock again and pick the bales again.");
    }
    const ev = await delivery.settle(doc);
    if (ev.nextAttemptAt) delivery.deliverSoon(req.mill._id);
    res.status(201).json({ status: "success", issue: { id: String(doc._id), count: nos.length, totalKg: doc.totalKg, seq: ev.seq, push: Boolean(ev.nextAttemptAt) } });
  } catch (err) {
    next(err);
  }
}

/** POST /api/bales/issues/:id/cancel — a laydown not used after all: its bales come back, and the mill's database is told. */
async function cancelIssue(req, res, next) {
  try {
    const doc = await BaleIssue.findOneAndUpdate({ _id: req.params.id, mill: req.mill._id, status: "issued" }, { status: "cancelled", cancelledAt: new Date(), owes: "cancelled" }, { new: true });
    if (!doc) throw new AppError(404, "That laydown is not open (already cancelled, or not found).");
    // Cancelled before its own message was recorded (after a crash): that one goes first.
    await delivery.announce(doc, "issued");
    await delivery.releaseBales(doc);
    const ev = await delivery.settle(doc);
    if (ev.nextAttemptAt) delivery.deliverSoon(req.mill._id);
    res.json({ status: "success" });
  } catch (err) {
    if (err?.name === "CastError") return next(new AppError(404, "No such laydown."));
    next(err);
  }
}

/**
 * POST /api/bales/events/:seq/resend — push a message again now, and keep trying
 * if it fails. Any lower number still waiting goes first.
 */
async function resend(req, res, next) {
  try {
    const seq = Number(req.params.seq);
    const ev = await BaleEvent.findOne({ mill: req.mill._id, seq });
    if (!ev) throw new AppError(404, "No such message.");
    const link = await BaleLink.findOne({ mill: req.mill._id }).lean();
    if (!link?.webhookUrl) throw new AppError(400, "No webhook address is set; your system collects the messages itself.");
    await BaleEvent.updateOne({ _id: ev._id }, { delivered: false, deliveredAt: null, collectedAt: null });
    await delivery.requeue({ mill: req.mill._id, $or: [{ _id: ev._id }, { seq: { $lt: seq }, nextAttemptAt: { $ne: null } }] });
    await delivery.deliverMill(req.mill._id);
    const after = await BaleEvent.findById(ev._id).lean();
    res.json({ status: "success", delivered: after.delivered, lastError: after.lastError });
  } catch (err) {
    next(err);
  }
}

module.exports = { baleKeyAuth, putStock, listEvents, status, getStock, createKey, deleteKey, putWebhook, issue, cancelIssue, resend };
