// Pushing messages to a mill's server that fails, hangs, restarts and comes
// back. The server here is a real one on this machine, told what to answer;
// time is moved by hand, so three days of retries take a moment.

const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const { mill, stock, as, system, useDatabase, putInStock } = require("./helpers");
const bs = require("../services/baleStock");
const delivery = require("../services/baleDelivery");
const { Bale, BaleIssue, BaleEvent } = stock;

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

useDatabase(test);
let receiver, url, secret, key;
let answers; // what the mill's server does next: a status code, or "hang up"; 200 when empty
let received; // every message it was sent: { seq, type, valid }

const event = (seq) => BaleEvent.findOne({ mill: mill._id, seq }).lean();
const seqs = () => received.map((m) => m.seq);
/** Run the worker as it would run `ms` from now. */
const at = (ms) => {
  const t = Date.now() + ms;
  return delivery.deliverDue(() => t);
};
/** Let the push that follows a confirmation at once finish. */
async function settled(seq) {
  for (let i = 0; i < 200; i++) {
    const e = await event(seq);
    if (e && !e.lockedUntil && (e.attempts > 0 || !e.nextAttemptAt)) return e;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`message ${seq} was never tried`);
}

test.before(async () => {
  receiver = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const answer = answers.shift() ?? 200;
      if (answer === "hang up") return req.socket.destroy();
      received.push({
        seq: Number(req.headers["x-slimiot-seq"]),
        type: JSON.parse(body).event,
        valid: req.headers["x-slimiot-signature"] === bs.sign(secret, body),
      });
      res.writeHead(answer).end("x".repeat(200_000)); // a long answer must not matter
    });
  });
  await new Promise((r) => receiver.listen(0, "127.0.0.1", r));
  url = `http://127.0.0.1:${receiver.address().port}/hook`;
});
test.after(() => receiver?.close());

test.beforeEach(async (t) => {
  answers = [];
  received = [];
  // The receiver is on this machine over http, which the real check refuses
  // (test/baleStock.test.js holds it to that).
  t.mock.method(bs, "webhookRefusal", async () => null);
  secret = (await as("asha", "put", "/bales/webhook").send({ url, newSecret: true }).expect(200)).body.secret;
  key = (await putInStock(30)).key;
});

let nextBale = 0;
/** Confirm a laydown of two bales, to be message number `seq`. */
async function confirm(seq) {
  if (seq === 1) nextBale = 0;
  const { issue } = (await as("asha", "post", "/bales/issue").send({ baleNos: [String(nextBale++), String(nextBale++)], mixTitle: `laydown ${seq}` }).expect(201)).body;
  assert.deepEqual([issue.seq, issue.push], [seq, true]);
  return issue;
}

test("the wait between attempts grows from half a minute to an hour", () => {
  const middle = () => 0.5;
  assert.deepEqual([1, 2, 3, 4, 5, 50].map((n) => delivery.retryDelay(n, middle) / MINUTE), [0.5, 2, 8, 32, 60, 60]);
  assert.equal(delivery.retryDelay(1, () => 0) / 1000, 24);
  assert.ok(delivery.retryDelay(1, () => 0.999) / 1000 < 36);
});

test("a message is pushed at once, signed, and not again", async () => {
  await confirm(1);
  const e = await settled(1);
  assert.equal(e.delivered, true);
  assert.ok(e.deliveredAt);
  await at(HOUR);
  assert.deepEqual(received, [{ seq: 1, type: "bales.issued", valid: true }]);
});

test("a message that fails is tried again by itself until it is accepted", async () => {
  answers = [500, "hang up", 503];
  await confirm(1);
  let e = await settled(1);
  assert.equal(e.delivered, false);
  assert.equal(e.lastError, "Your server answered 500.");
  assert.ok(e.nextAttemptAt > new Date(), "the next attempt is planned");

  await at(1000);
  assert.equal((await event(1)).attempts, 1, "not before it is due");

  await at(1 * MINUTE); // cut off while answering
  e = await event(1);
  assert.equal(e.attempts, 2);
  assert.match(e.lastError, /Could not reach your server/);

  await at(5 * MINUTE); // 503
  await at(20 * MINUTE); // accepted
  e = await event(1);
  assert.equal(e.delivered, true);
  assert.equal(e.attempts, 4);
  assert.equal(e.lastError, "");
  assert.equal(e.nextAttemptAt, null);
  assert.ok(received.every((m) => m.valid));
});

test("while one message is failing the later ones wait, and all arrive in order", async () => {
  answers = [500, 500];
  const first = await confirm(1);
  await settled(1);
  await confirm(2);
  const cancelled = await as("asha", "post", `/bales/issues/${first.id}/cancel`);
  assert.equal(cancelled.status, 200, cancelled.text);
  await new Promise((r) => setTimeout(r, 100));
  assert.deepEqual(seqs(), [1], "2 and 3 are not sent past 1");

  await at(1 * MINUTE); // 1 fails again
  await at(5 * MINUTE); // the server is back
  assert.deepEqual(seqs(), [1, 1, 1, 2, 3]);
  assert.equal(received.at(-1).type, "bales.cancelled");
});

test("a restart loses nothing: what was waiting is sent by the next server to start", async () => {
  // The first push never happens, as when the process stops right after saving.
  const issue = await BaleIssue.create({ mill: mill._id, mixTitle: "saved, not sent", bales: [{ baleNo: "0" }], owes: "issued" });
  await delivery.settle(issue);
  assert.deepEqual(seqs(), []);
  await at(0);
  assert.deepEqual(seqs(), [1]);
});

test("a server that died while sending does not block the message for good", async () => {
  answers = [500];
  await confirm(1);
  await settled(1);
  await BaleEvent.updateOne({ mill: mill._id, seq: 1 }, { lockedUntil: new Date(Date.now() + HOUR + delivery.LOCK_MS) });
  await at(HOUR);
  assert.equal(received.length, 1, "someone else has it");
  await at(HOUR + 2 * MINUTE);
  assert.equal((await event(1)).delivered, true);
});

test("several servers working at once send each message once", async () => {
  answers = [500];
  await confirm(1);
  await settled(1);
  await confirm(2);
  await confirm(3);
  received = [];
  await Promise.all(Array.from({ length: 6 }, () => at(1 * MINUTE)));
  assert.deepEqual(seqs(), [1, 2, 3]);
});

test("after three days a message is given up, the next gets its turn, and it can still be collected or sent again", async () => {
  answers = Array(1000).fill(500);
  await confirm(1);
  await settled(1);
  await confirm(2);

  let t = 0;
  while ((await event(1)).nextAttemptAt) {
    t += HOUR * 1.3;
    await at(t);
    assert.ok(t < 5 * 24 * HOUR, "it never gave up");
  }
  assert.ok(t >= delivery.GIVE_UP_AFTER_MS, `gave up after ${t / HOUR} h`);
  const e = await event(1);
  assert.ok(e.gaveUpAt);
  assert.ok(e.attempts > 50, `only ${e.attempts} attempts in three days`);
  assert.ok(seqs().includes(2), "message 2 was tried once 1 was given up");

  const { issues } = (await as("asha", "get", "/bales/status").expect(200)).body;
  assert.ok(issues.flatMap((i) => i.events).find((m) => m.seq === 1).gaveUpAt, "the screen can say so");

  answers = [];
  const again = await as("asha", "post", "/bales/events/1/resend").send({});
  assert.equal(again.body.delivered, true, again.text);

  const collected = await system(key, "get", "/bales/events?after=0");
  assert.deepEqual(collected.body.events.map((x) => x.seq), [1, 2]);
});

test("a message the mill has collected itself is no longer pushed", async () => {
  answers = [500];
  await confirm(1);
  await settled(1);
  await system(key, "get", "/bales/events?after=0");
  await at(HOUR);
  assert.equal(received.length, 1);
  assert.equal((await event(1)).nextAttemptAt, null);
});

test("switching pushing off stops the retries; a new address gets what is waiting", async () => {
  answers = [500];
  await confirm(1);
  await settled(1);
  await as("asha", "put", "/bales/webhook").send({ url: `${url}/new` });
  assert.equal((await settled(1)).delivered, true);

  answers = [500];
  await confirm(2);
  await settled(2);
  received = [];
  await as("asha", "put", "/bales/webhook").send({ url: "" });
  await at(HOUR);
  assert.deepEqual(received, []);
  assert.equal((await event(2)).nextAttemptAt, null);
});

test("a laydown cut off before its message was recorded is finished", async () => {
  const later = Date.now() + delivery.CUT_OFF_AFTER_MS + 1000;
  // Both bales taken, then the process stopped.
  const whole = await BaleIssue.create({ mill: mill._id, mixTitle: "whole", bales: [{ baleNo: "0" }, { baleNo: "1" }], owes: "issued" });
  await Bale.updateMany({ mill: mill._id, baleNo: { $in: ["0", "1"] } }, { status: "issued", issueId: whole._id });
  // Stopped with one of its two bales taken.
  const half = await BaleIssue.create({ mill: mill._id, mixTitle: "half", bales: [{ baleNo: "2" }, { baleNo: "3" }], owes: "issued" });
  await Bale.updateOne({ mill: mill._id, baleNo: "2" }, { status: "issued", issueId: half._id });
  // Cancelled, but stopped before its bales went back or either message was recorded.
  const undone = await BaleIssue.create({ mill: mill._id, mixTitle: "undone", bales: [{ baleNo: "4" }], status: "cancelled", owes: "cancelled" });
  await Bale.updateOne({ mill: mill._id, baleNo: "4" }, { status: "issued", issueId: undone._id });

  assert.equal(await delivery.finishInterrupted(), 0, "not while it may only be slow");
  assert.equal(await delivery.finishInterrupted(later), 3);
  assert.equal(await delivery.finishInterrupted(later), 0, "and only once");

  const events = await BaleEvent.find({ mill: mill._id }).sort({ seq: 1 }).lean();
  const told = events.map((e) => `${e.payload.mixTitle} ${e.type}`);
  assert.deepEqual([...told].sort(), ["undone cancelled", "undone issued", "whole issued"]);
  assert.ok(told.indexOf("undone issued") < told.indexOf("undone cancelled"));
  assert.equal(await BaleIssue.findById(half._id), null, "a laydown that never went through leaves no record");
  const out = (await Bale.find({ mill: mill._id, status: "issued" }).lean()).map((b) => b.baleNo).sort();
  assert.deepEqual(out, ["0", "1"]);
});

test("recording a message twice records it once", async () => {
  const issue = await BaleIssue.create({ mill: mill._id, bales: [{ baleNo: "0" }], owes: "issued" });
  await Promise.all(Array.from({ length: 5 }, () => delivery.announce(issue, "issued")));
  assert.equal(await BaleEvent.countDocuments({ mill: mill._id }), 1);
});
