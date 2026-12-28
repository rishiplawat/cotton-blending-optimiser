const express = require("express");
const ctrl = require("../controllers/cottonController");
const { requireAuth } = require("../middleware/auth");
const { requireMill } = require("../middleware/mill");

const router = express.Router();
router.use(requireAuth);
// Everything below is scoped to one mill. A superadmin has none, and the
// controllers below all read req.mill without checking — this answers with
// an explanation instead of a 500 the browser silently retries.
router.use(requireMill);

router.get("/", ctrl.list);
router.post("/", ctrl.create);
router.patch("/:id", ctrl.update);

// Retire and restore rather than delete: a lot named by a past mix must stay
// resolvable, and mix history is append-only. There is no DELETE route.
router.post("/:id/retire", ctrl.setActive(false));
router.post("/:id/restore", ctrl.setActive(true));

module.exports = router;
