// Getting each bale message to the mill's server, however long that takes.
//
// A confirmed or cancelled laydown is recorded as a numbered message
// (BaleEvent). If the mill has a webhook, the message is pushed to it, and
// pushed again until it is accepted. The promises:
//
//   * Nothing is lost. What is still to be sent is in the database, not in
//     memory, so a restart carries on where it left off, and a laydown cut off
//     before its message was recorded is found and finished.
//   * In order. A mill's messages go out by number, one at a time. While one is
//     failing the later ones wait, so a cancellation never arrives before the
//     laydown it cancels.
//   * At least once. If a server handles a message but its answer is lost, it
//     gets the same message again. The number is in every message, so the mill
//     can skip one it has already handled.
//
// Retries start half a minute apart and slow to once an hour. After three days
// a message is given up; the mill can still collect it, or be sent it again
// from the screen.

const axios = require("axios");
const { BaleLink, Bale, BaleIssue, BaleEvent } = require("../models/BaleStock");
const { logger } = require("../utils/logger");
const bs = require("./baleStock");
const { safeLookup } = require("./safeAddress");

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;

const TIMEOUT_MS = 8 * SECOND;
const FIRST_RETRY_MS = 30 * SECOND;
const LONGEST_WAIT_MS = HOUR;
const GIVE_UP_AFTER_MS = 72 * HOUR;
/** Longer than any attempt can take, so a lock only runs out if its holder died. */
const LOCK_MS = MINUTE;
/** A change this old with its message still owed was cut off, not just slow. */
const CUT_OFF_AFTER_MS = 2 * MINUTE;
/** Mills served at the same time, so one slow server does not hold up the rest. */
const MILLS_AT_ONCE = 5;

const DUPLICATE_KEY = 11000;

/**
 * How long to wait after the nth failed attempt: 30 s, 2 min, 8 min, 32 min,
 * then an hour. Up to a fifth more or less, so that mills whose servers went
 * down together are not all tried at the same instant.
 */
function retryDelay(attempts, random = Math.random) {
  const base = Math.min(LONGEST_WAIT_MS, FIRST_RETRY_MS * 4 ** (attempts - 1));
  return Math.round(base * (0.8 + 0.4 * random()));
}

/* ───────────── recording a message ───────────── */

/**
 * Record the message for a laydown under the mill's next number, once.
 *
 * The mill's system asks for "everything after the last number I have", so a
 * number may only appear once every lower one is there to be read. Taking the
 * number from a counter first and saving the message second breaks that: with
 * two laydowns at once, number 6 can be saved and collected before number 5,
 * and 5 is then never asked for. So the number is one more than the last
 * message saved, and the unique index on (mill, seq) settles who gets it.
 */
async function announce(issue, type, now = Date.now()) {
  const payload = { issueId: String(issue._id), mixTitle: issue.mixTitle, by: issue.byName, bales: issue.bales, count: issue.bales.length, totalKg: issue.totalKg };
  for (let attempt = 1; ; attempt++) {
    const already = await BaleEvent.findOne({ issueId: issue._id, type });
    if (already) return already;
    const [last, link] = await Promise.all([
      BaleEvent.findOne({ mill: issue.mill }).sort({ seq: -1 }).select("seq").lean(),
      BaleLink.findOne({ mill: issue.mill }).select("webhookUrl").lean(),
    ]);
    const at = link?.webhookUrl ? new Date(now) : null;
    try {
      return await BaleEvent.create({ mill: issue.mill, seq: (last?.seq ?? 0) + 1, type, issueId: issue._id, payload, nextAttemptAt: at, queuedAt: at });
    } catch (err) {
      // Someone else took that number, or recorded this very message: look again.
      if (err.code !== DUPLICATE_KEY || attempt >= 100) throw err;
    }
  }
}

/** Record the message a laydown owes, then mark it as no longer owed. */
async function settle(issue, now = Date.now()) {
  const event = await announce(issue, issue.owes, now);
  await BaleIssue.updateOne({ _id: issue._id, owes: issue.owes }, { owes: null });
  return event;
}

/** Put a laydown's bales back in stock. Safe to repeat. */
const releaseBales = (issue) => Bale.updateMany({ mill: issue.mill, issueId: issue._id, status: "issued" }, { status: "available", issueId: null });

/**
 * Finish the laydowns that a crash or a restart cut off halfway.
 *
 * Confirmed, with every bale taken: the laydown stands, so its message is
 * recorded now. Confirmed, with only some bales taken: it never went through,
 * so those bales go back. Cancelled: the bales go back (again, if need be) and
 * the cancellation is recorded.
 */
async function finishInterrupted(now = Date.now()) {
  const cutOff = await BaleIssue.find({ owes: { $type: "string" }, updatedAt: { $lte: new Date(now - CUT_OFF_AFTER_MS) } }).limit(100);
  for (const issue of cutOff) {
    if (issue.owes === "issued") {
      const taken = await Bale.countDocuments({ mill: issue.mill, issueId: issue._id, status: "issued" });
      if (taken !== issue.bales.length) {
        await releaseBales(issue);
        await BaleIssue.deleteOne({ _id: issue._id });
        logger.warn(`bale laydown ${issue._id}: cut off with ${taken} of ${issue.bales.length} bales taken; put back`);
        continue;
      }
    } else {
      // Its confirmation comes first, in case that was cut off as well.
      await announce(issue, "issued", now);
      await releaseBales(issue);
    }
    await settle(issue, now);
    logger.warn(`bale laydown ${issue._id}: its message was missing after an interruption; recorded`);
  }
  return cutOff.length;
}

/* ───────────── pushing ───────────── */

/** Post one message. Resolves to "" when it was accepted, or to what went wrong. */
async function push(event, link) {
  const refusal = await bs.webhookRefusal(link.webhookUrl);
  if (refusal) return refusal;
  const body = JSON.stringify({ event: `bales.${event.type}`, seq: event.seq, createdAt: event.createdAt, ...event.payload });
  try {
    const r = await axios.post(link.webhookUrl, body, {
      headers: {
        "Content-Type": "application/json",
        "X-SlimIoT-Event": `bales.${event.type}`,
        "X-SlimIoT-Seq": String(event.seq),
        "X-SlimIoT-Signature": bs.sign(link.webhookSecret, body),
      },
      timeout: TIMEOUT_MS,
      signal: AbortSignal.timeout(TIMEOUT_MS), // also covers a server that connects and then says nothing
      maxRedirects: 0,
      responseType: "stream", // only the code matters, so the answer is not read, however long
      lookup: safeLookup,
      proxy: false,
      validateStatus: () => true,
    });
    r.data.destroy();
    return r.status >= 200 && r.status < 300 ? "" : `Your server answered ${r.status}.`;
  } catch (err) {
    if (err.code === "ECONNABORTED" || err.code === "ETIMEDOUT" || err.code === "ERR_CANCELED") return "Your server did not answer within 8 seconds.";
    return `Could not reach your server (${err.code || err.message}).`;
  }
}

/** Take a message for sending, unless someone else has it. */
const lock = (id, now) =>
  BaleEvent.findOneAndUpdate(
    { _id: id, nextAttemptAt: { $lte: new Date(now) }, $or: [{ lockedUntil: null }, { lockedUntil: { $lte: new Date(now) } }] },
    { $set: { lockedUntil: new Date(now + LOCK_MS) }, $inc: { attempts: 1 } },
    { new: true }
  );

const stopPushing = (millId) => BaleEvent.updateMany({ mill: millId, nextAttemptAt: { $ne: null } }, { nextAttemptAt: null, lockedUntil: null });

/**
 * Send a mill the messages that are due, lowest number first, until one fails
 * or none is left. `clock` is a function so that tests can move time.
 */
async function deliverMill(millId, clock = Date.now) {
  for (;;) {
    const next = await BaleEvent.findOne({ mill: millId, nextAttemptAt: { $ne: null } }).sort({ seq: 1 }).lean();
    if (!next) return;

    // The mill's system has fetched it meanwhile, so there is nothing to push.
    if (next.collectedAt) {
      await BaleEvent.updateOne({ _id: next._id }, { nextAttemptAt: null, lockedUntil: null });
      continue;
    }

    const event = await lock(next._id, clock());
    if (!event) return; // not due yet, or being sent by someone else

    const link = await BaleLink.findOne({ mill: millId }).lean();
    if (!link?.webhookUrl || !link.webhookSecret) {
      await stopPushing(millId);
      return;
    }

    const error = await push(event, link);
    const now = clock();
    const mine = { _id: event._id, lockedUntil: event.lockedUntil };
    if (!error) {
      await BaleEvent.updateOne(mine, { delivered: true, deliveredAt: new Date(now), lastError: "", nextAttemptAt: null, lockedUntil: null, gaveUpAt: null });
      continue;
    }

    logger.warn(`bale webhook for mill ${millId}, message ${event.seq}, attempt ${event.attempts}: ${error}`);
    if (now - (event.queuedAt ?? event.createdAt).getTime() >= GIVE_UP_AFTER_MS) {
      await BaleEvent.updateOne(mine, { lastError: error, nextAttemptAt: null, lockedUntil: null, gaveUpAt: new Date(now) });
      continue; // the ones behind it get their turn
    }
    await BaleEvent.updateOne(mine, { lastError: error, nextAttemptAt: new Date(now + retryDelay(event.attempts)), lockedUntil: null });
    return;
  }
}

/** Send whatever is due, for every mill. */
async function deliverDue(clock = Date.now) {
  const mills = await BaleEvent.distinct("mill", { nextAttemptAt: { $lte: new Date(clock()) } });
  const worker = async () => {
    for (let mill = mills.pop(); mill; mill = mills.pop()) {
      await deliverMill(mill, clock).catch((err) => logger.warn(`bale webhook for mill ${mill}: ${err.message}`));
    }
  };
  await Promise.all(Array.from({ length: MILLS_AT_ONCE }, worker));
}

/** Try a mill now rather than at the next round. Never throws, never waited for. */
function deliverSoon(millId) {
  setImmediate(() => deliverMill(millId).catch((err) => logger.warn(`bale webhook for mill ${millId}: ${err.message}`)));
}

/** Start again with the messages that match: due now, with the full three days. */
const requeue = (filter, now = Date.now()) =>
  BaleEvent.updateMany(filter, { nextAttemptAt: new Date(now), queuedAt: new Date(now), attempts: 0, gaveUpAt: null, lockedUntil: null });

let running = false;
/** Every few seconds: finish what was cut off, then send what is due. */
function scheduleBaleDelivery({ everySec = 15 } = {}) {
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      await finishInterrupted();
      await deliverDue();
    } catch (err) {
      logger.warn(`bale messages: ${err.message}`);
    } finally {
      running = false;
    }
  };
  setTimeout(tick, 5 * SECOND).unref();
  setInterval(tick, everySec * SECOND).unref();
}

module.exports = { GIVE_UP_AFTER_MS, CUT_OFF_AFTER_MS, LOCK_MS, retryDelay, announce, settle, releaseBales, finishInterrupted, stopPushing, deliverMill, deliverDue, deliverSoon, requeue, scheduleBaleDelivery };
