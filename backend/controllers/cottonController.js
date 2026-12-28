// Cotton inventory: the mill's own lots, with prices and test results.
//
// Every query is scoped to req.mill, which comes from the authenticated
// session. A mill id is never read from the request, so one mill cannot address
// another's lots by guessing an identifier.

const CottonLot = require("../models/CottonLot");
const { AppError } = require("../utils/appError");
const { costBasisOf } = require("../data/cottonUnits");

const PROPERTY_KEYS = [
  "twoPointFivePercSpanLength",
  "fiftyPercSpanLength",
  "upperHalfMeanLength",
  "meanLength",
  "micronaire",
  "strength",
  "reflectance",
  "maturityPerc",
  "shortFibrePerc",
];

/** Pick only known property keys, coercing blanks to null rather than 0. */
function readProperties(input = {}) {
  const out = {};
  for (const key of PROPERTY_KEYS) {
    const value = input[key];
    out[key] = value === "" || value === undefined || value === null ? null : Number(value);
  }
  return out;
}

function readLotFields(body) {
  return {
    name: String(body.name || "").trim(),
    reference: String(body.reference || "").trim(),
    // Either basis may be the one the mill holds. The model derives the other
    // from the bale weight, so only the entered figure is read here.
    costBasis: costBasisOf(body),
    costPerCandy: Number(body.costPerCandy),
    costPerBale: Number(body.costPerBale),
    weightPerBale: Number(body.weightPerBale),
    trashPerc: Number(body.trashPerc) || 0,
    lintLossPerc: Number(body.lintLossPerc) || 0,
    comberNoilPerc: Number(body.comberNoilPerc) || 0,
    // Cotton, or spinning waste for open-end mixings.
    kind: ["comber-noil", "flat-strip", "other-waste"].includes(body.kind) ? body.kind : "cotton",
    availableBales:
      body.availableBales === "" || body.availableBales === undefined || body.availableBales === null
        ? null
        : Number(body.availableBales),
    properties: readProperties(body.properties),
  };
}

function validate(fields) {
  if (!fields.name) throw new AppError(400, "A cotton name is required.");
  if (!Number.isFinite(fields.weightPerBale) || fields.weightPerBale <= 0) {
    throw new AppError(400, "Weight per bale must be a positive number.");
  }
  // Validate whichever basis was chosen, and name that one in the message —
  // telling someone entering a candy rate that their bale cost is invalid
  // sends them looking at the wrong field.
  const entered = fields.costBasis === "bale" ? fields.costPerBale : fields.costPerCandy;
  if (!Number.isFinite(entered) || entered <= 0) {
    throw new AppError(
      400,
      fields.costBasis === "bale"
        ? "Cost per bale must be a positive number."
        : "Cost per candy must be a positive number."
    );
  }
  // The model computes the other figure from the bale weight; clear whatever
  // arrived for it so a stale or mismatched value cannot survive the round
  // trip and quietly become the cost the optimiser uses.
  if (fields.costBasis === "bale") fields.costPerCandy = null;
  else fields.costPerBale = undefined;
  const waste = fields.trashPerc + fields.lintLossPerc + fields.comberNoilPerc;
  if (waste >= 100) {
    throw new AppError(
      400,
      `Trash, lint loss and comber noil come to ${waste}% — no spinnable fibre would remain.`
    );
  }
}

/** GET /api/cottons */
exports.list = async (req, res, next) => {
  try {
    const includeRetired = req.query.includeRetired === "true";
    const filter = { mill: req.mill._id };
    if (!includeRetired) filter.isActive = true;

    const lots = await CottonLot.find(filter).sort({ name: 1 });
    res.json({ status: "success", cottons: lots });
  } catch (err) {
    next(err);
  }
};

/** POST /api/cottons */
exports.create = async (req, res, next) => {
  try {
    const fields = readLotFields(req.body);
    validate(fields);

    // Enforce the plan's saved-cotton cap. Counts only active lots, so retiring
    // one frees a slot without destroying the history that references it.
    const limit = req.mill.limits().maxSavedCottons;
    if (limit !== null) {
      const current = await CottonLot.countDocuments({ mill: req.mill._id, isActive: true });
      if (current >= limit) {
        throw new AppError(
          402,
          `Your ${req.mill.effectivePlan()} plan allows ${limit} saved cottons. Retire one, or upgrade to add more.`,
          { limit, current, upgradeRequired: true }
        );
      }
    }

    const lot = await CottonLot.create({
      ...fields,
      mill: req.mill._id,
      createdBy: req.user._id,
      updatedBy: req.user._id,
    });

    res.status(201).json({ status: "success", cotton: lot });
  } catch (err) {
    next(err);
  }
};

/** PATCH /api/cottons/:id */
exports.update = async (req, res, next) => {
  try {
    const lot = await CottonLot.findOne({ _id: req.params.id, mill: req.mill._id });
    if (!lot) throw new AppError(404, "That cotton is not in your inventory.");

    const fields = readLotFields({ ...lot.toObject(), ...req.body });
    validate(fields);

    Object.assign(lot, fields, { updatedBy: req.user._id });
    await lot.save();

    // Note: this does not touch any past mix. Each MixJob holds its own copy of
    // the prices and properties it was solved from, so re-pricing a lot never
    // rewrites what a historical mix appears to have cost.
    res.json({ status: "success", cotton: lot });
  } catch (err) {
    next(err);
  }
};

/**
 * POST /api/cottons/:id/retire  (and /restore)
 *
 * Retiring, not deleting. A lot named by a past mix must stay resolvable, and
 * the mix history is append-only.
 */
exports.setActive = (isActive) => async (req, res, next) => {
  try {
    const lot = await CottonLot.findOne({ _id: req.params.id, mill: req.mill._id });
    if (!lot) throw new AppError(404, "That cotton is not in your inventory.");

    lot.isActive = isActive;
    lot.updatedBy = req.user._id;
    await lot.save();

    res.json({ status: "success", cotton: lot });
  } catch (err) {
    next(err);
  }
};
