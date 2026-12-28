// Bales in from the mill's database, a laydown takes them out once, and the
// mill's system collects the deductions in order.

const test = require("node:test");
const assert = require("node:assert/strict");
const { as, system, useDatabase, putInStock } = require("./helpers");
const bs = require("../services/baleStock");

useDatabase(test);
const inStock = async (who = "asha") => (await as(who, "get", "/bales/available").expect(200)).body.bales.map((b) => b.baleNo).sort();
const confirm = (who, baleNos, mixTitle = "") => as(who, "post", "/bales/issue").send({ baleNos, mixTitle });

test("a bale is put in one form; a maturity ratio is read as a percentage", () => {
  const r = bs.validateBale({ baleNo: " B-101 ", variety: "Shankar-6", weightKg: "170", uhml: 29.1, mic: "4.0", maturity: 0.86, rd: 999 });
  assert.equal(r.ok, true);
  assert.deepEqual([r.value.baleNo, r.value.weightKg, r.value.props.maturity], ["B-101", 170, 86]);
  assert.equal(r.value.props.rd, undefined, "an impossible reading is dropped, with a warning");
  assert.equal(r.warnings.length, 1);
  assert.equal(bs.validateBale({ variety: "x" }).ok, false, "a bale needs a number");
  assert.equal(bs.validateBale({ baleNo: "1" }).ok, false, "a bale needs a variety or a lot");
});

test("a laydown takes its bales out once, and cancelling puts them back", async () => {
  const { key } = await putInStock(3);
  const done = await confirm("asha", ["0", "1"], "40s laydown").expect(201);
  assert.deepEqual(await inStock(), ["2"]);
  await confirm("ben", ["1", "2"]).expect(409);

  // The mill's database still lists bale 0 until it deducts it: it stays out.
  await system(key, "post", "/bales/stock").send({ bales: [{ baleNo: "0", variety: "S6" }] }).expect(200);
  assert.deepEqual(await inStock(), ["2"]);

  const first = (await system(key, "get", "/bales/events?after=0").expect(200)).body;
  assert.deepEqual(first.events.map((e) => [e.seq, e.type, e.by, e.totalKg, e.bales.map((b) => b.baleNo)]), [[1, "issued", "Asha", 340, ["0", "1"]]]);

  await as("ben", "post", `/bales/issues/${done.body.issue.id}/cancel`).expect(200);
  await as("ben", "post", `/bales/issues/${done.body.issue.id}/cancel`).expect(404);
  assert.deepEqual(await inStock(), ["0", "1", "2"]);
  const next = (await system(key, "get", `/bales/events?after=${first.last}`).expect(200)).body;
  assert.deepEqual(next.events.map((e) => [e.seq, e.type]), [[2, "cancelled"]]);
});

test("a full stock sent in parts: bales it no longer lists are gone", async () => {
  const { key } = await putInStock(3);
  const part = (body) => system(key, "post", "/bales/stock").send({ syncId: "monday", ...body }).expect(200);
  await part({ bales: [{ baleNo: "0", variety: "S6" }] });
  await part({ bales: [{ baleNo: "1", variety: "S6" }] });
  assert.equal((await part({ complete: true })).body.removed, 1);
  assert.deepEqual(await inStock(), ["0", "1"]);
});

test("one mill cannot see or take another's bales, and a wrong key gets nothing", async () => {
  await putInStock(2);
  assert.deepEqual(await inStock("stranger"), []);
  await confirm("stranger", ["0"]).expect(409);
  await as("", "get", "/bales/available").expect(401);
  await system("bk_wrong_key", "get", "/bales/events").expect(401);
});

test("messages are pushed only to a public https address", async () => {
  for (const url of ["http://example.com/hook", "https://127.0.0.1/hook", "https://192.168.1.10/hook", "https://169.254.169.254/latest", "https://[::1]/hook", "https://[::ffff:127.0.0.1]/hook", "https://me:secret@example.com/hook"]) {
    assert.ok(await bs.webhookRefusal(url), url);
    await as("asha", "put", "/bales/webhook").send({ url }).expect(400);
  }
  assert.equal(await bs.webhookRefusal("https://8.8.8.8/hook"), null);
});
