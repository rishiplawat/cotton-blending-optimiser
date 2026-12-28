/**
 * Operational error — one we anticipated and whose message is safe to show a
 * user. The global error handler distinguishes these from unexpected crashes,
 * which get a generic message so internals never leak to the client.
 */
class AppError extends Error {
  constructor(statusCode, message, details = null) {
    super(message);
    this.statusCode = statusCode;
    this.status = statusCode >= 500 ? "error" : "fail";
    this.isOperational = true;
    this.details = details;
    Error.captureStackTrace(this, this.constructor);
  }
}

const badRequest = (msg, details) => new AppError(400, msg, details);
const unauthorized = (msg = "Not authenticated") => new AppError(401, msg);
const forbidden = (msg = "Not permitted") => new AppError(403, msg);
const notFound = (msg = "Not found") => new AppError(404, msg);
const conflict = (msg) => new AppError(409, msg);

module.exports = { AppError, badRequest, unauthorized, forbidden, notFound, conflict };
