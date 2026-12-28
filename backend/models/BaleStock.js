// Bale stock from the mill's own database, and the laydowns taken from it.
//
// The mill's system sends its bales (with their test values) here; bale-wise
// mixing loads the available ones; when the mill confirms a laydown, the
// bales are marked issued and a numbered event says which bales to deduct.
// The mill's system collects the events (or receives them at its webhook).

const mongoose = require("mongoose");

/** The connection: the key the mill's system uses, and where to push deductions. */
const BaleLinkSchema = new mongoose.Schema(
  {
    mill: { type: mongoose.Schema.Types.ObjectId, ref: "Mill", required: true, unique: true },
    keyPrefix: { type: String, default: "" },
    keyHash: { type: String, default: null },
    keyCreatedAt: { type: Date, default: null },
    keyCreatedByName: { type: String, default: "" },
    lastUsedAt: { type: Date, default: null },
    lastStockAt: { type: Date, default: null },
    lastStockCount: { type: Number, default: 0 },
    // Optional push of each deduction to the mill's server, signed with this secret.
    webhookUrl: { type: String, default: "" },
    webhookSecret: { type: String, default: "" },
  },
  { timestamps: true }
);
BaleLinkSchema.index({ keyHash: 1 }, { unique: true, partialFilterExpression: { keyHash: { $type: "string" } } });

const BaleSchema = new mongoose.Schema(
  {
    mill: { type: mongoose.Schema.Types.ObjectId, ref: "Mill", required: true },
    baleNo: { type: String, required: true },
    variety: { type: String, default: "" },
    lot: { type: String, default: "" },
    weightKg: Number,
    candyRate: Number,
    costPerBale: Number,
    trashPct: Number,
    props: { type: mongoose.Schema.Types.Mixed, default: {} },
    // available: in stock; issued: in a confirmed laydown; removed: gone from the mill's stock
    status: { type: String, enum: ["available", "issued", "removed"], default: "available" },
    issueId: { type: mongoose.Schema.Types.ObjectId, default: null },
    // The stock sync this bale last came in, to find the bales a full sync no longer lists.
    lastSyncId: { type: String, default: "" },
  },
  { timestamps: true }
);
BaleSchema.index({ mill: 1, baleNo: 1 }, { unique: true });
BaleSchema.index({ mill: 1, status: 1 });

/** A confirmed laydown: the bales taken out of stock for one mixing. */
const BaleIssueSchema = new mongoose.Schema(
  {
    mill: { type: mongoose.Schema.Types.ObjectId, ref: "Mill", required: true, index: true },
    mixTitle: { type: String, default: "" },
    bales: [{ _id: false, baleNo: String, variety: String, lot: String, weightKg: Number }],
    totalKg: { type: Number, default: 0 },
    byName: { type: String, default: "" },
    status: { type: String, enum: ["issued", "cancelled"], default: "issued" },
    cancelledAt: { type: Date, default: null },
    // The message still owed to the mill for this laydown. Set in the same write
    // that starts the change and cleared once the message is recorded, so a
    // change cut off halfway (a crash, a restart) is found and finished.
    owes: { type: String, enum: ["issued", "cancelled", null], default: null },
  },
  { timestamps: true }
);
BaleIssueSchema.index({ updatedAt: 1 }, { partialFilterExpression: { owes: { $type: "string" } } });

/** A deduction message, numbered in order: what the mill's system collects or is sent. */
const BaleEventSchema = new mongoose.Schema(
  {
    mill: { type: mongoose.Schema.Types.ObjectId, ref: "Mill", required: true },
    seq: { type: Number, required: true },
    type: { type: String, enum: ["issued", "cancelled"], required: true },
    issueId: { type: mongoose.Schema.Types.ObjectId, required: true },
    payload: { type: mongoose.Schema.Types.Mixed, required: true },
    delivered: { type: Boolean, default: false },
    attempts: { type: Number, default: 0 },
    lastError: { type: String, default: "" },
    collectedAt: { type: Date, default: null },
    deliveredAt: { type: Date, default: null },
    // When to push it next; null when it is not to be pushed (no webhook,
    // already delivered, or given up).
    nextAttemptAt: { type: Date, default: null },
    // Since when it has been trying, which decides when to give up.
    queuedAt: { type: Date, default: null },
    gaveUpAt: { type: Date, default: null },
    // Held by whoever is sending it, so that two servers do not both send it.
    lockedUntil: { type: Date, default: null },
  },
  { timestamps: true }
);
BaleEventSchema.index({ mill: 1, seq: 1 }, { unique: true });
// One message for each change, however many times recording it is tried.
BaleEventSchema.index({ issueId: 1, type: 1 }, { unique: true });
BaleEventSchema.index({ nextAttemptAt: 1 }, { partialFilterExpression: { nextAttemptAt: { $type: "date" } } });

module.exports = {
  BaleLink: mongoose.model("BaleLink", BaleLinkSchema),
  Bale: mongoose.model("Bale", BaleSchema),
  BaleIssue: mongoose.model("BaleIssue", BaleIssueSchema),
  BaleEvent: mongoose.model("BaleEvent", BaleEventSchema),
};
