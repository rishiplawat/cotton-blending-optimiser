const express = require("express");
const rateLimit = require("express-rate-limit");
const ctrl = require("../controllers/baleStockController");
const { requireSaving } = require("../controllers/processController");
const { requireAuth } = require("../middleware/auth");
const { requireMill } = require("../middleware/mill");
const { keyFromHeaders, hashKey } = require("../services/apiKeys");

// Bale stock connection (Bale-wise mixing).
const router = express.Router();

// Called by the mill's own system with its bale key, not by a person.
const isTest = process.env.NODE_ENV === "test";
const limiter = isTest
  ? (req, res, next) => next()
  : rateLimit({
      windowMs: 60 * 1000,
      max: 60,
      standardHeaders: true,
      legacyHeaders: false,
      keyGenerator: (req) => {
        const k = keyFromHeaders(req.headers, "bk");
        return k ? `b:${hashKey(k)}` : `ip:${req.ip}`;
      },
      validate: { keyGeneratorIpFallback: false },
      message: { status: "fail", message: "More than 60 requests a minute. Send the stock in one request, and collect the messages once a minute." },
    });
router.post("/stock", limiter, ctrl.baleKeyAuth, ctrl.putStock);
router.get("/events", limiter, ctrl.baleKeyAuth, ctrl.listEvents);

// The web app.
router.use(requireAuth, requireMill);
router.get("/status", ctrl.status);
router.get("/available", ctrl.getStock);
router.post("/key", requireSaving, ctrl.createKey);
router.delete("/key", requireSaving, ctrl.deleteKey);
router.put("/webhook", requireSaving, ctrl.putWebhook);
router.post("/issue", requireSaving, ctrl.issue);
router.post("/issues/:id/cancel", requireSaving, ctrl.cancelIssue);
router.post("/events/:seq/resend", requireSaving, ctrl.resend);

module.exports = router;
