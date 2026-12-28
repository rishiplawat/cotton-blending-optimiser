const { AppError } = require("../utils/appError");
const { logger } = require("../utils/logger");

/** 404 for anything that reached the end of the router stack. */
function notFoundHandler(req, res) {
  res.status(404).json({ status: "fail", message: `No route for ${req.method} ${req.originalUrl}` });
}

/**
 * Terminal error handler.
 *
 * Anticipated failures (AppError) return their own message. Anything else is a
 * bug, so it is logged in full server-side and answered with a generic message
 * — stack traces and driver errors must never reach a client.
 */
// eslint-disable-next-line no-unused-vars
function errorHandler(err, req, res, _next) {
  // A request body express.json() could not read is the caller's mistake, not
  // ours: answer 400 (or 413 for one too large), never the generic 500.
  if (err?.type === "entity.parse.failed" || (err instanceof SyntaxError && err?.status === 400 && "body" in err)) {
    return res.status(400).json({ status: "fail", message: "The request body is not valid JSON." });
  }
  if (err?.type === "entity.too.large") {
    return res.status(413).json({ status: "fail", message: "That request is too large." });
  }
  if (err?.expose && Number.isInteger(err?.status) && err.status >= 400 && err.status < 500 && !(err instanceof AppError)) {
    return res.status(err.status).json({ status: "fail", message: "The request could not be read." });
  }

  // Mongo duplicate key — almost always a re-used email.
  if (err?.code === 11000) {
    const field = Object.keys(err.keyPattern || {})[0] || "value";
    return res.status(409).json({ status: "fail", message: `That ${field} is already in use.` });
  }

  if (err?.name === "ValidationError") {
    const details = Object.values(err.errors || {}).map((e) => e.message);
    return res
      .status(400)
      .json({ status: "fail", message: details[0] || "Invalid input.", details });
  }

  // A malformed ObjectId in a path parameter.
  if (err?.name === "CastError") {
    return res.status(400).json({ status: "fail", message: "Malformed identifier." });
  }

  if (err instanceof AppError || err?.isOperational) {
    return res.status(err.statusCode || 400).json({
      status: err.status || "fail",
      message: err.message,
      ...(err.details ? { details: err.details } : {}),
    });
  }

  logger.error(`Unhandled ${req.method} ${req.originalUrl}: ${err?.stack || err}`);
  res.status(500).json({ status: "error", message: "Something went wrong on our side." });
}

module.exports = { notFoundHandler, errorHandler };
