// Running and recording mixes.
//
// `solve` computes and returns without touching the database; `save` records a
// result. They are separate on purpose: a mixing master iterates — try a target,
// see the cost, adjust — and only some of those attempts are worth keeping.
// Auto-saving every attempt would bury the real laydown in noise, and since
// history cannot be deleted, that noise would be permanent.
//
// It also gives the demo account something honest to do: solve is on its
// allowlist, save is not.

const CottonLot = require("../models/CottonLot");
const MixJob = require("../models/MixJob");
const solver = require("../services/solverClient");
const { standardTargets } = require("../withheld");
const {
  candyRateToBaleCost,
  baleCostToCandyRate,
  costBasisOf,
} = require("../data/cottonUnits");
const { isDemoRequest } = require("../middleware/demo");
const { AppError } = require("../utils/appError");

const TARGET_KEYS = [
  "twoPointFivePercSpanLength",
  "fiftyPercSpanLength",
  "upperHalfMeanLength",
  "meanLength",
  "micronaire",
  "strength",
  "reflectance",
  "maturityPerc",
  "shortFibrePerc",
  "uniformityIndex",
  "elongation",
  "yellowness",
];

// camelCase (our API) <-> snake_case (the solver's schema).
const TO_SNAKE = {
  twoPointFivePercSpanLength: "two_point_five_perc_span_length",
  fiftyPercSpanLength: "fifty_perc_span_length",
  upperHalfMeanLength: "upper_half_mean_length",
  meanLength: "mean_length",
  micronaire: "micronaire",
  strength: "strength",
  reflectance: "reflectance",
  maturityPerc: "maturity_perc",
  shortFibrePerc: "short_fibre_perc",
  uniformityIndex: "uniformity_index",
  elongation: "elongation",
  yellowness: "yellowness",
};
const TO_CAMEL = Object.fromEntries(Object.entries(TO_SNAKE).map(([k, v]) => [v, k]));

const num = (v) =>
  v === "" || v === null || v === undefined || Number.isNaN(Number(v)) ? null : Number(v);

/**
 * Build quality targets.
 *
 * A mill either types its own limits or asks for the standard ones for the yarn
 * it is spinning. The standards are not in the public version (see withheld.js).
 */
function buildTargets(body) {
  const source = body.targetSource === "system" ? "system" : "user";

  if (source === "user") {
    const targets = {};
    for (const key of TARGET_KEYS) {
      const t = body.targets?.[key] || {};
      targets[key] = { min: num(t.min), max: num(t.max) };
    }
    return { source, targets };
  }

  return { source, ...standardTargets(body) };
}

/**
 * Resolve the cottons for a mix.
 *
 * Accepts either a saved lot id or a full inline definition, so a mill can try
 * a cotton it is considering buying without first adding it to inventory.
 */
async function resolveCottons(body, millId) {
  const requested = Array.isArray(body.cottons) ? body.cottons : [];
  if (requested.length === 0) throw new AppError(400, "Add at least one cotton to the mix.");

  const lotIds = requested.map((c) => c.lotId).filter(Boolean);
  const lots = lotIds.length
    ? await CottonLot.find({ _id: { $in: lotIds }, mill: millId })
    : [];
  const lotsById = new Map(lots.map((l) => [String(l._id), l]));

  return requested.map((entry, index) => {
    const minBales = Number(entry.minBales) || 0;
    const maxBales =
      entry.maxBales === "" || entry.maxBales === undefined || entry.maxBales === null
        ? null
        : Number(entry.maxBales);

    if (entry.lotId) {
      const lot = lotsById.get(String(entry.lotId));
      // Scoped to the mill above, so a missing lot means it is not theirs.
      if (!lot) throw new AppError(404, `Cotton ${index + 1} is not in your inventory.`);
      return {
        lot,
        solverInput: lot.toSolverInput({ minBales, maxBales }),
        snapshot: {
          lot: lot._id,
          name: lot.name,
          costBasis: lot.costBasis || "candy",
          costPerCandy: lot.costPerCandy ?? null,
          costPerBale: lot.costPerBale,
          weightPerBale: lot.weightPerBale,
          trashPerc: lot.trashPerc,
          lintLossPerc: lot.lintLossPerc,
          comberNoilPerc: lot.comberNoilPerc,
          waste: lot.kind && lot.kind !== "cotton",
          minBales,
          maxBales,
          properties: lot.properties?.toObject ? lot.properties.toObject() : lot.properties,
        },
      };
    }

    const name = String(entry.name || "").trim();
    if (!name) throw new AppError(400, `Cotton ${index + 1} needs a name.`);

    const weightPerBale = num(entry.weightPerBale);
    if (!weightPerBale || weightPerBale <= 0) throw new AppError(400, `"${name}" needs a bale weight.`);

    // Priced per candy or per bale. The optimiser counts bales, so a candy
    // rate is converted here using this cotton's own bale weight — which is
    // exactly why the two cannot be treated as interchangeable: the same rate
    // against a 160 kg bale and a 170 kg bale is a different cost per bale.
    const basis = costBasisOf(entry);
    const costPerCandy = num(entry.costPerCandy);
    let costPerBale = num(entry.costPerBale);

    if (basis === "candy") {
      if (!costPerCandy || costPerCandy <= 0) {
        throw new AppError(400, `"${name}" needs a cost per candy.`);
      }
      costPerBale = candyRateToBaleCost(costPerCandy, weightPerBale);
    } else if (!costPerBale || costPerBale <= 0) {
      throw new AppError(400, `"${name}" needs a cost per bale.`);
    }

    // Comber noil is a property of the mix, not of a cotton: the comber works
    // on the blended lap. It still arrives per cotton for API compatibility,
    // but a figure between zero and 8% cannot describe a real comber, and one
    // above 32% is not an economic extraction. Refused rather than costed,
    // because the cost of a mix moves with it.
    const noil = num(entry.comberNoilPerc) || 0;
    if (noil !== 0 && (noil < 8 || noil > 32)) {
      throw new AppError(
        400,
        `"${name}" has a comber noil of ${noil}%. A combed mix extracts between 8% and 32%; ` +
          "use zero for carded."
      );
    }

    const properties = Object.fromEntries(TARGET_KEYS.map((k) => [k, num(entry.properties?.[k])]));
    const snapshot = {
      lot: null,
      name,
      costBasis: basis,
      costPerCandy: basis === "candy" ? costPerCandy : baleCostToCandyRate(costPerBale, weightPerBale),
      costPerBale,
      weightPerBale,
      trashPerc: num(entry.trashPerc) || 0,
      lintLossPerc: num(entry.lintLossPerc) || 0,
      comberNoilPerc: noil,
      waste: entry.waste === true || (typeof entry.kind === "string" && entry.kind !== "cotton"),
      minBales,
      maxBales,
      properties,
    };

    return {
      lot: null,
      snapshot,
      solverInput: {
        name,
        cost_per_bale: snapshot.costPerBale,
        weight_per_bale: snapshot.weightPerBale,
        trash_perc: snapshot.trashPerc,
        lint_loss_perc: snapshot.lintLossPerc,
        comber_noil_perc: snapshot.comberNoilPerc,
        waste: snapshot.waste,
        min_bales: minBales,
        max_bales: maxBales,
        properties: Object.fromEntries(
          Object.entries(properties).map(([k, v]) => [TO_SNAKE[k], v])
        ),
      },
    };
  });
}

/** Assemble the solver request and run it. Shared by solve and save. */
async function runSolve(req) {
  const testMode = req.body.testMode === "ICC" ? "ICC" : "HVI";
  const targetWeight = num(req.body.targetWeight);
  if (!targetWeight || targetWeight <= 0) {
    throw new AppError(400, "Enter the quantity you need, in kg.");
  }

  const defaults = req.mill.defaults || {};
  const weightBasis = req.body.weightBasis || defaults.weightBasis || "clean";
  const tolerance = num(req.body.weightTolerancePerc) ?? defaults.weightTolerancePerc ?? 2;

  const { source, targets } = buildTargets({ ...req.body, testMode });
  const cottons = await resolveCottons(req.body, req.mill._id);

  // Blow-room lint loss and comber noil belong to the mix, not to a cotton.
  // Both machines work on blended stock, so each is one extraction rate for
  // the laydown. Trash is the exception and stays with the cotton, because it
  // arrives in the bale.
  //
  // Applied over whatever each cotton carried, including a saved lot's own
  // stored figures. Without this a mix built from inventory would silently use
  // per-lot values and ignore what the user actually asked for.
  const lintLossPerc = num(req.body.lintLossPerc) ?? null;
  if (lintLossPerc !== null && (lintLossPerc < 0 || lintLossPerc > 15)) {
    throw new AppError(
      400,
      `A blow-room lint loss of ${lintLossPerc}% is not plausible. It is normally a few per cent.`
    );
  }

  const comberNoilPerc = num(req.body.comberNoilPerc) || 0;
  if (comberNoilPerc !== 0 && (comberNoilPerc < 8 || comberNoilPerc > 32)) {
    throw new AppError(
      400,
      `A comber noil of ${comberNoilPerc}% is not a combed mix. Use zero for carded, ` +
        "or a figure between 8% and 32%."
    );
  }
  for (const c of cottons) {
    if (req.body.comberNoilPerc !== undefined) {
      c.solverInput.comber_noil_perc = comberNoilPerc;
      c.snapshot.comberNoilPerc = comberNoilPerc;
    }
    if (lintLossPerc !== null) {
      c.solverInput.lint_loss_perc = lintLossPerc;
      c.snapshot.lintLossPerc = lintLossPerc;
    }
  }

  // Ring or open-end (rotor), and for open-end the most spinning waste the mixing may carry.
  const spinningSystem = req.body.spinningSystem === "oe" ? "oe" : "ring";
  const maxWastePerc = num(req.body.maxWastePerc);
  if (maxWastePerc !== null && maxWastePerc !== undefined && (maxWastePerc < 0 || maxWastePerc > 60)) {
    throw new AppError(400, `A waste share of ${maxWastePerc}% is not plausible; give 0 to 60 %.`);
  }

  const solverRequest = {
    max_waste_perc: maxWastePerc ?? null,
    test_mode: testMode,
    target_weight: targetWeight,
    weight_basis: weightBasis,
    weight_tolerance_perc: tolerance,
    cottons: cottons.map((c) => c.solverInput),
    targets: Object.fromEntries(
      TARGET_KEYS.map((k) => [TO_SNAKE[k], { min: targets[k].min, max: targets[k].max }])
    ),
  };

  const result = await solver.solve(solverRequest);

  // Merge each cotton's result back onto its snapshot.
  const byName = new Map((result.cottons || []).map((c) => [c.name, c]));
  const merged = cottons.map(({ snapshot }) => {
    const r = byName.get(snapshot.name);
    return {
      ...snapshot,
      bales: r?.bales ?? 0,
      weight: r?.weight ?? 0,
      cleanWeight: r?.clean_weight ?? 0,
      cost: r?.cost ?? 0,
      sharePerc: r?.share_perc ?? 0,
    };
  });

  const achieved = Object.fromEntries(
    Object.entries(result.achieved || {}).map(([k, v]) => [TO_CAMEL[k] || k, v])
  );

  return {
    testMode,
    targetSource: source,
    targets,
    targetWeight,
    weightBasis,
    weightTolerancePerc: tolerance,
    lintLossPerc: lintLossPerc ?? 0,
    comberNoilPerc,
    spunCount: num(req.body.spunCount),
    usterLevel: num(req.body.usterLevel),
    spinningSystem,
    maxWastePerc: maxWastePerc ?? null,
    cottons: merged,
    status: result.status,
    message: result.message,
    totalBales: result.total_bales,
    totalWeight: result.total_weight,
    totalCleanWeight: result.total_clean_weight,
    totalCost: result.total_cost,
    costPerUnitWeight: result.cost_per_unit_weight,
    costPerUnitCleanWeight: result.cost_per_unit_clean_weight,
    wastagePerc: result.wastage_perc,
    achieved,
    ignoredProperties: (result.ignored_properties || []).map((k) => TO_CAMEL[k] || k),
    sci: result.sci,
    diagnostics: (result.diagnostics || []).map((d) => ({
      ...d,
      property: TO_CAMEL[d.property] || d.property,
    })),
    solveSeconds: result.solve_seconds,
  };
}

/** POST /api/mixes/solve — compute and return. Saves nothing. */
exports.solve = async (req, res, next) => {
  try {
    const result = await runSolve(req);
    res.json({
      status: "success",
      result,
      // Tell the client up front whether saving is available, so the UI can
      // label the button honestly instead of offering an action that 403s.
      canSave:
        !isDemoRequest(req) && req.user.role !== "viewer" && req.mill.canSaveHistory(),
    });
  } catch (err) {
    next(err);
  }
};

/** POST /api/mixes — re-solve and record the result. */
exports.save = async (req, res, next) => {
  try {
    // A lapsed free trial may still run mixes — seeing the answer is what
    // makes the product worth paying for — but may not keep them.
    if (!req.mill.canSaveHistory()) {
      throw new AppError(
        402,
        "Your free trial has ended, so mixes are no longer saved. Subscribe to keep this one and restore your earlier mixes.",
        { trialExpired: true, upgradeRequired: true }
      );
    }
    const result = await runSolve(req);

    // Re-solved rather than trusting a result posted by the client: otherwise
    // anyone could store a fabricated mix claiming any cost they liked.
    const job = await MixJob.create({
      ...result,
      mill: req.mill._id,
      createdBy: req.user._id,
      createdByName: req.user.name,
      title: String(req.body.title || "").trim(),
      notes: String(req.body.notes || "").trim(),
    });

    res.status(201).json({ status: "success", mix: job });
  } catch (err) {
    next(err);
  }
};

/** GET /api/mixes — history, newest first. */
exports.list = async (req, res, next) => {
  try {
    // Access is gated, not the data. Nothing has been deleted — history is
    // append-only — so subscribing restores every mix intact.
    if (!req.mill.canReadHistory()) {
      return res.json({
        status: "success",
        mixes: [],
        total: 0,
        locked: true,
        message:
          "Your free trial has ended. Your saved mixes are safe and will reappear as soon as you subscribe.",
      });
    }
    const limit = Math.min(Number(req.query.limit) || 50, 200);
    const skip = Number(req.query.skip) || 0;

    const filter = { mill: req.mill._id };
    if (req.query.status) filter.status = req.query.status;

    const [jobs, total] = await Promise.all([
      MixJob.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit),
      MixJob.countDocuments(filter),
    ]);

    res.json({
      status: "success",
      mixes: jobs.map((j) => j.toSummary()),
      total,
      limit,
      skip,
    });
  } catch (err) {
    next(err);
  }
};

/** GET /api/mixes/:id — one mix in full, including its input snapshot. */
exports.get = async (req, res, next) => {
  try {
    if (!req.mill.canReadHistory()) {
      throw new AppError(
        402,
        "Your free trial has ended. Your saved mixes are safe and will reappear as soon as you subscribe.",
        { trialExpired: true, upgradeRequired: true }
      );
    }
    const job = await MixJob.findOne({ _id: req.params.id, mill: req.mill._id });
    if (!job) throw new AppError(404, "That mix is not in your history.");
    res.json({ status: "success", mix: job });
  } catch (err) {
    next(err);
  }
};

/**
 * POST /api/mixes/:id/supersede — mark, never delete.
 * The API has no delete route for history and must not gain one.
 */
exports.supersede = async (req, res, next) => {
  try {
    const job = await MixJob.findOne({ _id: req.params.id, mill: req.mill._id });
    if (!job) throw new AppError(404, "That mix is not in your history.");

    let replacement = null;
    if (req.body.supersededBy) {
      replacement = await MixJob.findOne({ _id: req.body.supersededBy, mill: req.mill._id });
      if (!replacement) throw new AppError(400, "The replacement mix is not in your history.");
    }

    job.supersededBy = replacement?._id ?? null;
    job.supersededAt = new Date();
    job.supersededReason = String(req.body.reason || "").trim();
    await job.save();

    res.json({ status: "success", mix: job.toSummary() });
  } catch (err) {
    next(err);
  }
};

/** GET /api/mixes/standard-targets?testMode=&usterLevel=&spunCount= */
exports.standardTargets = async (req, res, next) => {
  try {
    const testMode = req.query.testMode === "ICC" ? "ICC" : "HVI";
    const usterLevel = Number(req.query.usterLevel);
    const spunCount = Number(req.query.spunCount);

    const { targets, standard } = buildTargets({
      targetSource: "system",
      testMode,
      usterLevel,
      spunCount,
      spinningSystem: req.query.spinningSystem === "oe" ? "oe" : "ring",
    });

    res.json({ status: "success", targets, standard });
  } catch (err) {
    next(err);
  }
};

/* ── Bale-wise mixing ─────────────────────────────────────────────────────── */

const MAX_BALES = Number(process.env.BALE_MIX_MAX_BALES) || 3000;

/**
 * POST /api/mixes/bales/solve — pick individual bales from bale-wise test data.
 *
 * Body: { testMode, targetWeight, weightBasis, weightTolerancePerc, lintLossPerc,
 *         comberNoilPerc, targetSource, targets | spunCount + usterLevel,
 *         bales: [{ baleNo, variety, lot, weight, cost, trashPerc, properties }] }
 *
 * Computes and returns; saves nothing. Each bale's own test values are used,
 * so the result is the list of bale numbers to pick, grouped by variety.
 */
exports.solveBales = async (req, res, next) => {
  try {
    const body = req.body || {};
    const testMode = body.testMode === "ICC" ? "ICC" : "HVI";
    const targetWeight = num(body.targetWeight);
    if (!targetWeight || targetWeight <= 0) throw new AppError(400, "Enter the quantity you need, in kg.");

    const defaults = req.mill.defaults || {};
    const weightBasis = body.weightBasis === "gross" ? "gross" : body.weightBasis === "clean" ? "clean" : defaults.weightBasis || "clean";
    const tolerance = num(body.weightTolerancePerc) ?? defaults.weightTolerancePerc ?? 2;
    const lintLossPerc = num(body.lintLossPerc) ?? 0;
    if (lintLossPerc < 0 || lintLossPerc > 15) {
      throw new AppError(400, `A blow-room lint loss of ${lintLossPerc}% is not plausible. It is normally a few per cent.`);
    }
    const comberNoilPerc = num(body.comberNoilPerc) || 0;
    if (comberNoilPerc !== 0 && (comberNoilPerc < 8 || comberNoilPerc > 32)) {
      throw new AppError(400, `A comber noil of ${comberNoilPerc}% is not a combed mix. Use zero for carded, or a figure between 8% and 32%.`);
    }

    const raw = Array.isArray(body.bales) ? body.bales : [];
    if (!raw.length) throw new AppError(400, "Add the bales to choose from.");
    if (raw.length > MAX_BALES) {
      throw new AppError(400, `That is ${raw.length} bales; one bale-wise mix takes up to ${MAX_BALES}.`);
    }

    const { source, targets } = buildTargets({ ...body, testMode });

    const seen = new Set();
    const bales = raw.map((b, i) => {
      const row = i + 1;
      const baleNo = String(b?.baleNo ?? "").trim();
      const variety = String(b?.variety ?? "").trim();
      if (!baleNo) throw new AppError(400, `Row ${row}: the bale number is missing.`);
      if (!variety) throw new AppError(400, `Bale ${baleNo}: the variety is missing.`);
      if (seen.has(baleNo)) throw new AppError(400, `Bale ${baleNo} appears more than once.`);
      seen.add(baleNo);
      const weight = num(b.weight);
      const cost = num(b.cost);
      if (!(weight > 0)) throw new AppError(400, `Bale ${baleNo}: enter its weight in kg.`);
      if (!(cost > 0)) throw new AppError(400, `Bale ${baleNo}: enter its cost.`);
      const trash = num(b.trashPerc) ?? 0;
      const properties = Object.fromEntries(
        TARGET_KEYS.map((k) => [TO_SNAKE[k], num(b.properties?.[k])])
      );
      return {
        bale_no: baleNo.slice(0, 64),
        variety: variety.slice(0, 128),
        lot: b.lot ? String(b.lot).trim().slice(0, 64) : null,
        weight,
        cost,
        trash_perc: trash,
        properties,
      };
    });

    const result = await solver.solveBales({
      test_mode: testMode,
      bales,
      target_weight: targetWeight,
      weight_basis: weightBasis,
      weight_tolerance_perc: tolerance,
      lint_loss_perc: lintLossPerc,
      comber_noil_perc: comberNoilPerc,
      targets: Object.fromEntries(
        TARGET_KEYS.map((k) => [TO_SNAKE[k], { min: targets[k].min, max: targets[k].max }])
      ),
    });

    const camel = (obj) => Object.fromEntries(Object.entries(obj || {}).map(([k, v]) => [TO_CAMEL[k] || k, v]));
    res.json({
      status: "success",
      result: {
        testMode,
        targetSource: source,
        targets,
        targetWeight,
        weightBasis,
        weightTolerancePerc: tolerance,
        lintLossPerc,
        comberNoilPerc,
        status: result.status,
        message: result.message,
        availableBales: result.available_bales,
        totalBales: result.total_bales,
        totalWeight: result.total_weight,
        totalCleanWeight: result.total_clean_weight,
        totalCost: result.total_cost,
        costPerUnitWeight: result.cost_per_unit_weight,
        costPerUnitCleanWeight: result.cost_per_unit_clean_weight,
        wastagePerc: result.wastage_perc,
        achieved: camel(result.achieved),
        ignoredProperties: (result.ignored_properties || []).map((k) => TO_CAMEL[k] || k),
        sci: result.sci,
        diagnostics: (result.diagnostics || []).map((d) => ({ ...d, property: TO_CAMEL[d.property] || d.property })),
        solveSeconds: result.solve_seconds,
        varieties: (result.varieties || []).map((v) => ({
          variety: v.variety,
          bales: v.bales,
          available: v.available,
          weight: v.weight,
          cleanWeight: v.clean_weight,
          cost: v.cost,
          sharePerc: v.share_perc,
          baleNos: v.bale_nos,
        })),
        picked: (result.picked || []).map((p) => ({
          baleNo: p.bale_no,
          variety: p.variety,
          lot: p.lot,
          weight: p.weight,
          cleanWeight: p.clean_weight,
          cost: p.cost,
        })),
      },
    });
  } catch (err) {
    next(err);
  }
};
