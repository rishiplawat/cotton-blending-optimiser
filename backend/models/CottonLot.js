// A cotton lot in a mill's inventory: what it costs, what it weighs, and how it
// tested. This is the mill's living reference data — prices change weekly, and
// a lot gets edited as new test results come in.
//
// Deliberately NOT the record a mix relies on. A MixJob copies these values in
// full at solve time, because a historical result must keep showing the prices
// it was actually computed from. Editing a lot here must never silently rewrite
// what last month's mix appears to have cost.

const mongoose = require("mongoose");

const FibrePropertiesSchema = new mongoose.Schema(
  {
    // ICC length measures (mm)
    twoPointFivePercSpanLength: { type: Number, min: 0, max: 100, default: null },
    fiftyPercSpanLength: { type: Number, min: 0, max: 100, default: null },
    // HVI length measures (mm)
    upperHalfMeanLength: { type: Number, min: 0, max: 100, default: null },
    meanLength: { type: Number, min: 0, max: 100, default: null },
    // Shared
    micronaire: { type: Number, min: 0, max: 15, default: null },
    strength: { type: Number, min: 0, max: 100, default: null }, // g/tex
    reflectance: { type: Number, min: 0, max: 100, default: null }, // Rd
    maturityPerc: { type: Number, min: 0, max: 100, default: null },
    shortFibrePerc: { type: Number, min: 0, max: 100, default: null },
  },
  { _id: false }
);

const CottonLotSchema = new mongoose.Schema(
  {
    mill: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Mill",
      required: true,
      index: true,
    },

    name: { type: String, required: true, trim: true, maxlength: 128 },
    // Free text: station, broker, lot number — whatever the mill uses to find it.
    reference: { type: String, trim: true, default: "" },

    // Cotton is quoted per candy (355.62 kg) by traders and per bale by some
    // ginners, so either may be the figure the mill actually holds. Both are
    // stored and kept consistent; `costBasis` records which one was typed, so
    // the entered number can be shown back exactly rather than round-tripped
    // through a conversion.
    costBasis: { type: String, enum: ["candy", "bale"], default: "candy" },
    costPerCandy: { type: Number, min: 0, default: null },
    // What the optimiser uses, because bales are what it counts. Derived from
    // the candy rate and this lot's own bale weight when that is the basis.
    costPerBale: { type: Number, required: true, min: 0 },
    weightPerBale: { type: Number, required: true, min: 0.1 },

    trashPerc: { type: Number, min: 0, max: 100, default: 0 },
    // Blow-room lint loss. Usually a mill-wide figure, but held per lot so a
    // known-difficult cotton can carry its own.
    lintLossPerc: { type: Number, min: 0, max: 100, default: 0 },
    // Comber noil, for combed counts. Zero for carded.
    comberNoilPerc: { type: Number, min: 0, max: 100, default: 0 },
    // What it is: cotton, or spinning waste bought or recycled for open-end mixings.
    kind: { type: String, enum: ["cotton", "comber-noil", "flat-strip", "other-waste"], default: "cotton" },

    // Availability, in bales. null max means "as much as we can get".
    availableBales: { type: Number, min: 0, default: null },

    properties: { type: FibrePropertiesSchema, default: () => ({}) },

    // Retired lots stay in the collection: a mix that used one must still be
    // able to name it. Filtered out of the picker rather than deleted.
    isActive: { type: Boolean, default: true, index: true },

    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
    updatedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
  },
  { timestamps: true }
);

// Names must be unique per mill, so a mix referring to "Shankar-6" is
// unambiguous. Two mills may of course both have one.
/**
 * Keep the two cost figures agreeing with each other.
 *
 * In the model rather than the controller because the conversion depends on
 * `weightPerBale`, and a bale weight corrected later must drag the derived
 * cost with it. A lot edited by a script that skipped the controller would
 * otherwise keep a candy rate that no longer matches its bale cost, and
 * nothing downstream would notice.
 */
CottonLotSchema.pre("validate", function () {
  const { candyRateToBaleCost, baleCostToCandyRate } = require("../data/cottonUnits");

  if (this.costBasis === "bale") {
    if (this.costPerBale > 0 && this.weightPerBale > 0) {
      this.costPerCandy = baleCostToCandyRate(this.costPerBale, this.weightPerBale);
    }
    return;
  }

  if (this.costPerCandy > 0 && this.weightPerBale > 0) {
    this.costPerBale = candyRateToBaleCost(this.costPerCandy, this.weightPerBale);
  } else if (this.costPerBale > 0 && this.weightPerBale > 0) {
    // Basis says candy but only a bale cost is present — a lot saved before
    // candy rates existed. Back-fill rather than fail validation.
    this.costPerCandy = baleCostToCandyRate(this.costPerBale, this.weightPerBale);
  }
});

CottonLotSchema.index({ mill: 1, name: 1 }, { unique: true });
CottonLotSchema.index({ mill: 1, isActive: 1, name: 1 });

/** Fraction of bale weight lost to trash, lint loss and comber noil. */
CottonLotSchema.methods.wasteFactor = function () {
  return (
    ((this.trashPerc || 0) + (this.lintLossPerc || 0) + (this.comberNoilPerc || 0)) / 100
  );
};

/**
 * Shape the solver expects. Property keys are converted to the solver's
 * snake_case here, in one place, so the conversion cannot drift.
 */
CottonLotSchema.methods.toSolverInput = function ({ minBales = 0, maxBales = null } = {}) {
  const p = this.properties || {};
  return {
    name: this.name,
    cost_per_bale: this.costPerBale,
    weight_per_bale: this.weightPerBale,
    trash_perc: this.trashPerc || 0,
    lint_loss_perc: this.lintLossPerc || 0,
    comber_noil_perc: this.comberNoilPerc || 0,
    waste: Boolean(this.kind && this.kind !== "cotton"),
    min_bales: minBales,
    max_bales: maxBales,
    properties: {
      two_point_five_perc_span_length: p.twoPointFivePercSpanLength ?? null,
      fifty_perc_span_length: p.fiftyPercSpanLength ?? null,
      upper_half_mean_length: p.upperHalfMeanLength ?? null,
      mean_length: p.meanLength ?? null,
      micronaire: p.micronaire ?? null,
      strength: p.strength ?? null,
      reflectance: p.reflectance ?? null,
      maturity_perc: p.maturityPerc ?? null,
      short_fibre_perc: p.shortFibrePerc ?? null,
    },
  };
};

module.exports = mongoose.model("CottonLot", CottonLotSchema);
module.exports.FibrePropertiesSchema = FibrePropertiesSchema;
