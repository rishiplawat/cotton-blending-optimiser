const express = require("express");
const ctrl = require("../controllers/mixController");
const { requireAuth } = require("../middleware/auth");
const { requireMill } = require("../middleware/mill");
const { requireModule } = require("../middleware/module");
const { enforceCottonLimit, enforceVarietyLimit } = require("../middleware/subscription");

const router = express.Router();
router.use(requireAuth);
// Everything below is scoped to one mill. A superadmin has none, and the
// controllers below all read req.mill without checking — this answers with
// an explanation instead of a 500 the browser silently retries.
router.use(requireMill);

// Standard targets for a count — read-only lookup, so the wizard can show what
// the system would ask for before anything is run.
router.get("/standard-targets", ctrl.standardTargets);

// Compute only: nothing is saved, so this needs no subscription.
router.post("/solve", enforceCottonLimit, ctrl.solve);

// Bale-wise mixing, for mills that test every bale: the answer is which bales
// to pick. Compute only, like /solve.
router.post("/bales/solve", enforceVarietyLimit, ctrl.solveBales);

// Record a result. Re-solves server-side rather than trusting a posted result.
router.post("/", requireModule("mixing"), enforceCottonLimit, ctrl.save);

// Not gated: the controller answers a lapsed account with locked: true and
// an explanation that nothing was deleted, which a bare 402 would replace
// with an error and lose.
router.get("/", ctrl.list);
router.get("/:id", ctrl.get);

// Supersede, never delete. MixJob also refuses deletion at the model layer, so
// the guarantee does not rest on this file alone.
router.post("/:id/supersede", requireModule("mixing"), ctrl.supersede);

module.exports = router;
