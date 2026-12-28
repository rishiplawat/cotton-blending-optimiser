const winston = require("winston");

const isProd = process.env.NODE_ENV === "production";

const base = winston.createLogger({
  level: isProd ? "info" : "debug",
  format: winston.format.combine(
    winston.format.timestamp({ format: "YYYY-MM-DD HH:mm:ss" }),
    winston.format.errors({ stack: true }),
    isProd
      ? winston.format.json()
      : winston.format.printf(({ level, message, timestamp }) => `${timestamp} ${level}: ${message}`)
  ),
  transports: [new winston.transports.Console()],
});

const logger = {
  info: (msg) => base.info(msg),
  warn: (msg) => base.warn(msg),
  error: (msg) => base.error(msg),
  debug: (msg) => base.debug(msg),
};

module.exports = { logger };
