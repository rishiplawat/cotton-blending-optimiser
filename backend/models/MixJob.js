// A saved mix: what was asked for, what the solver returned, and who ran it.
//
// TWO RULES THIS MODEL EXISTS TO ENFORCE
//
// 1. APPEND-ONLY. There is no delete route anywhere in the API, and none should
//    be added. A mill's record of what it blended and at what price is the
//    reason the product exists, and a single mistaken click should not be able
//    to destroy it. A superseded mix is marked, never removed.
//
// 2. SELF-CONTAINED SNAPSHOT. Every cotton's price and fibre properties are
//    copied in full at solve time rather than referenced. Cotton prices move
//    weekly; if this held only a CottonLot id, re-opening a mix from March
//    would silently re-price it at today's rates and quietly misrepresent what
//    the mill actually paid. The lot id is kept alongside the copy for
//    traceability, but nothing reads through it to display a historical result.

const mongoose = require("mongoose");

/** Frozen copy of one cotton as it stood when the mix was solved. */
const MixCottonSchema = new mongoose.Schema(
  {
    // Traceability only. Never dereferenced to render this record.
    lot: { type: mongoose.Schema.Types.ObjectId, ref: "CottonLot", default: null },

    name: { type: String, required: true },
    // Both, so a saved mix records the figure the mill was actually quoted
    // and not only the converted one.
    costBasis: { type: String, enum: ["candy", "bale"], default: "candy" },
    costPerCandy: { type: Number, default: null },
    costPerBale: { type: Number, required: true },
    weightPerBale: { type: Number, required: true },
    trashPerc: { type: Number, default: 0 },
    lintLossPerc: { type: Number, default: 0 },
    comberNoilPerc: { type: Number, default: 0 },
    // Spinning waste (comber noil, flat strips) used in an open-end mixing.
    waste: { type: Boolean, default: false },
    minBales: { type: Number, default: 0 },
    maxBales: { type: Number, default: null },

    properties: {
      twoPointFivePercSpanLength: Number,
      fiftyPercSpanLength: Number,
      upperHalfMeanLength: Number,
      meanLength: Number,
      micronaire: Number,
      strength: Number,
      reflectance: Number,
      maturityPerc: Number,
      shortFibrePerc: Number,
    },

    // ── Result for this cotton ───────────────────────────────────────
    bales: { type: Number, default: 0 },
    weight: { type: Number, default: 0 },
    cleanWeight: { type: Number, default: 0 },
    cost: { type: Number, default: 0 },
    sharePerc: { type: Number, default: 0 },
  },
  { _id: false }
);

/** A min/max band on one blended property. Either bound may be absent. */
const TargetSchema = new mongoose.Schema(
  { min: { type: Number, default: null }, max: { type: Number, default: null } },
  { _id: false }
);

const MixJobSchema = new mongoose.Schema(
  {
    mill: { type: mongoose.Schema.Types.ObjectId, ref: "Mill", required: true, index: true },

    // Who ran it. Written server-side from the authenticated session, never
    // from the request body — the whole point is that it cannot be forged.
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    // Denormalised so history still names the author after a user is removed.
    createdByName: { type: String, default: "" },

    // Mill's own label, e.g. "40s combed - Feb laydown".
    title: { type: String, trim: true, default: "" },
    notes: { type: String, trim: true, default: "" },

    // ── Inputs ───────────────────────────────────────────────────────
    testMode: { type: String, enum: ["ICC", "HVI"], required: true },
    spunCount: { type: Number, default: null },
    usterLevel: { type: Number, enum: [5, 25, 50, 75, 95], default: null },
    // Ring or open-end (rotor) yarn; open-end may carry spinning waste up to maxWastePerc.
    spinningSystem: { type: String, enum: ["ring", "oe"], default: "ring" },
    maxWastePerc: { type: Number, default: null },
    // Whether targets came from the standard table or the user typed them.
    targetSource: { type: String, enum: ["system", "user"], default: "user" },

    targetWeight: { type: Number, required: true },
    weightBasis: { type: String, enum: ["clean", "gross"], default: "clean" },
    weightTolerancePerc: { type: Number, default: 2 },

    targets: {
      twoPointFivePercSpanLength: { type: TargetSchema, default: () => ({}) },
      fiftyPercSpanLength: { type: TargetSchema, default: () => ({}) },
      upperHalfMeanLength: { type: TargetSchema, default: () => ({}) },
      meanLength: { type: TargetSchema, default: () => ({}) },
      micronaire: { type: TargetSchema, default: () => ({}) },
      strength: { type: TargetSchema, default: () => ({}) },
      reflectance: { type: TargetSchema, default: () => ({}) },
      maturityPerc: { type: TargetSchema, default: () => ({}) },
      shortFibrePerc: { type: TargetSchema, default: () => ({}) },
    },

    cottons: { type: [MixCottonSchema], default: [] },

    // ── Result ───────────────────────────────────────────────────────
    status: {
      type: String,
      enum: ["optimal", "infeasible", "unbounded", "error"],
      required: true,
    },
    message: { type: String, default: "" },

    totalBales: { type: Number, default: 0 },
    totalWeight: { type: Number, default: 0 },
    totalCleanWeight: { type: Number, default: 0 },
    totalCost: { type: Number, default: 0 },
    costPerUnitWeight: { type: Number, default: null },
    costPerUnitCleanWeight: { type: Number, default: null },
    wastagePerc: { type: Number, default: null },

    achieved: { type: mongoose.Schema.Types.Mixed, default: {} },
    ignoredProperties: { type: [String], default: [] },
    sci: { type: Number, default: null },
    diagnostics: { type: [mongoose.Schema.Types.Mixed], default: [] },
    solveSeconds: { type: Number, default: null },

    // ── Supersession, in place of deletion ───────────────────────────
    // A mix that was re-run or abandoned is marked, so history stays honest
    // about what was actually tried without anything being erased.
    supersededBy: { type: mongoose.Schema.Types.ObjectId, ref: "MixJob", default: null },
    supersededAt: { type: Date, default: null },
    supersededReason: { type: String, default: "" },
  },
  { timestamps: true }
);

MixJobSchema.index({ mill: 1, createdAt: -1 });
MixJobSchema.index({ mill: 1, status: 1, createdAt: -1 });

/**
 * Refuse deletion at the model layer, not merely by omitting a route.
 *
 * The API has no delete endpoint, but a future handler, script or admin tool
 * could reach for one of these. Throwing here means the append-only guarantee
 * survives a careless caller rather than depending on nobody writing one.
 */
function refuseDelete() {
  throw new Error(
    "Mix history is append-only and cannot be deleted. Mark the mix superseded instead."
  );
}
MixJobSchema.pre("deleteOne", { document: true, query: false }, refuseDelete);
MixJobSchema.pre("deleteOne", { document: false, query: true }, refuseDelete);
MixJobSchema.pre("deleteMany", refuseDelete);
MixJobSchema.pre("findOneAndDelete", refuseDelete);

/** Compact shape for the history list — omits the full input snapshot. */
MixJobSchema.methods.toSummary = function () {
  return {
    id: this._id,
    title: this.title || null,
    status: this.status,
    testMode: this.testMode,
    spunCount: this.spunCount,
    targetWeight: this.targetWeight,
    weightBasis: this.weightBasis,
    totalBales: this.totalBales,
    totalCost: this.totalCost,
    costPerUnitCleanWeight: this.costPerUnitCleanWeight,
    sci: this.sci,
    cottonNames: this.cottons.filter((c) => c.bales > 0).map((c) => c.name),
    createdBy: this.createdByName,
    createdAt: this.createdAt,
    superseded: Boolean(this.supersededBy || this.supersededAt),
  };
};

module.exports = mongoose.model("MixJob", MixJobSchema);
