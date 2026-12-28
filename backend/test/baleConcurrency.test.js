// People confirming laydowns at the same moment. A bale must never end up in
// two laydowns, a refused laydown must leave nothing behind, and the mill's
// system must hear about every laydown that went through.

const test = require("node:test");
const assert = require("node:assert/strict");
const { mill, stock, as, system, useDatabase, putInStock } = require("./helpers");
const { Bale, BaleIssue, BaleEvent } = stock;

useDatabase(test);
const confirm = (baleNos, mixTitle = "") => as("asha", "post", "/bales/issue").send({ baleNos, mixTitle });
const clear = () => Promise.all([Bale, BaleIssue, BaleEvent].map((m) => m.deleteMany({})));

/** What must be true of the stock whatever order the requests ran in. */
async function assertConsistent(succeeded) {
  const [bales, issues, events] = await Promise.all([
    Bale.find({ mill: mill._id }).lean(),
    BaleIssue.find({ mill: mill._id }).lean(),
    BaleEvent.find({ mill: mill._id }).sort({ seq: 1 }).lean(),
  ]);
  assert.equal(issues.length, succeeded, "a refused laydown leaves no record");
  assert.equal(events.length, succeeded, "one message for each laydown that went through");

  const inLaydowns = issues.flatMap((i) => i.bales.map((b) => b.baleNo));
  assert.equal(new Set(inLaydowns).size, inLaydowns.length, "no bale is in two laydowns");

  const issuedTo = new Map(issues.flatMap((i) => i.bales.map((b) => [b.baleNo, String(i._id)])));
  for (const b of bales) {
    if (issuedTo.has(b.baleNo)) {
      assert.equal(b.status, "issued", `bale ${b.baleNo} is in a laydown, so it has left the stock`);
      assert.equal(String(b.issueId), issuedTo.get(b.baleNo));
    } else {
      assert.equal(b.status, "available", `bale ${b.baleNo} is in no laydown, so it is still in stock`);
      assert.equal(b.issueId, null);
    }
  }
}

test("eight people confirm the same bales at once: at most one gets them", async () => {
  for (let round = 0; round < 5; round++) {
    await clear();
    const { nos } = await putInStock(40);
    const answers = await Promise.all(Array.from({ length: 8 }, () => confirm(nos)));
    const ok = answers.filter((r) => r.status === 201).length;
    assert.ok(ok <= 1, `${ok} people were given the same bales`);
    assert.ok(answers.every((r) => r.status === 201 || r.status === 409), answers.map((r) => r.status).join());
    await assertConsistent(ok);
  }
});

test("laydowns that share only some bales: nobody is left with part of one", async () => {
  for (let round = 0; round < 5; round++) {
    await clear();
    const { nos } = await putInStock(60);
    // Each takes 20 bales and shares 10 with the next.
    const answers = await Promise.all([0, 10, 20, 30, 40].map((from) => confirm(nos.slice(from, from + 20))));
    await assertConsistent(answers.filter((r) => r.status === 201).length);
  }
});

test("laydowns with no bale in common all go through, and are numbered without a gap", async () => {
  const { nos } = await putInStock(100);
  const answers = await Promise.all(Array.from({ length: 10 }, (_, i) => confirm(nos.slice(i * 10, i * 10 + 10))));
  assert.deepEqual(answers.map((r) => r.status), Array(10).fill(201));
  await assertConsistent(10);
  const seqs = (await BaleEvent.find({ mill: mill._id }).sort({ seq: 1 }).lean()).map((e) => e.seq);
  assert.deepEqual(seqs, seqs.map((_, i) => seqs[0] + i));
});

test("the mill's system hears of every laydown, even when one is slow to be recorded", async (t) => {
  const { nos, key } = await putInStock(20);

  // Hold back the first message on its way to the database, and let a second
  // laydown go through meanwhile.
  const create = BaleEvent.create.bind(BaleEvent);
  let release;
  const held = new Promise((r) => (release = r));
  let calls = 0;
  t.mock.method(BaleEvent, "create", async (doc) => {
    if (++calls === 1) await held;
    return create(doc);
  });

  const first = confirm(nos.slice(0, 10), "slow");
  const firstAnswer = first.then((r) => r);
  while (calls < 1) await new Promise((r) => setTimeout(r, 5));
  assert.equal((await confirm(nos.slice(10), "quick")).status, 201);

  // The mill's system collects now, as it does once a minute…
  const collect = (after) => system(key, "get", `/bales/events?after=${after}`);
  const one = await collect(0);
  release();
  assert.equal((await firstAnswer).status, 201);
  // …and again later, asking for what came after the last one it has.
  const two = await collect(one.body.last);

  const heard = [...one.body.events, ...two.body.events].map((e) => e.mixTitle).sort();
  assert.deepEqual(heard, ["quick", "slow"]);
});
