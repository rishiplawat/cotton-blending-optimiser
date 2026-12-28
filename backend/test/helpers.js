// The accounts, mills and subscriptions are not in this repository. The code
// under test asks for them by their real paths, so stand-ins answer instead:
// two people at one mill, and one at another. Everything else is the real code
// on a real, throwaway database.

process.env.NODE_ENV = "test";

const Module = require("node:module");
const path = require("node:path");
const mongoose = require("mongoose");

const newMill = () => {
  const _id = new mongoose.Types.ObjectId();
  return { _id, isActive: true, defaults: {}, effectivePlan: () => "pro", limits: () => ({ maxSavedCottons: null }), canSaveHistory: () => true, canReadHistory: () => true };
};
const mill = newMill();
const otherMill = newMill();
const person = (name, m) => ({ _id: new mongoose.Types.ObjectId(), name, mill: m });
const people = { asha: person("Asha", mill), ben: person("Ben", mill), stranger: person("Someone else", otherMill) };

const pass = (_req, _res, next) => next();
const standIns = {
  "middleware/auth": {
    requireAuth(req, res, next) {
      req.user = people[req.get("x-test-person")];
      return req.user ? next() : res.status(401).json({ status: "fail", message: "Not signed in." });
    },
  },
  "middleware/mill": { requireMill: (req, _res, next) => ((req.mill = req.user.mill), next()) },
  "middleware/module": { requireModule: () => pass },
  "middleware/subscription": { enforceCottonLimit: pass, enforceVarietyLimit: pass },
  "middleware/demo": { isDemoRequest: () => false },
  "controllers/processController": { requireSaving: pass },
  "models/Mill": { findById: async (id) => [mill, otherMill].find((m) => m._id.equals(id)) ?? null },
};

const root = path.join(__dirname, "..");
const load = Module._load;
Module._load = function (request, parent, isMain) {
  if (request.startsWith(".") && parent?.filename) {
    const id = path.relative(root, path.resolve(path.dirname(parent.filename), request)).split(path.sep).join("/");
    if (standIns[id]) return standIns[id];
  }
  return load.call(this, request, parent, isMain);
};

const express = require("express");
const request = require("supertest");
const { MongoMemoryServer } = require("mongodb-memory-server");
const { logger } = require("../utils/logger");
const { notFoundHandler, errorHandler } = require("../middleware/errorHandler");
const stock = require("../models/BaleStock");

logger.warn = () => {}; // failing deliveries are the point of some tests

const app = express();
app.use(express.json({ limit: "8mb" }));
app.use("/api/cottons", require("../routes/cottons"));
app.use("/api/mixes", require("../routes/mixes"));
app.use("/api/bales", require("../routes/baleStock"));
app.use(notFoundHandler);
app.use(errorHandler);

/** A request from a person, signed in unless `who` is blank. */
const as = (who, method, url) => {
  const r = request(app)[method](`/api${url}`);
  return who ? r.set("x-test-person", who) : r;
};
/** A request from the mill's own system. */
const system = (key, method, url) => request(app)[method](`/api${url}`).set("X-Api-Key", key);

/** Start a database for a test file, empty before each test. */
function useDatabase(test) {
  let mongod;
  test.before(async () => {
    mongod = await MongoMemoryServer.create();
    await mongoose.connect(mongod.getUri("cotton-test"));
    await Promise.all(Object.values(mongoose.models).map((m) => m.init()));
  });
  test.after(async () => {
    await mongoose.disconnect();
    await mongod?.stop();
  });
  // Straight to the collections: the mix model itself refuses to delete.
  test.beforeEach(() => Promise.all(Object.values(mongoose.models).map((m) => m.collection.deleteMany({}))));
}

/** Put `n` bales in the mill's stock, numbered from 0, and return their numbers and the mill's key. */
async function putInStock(n) {
  const { apiKey } = (await as("asha", "post", "/bales/key").send({}).expect(201)).body;
  const nos = Array.from({ length: n }, (_, i) => String(i));
  await system(apiKey, "post", "/bales/stock").send({ bales: nos.map((baleNo) => ({ baleNo, variety: "S6", lot: "L1", weightKg: 170 })) }).expect(200);
  return { nos, key: apiKey };
}

module.exports = { mill, people, stock, as, system, useDatabase, putInStock };
