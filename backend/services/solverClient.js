// HTTP client for the Python MILP service.
//
// The solver is a pure function over loopback with no auth, so this is a thin
// wrapper. Its real job is translating failures into something a user can act
// on: "the optimiser is not responding" beats a raw ECONNREFUSED, and an
// infeasible problem is a legitimate answer rather than an error.

const axios = require("axios");
const { AppError } = require("../utils/appError");
const { logger } = require("../utils/logger");

const BASE_URL = process.env.SOLVER_URL || "http://127.0.0.1:8000";
const TIMEOUT_MS = Number(process.env.SOLVER_TIMEOUT_MS) || 30000;

const client = axios.create({
  baseURL: BASE_URL,
  timeout: TIMEOUT_MS,
  headers: { "Content-Type": "application/json" },
});

/**
 * Solve one mixing problem.
 *
 * Returns the solver's response for every outcome it can express, including
 * `infeasible` — "these cottons cannot meet your targets" is an answer, and its
 * diagnostics are the most useful thing the service produces. Only transport
 * and programming failures throw.
 */
async function solve(request) {
  try {
    const { data } = await client.post("/solve", request);
    return data;
  } catch (err) {
    if (err.code === "ECONNREFUSED" || err.code === "ECONNRESET") {
      logger.error(`Solver unreachable at ${BASE_URL}: ${err.code}`);
      throw new AppError(503, "The optimiser is not responding. Please try again in a moment.");
    }
    if (err.code === "ECONNABORTED") {
      logger.error(`Solver timed out after ${TIMEOUT_MS}ms`);
      throw new AppError(
        504,
        "The optimiser took too long. Try fewer cottons or a wider weight tolerance."
      );
    }

    // 422 is FastAPI's schema rejection: our request was malformed, which is a
    // bug here rather than the user's fault. Surface the detail so it is
    // debuggable instead of hiding behind a generic message.
    if (err.response?.status === 422) {
      const detail = err.response.data?.detail;
      logger.error(`Solver rejected request: ${JSON.stringify(detail)}`);
      throw new AppError(400, "The mix could not be sent to the optimiser.", { detail });
    }
    if (err.response?.status === 413) {
      throw new AppError(400, "That is more cottons than the optimiser accepts in one mix.");
    }

    logger.error(`Solver error: ${err.message}`);
    throw new AppError(502, "The optimiser returned an unexpected error.");
  }
}

const BALE_TIMEOUT_MS = Number(process.env.BALE_SOLVER_TIMEOUT_MS) || 60000;

/**
 * Pick individual bales for one mixing (bale-wise test data).
 *
 * One binary per bale, so it can take seconds rather than milliseconds; it
 * gets its own timeout. The solver caps its own search below this.
 */
async function solveBales(request) {
  try {
    const { data } = await client.post("/solve_bales", request, { timeout: BALE_TIMEOUT_MS });
    return data;
  } catch (err) {
    if (err.code === "ECONNREFUSED" || err.code === "ECONNRESET") {
      logger.error(`Solver unreachable at ${BASE_URL}: ${err.code}`);
      throw new AppError(503, "The optimiser is not responding. Please try again in a moment.");
    }
    if (err.code === "ECONNABORTED") {
      logger.error(`Bale solver timed out after ${BALE_TIMEOUT_MS}ms`);
      throw new AppError(504, "The optimiser took too long. Try fewer bales or a wider weight tolerance.");
    }
    if (err.response?.status === 422) {
      const detail = err.response.data?.detail;
      logger.error(`Bale solver rejected request: ${JSON.stringify(detail)}`);
      const msg = Array.isArray(detail) && detail[0]?.msg ? String(detail[0].msg).replace(/^Value error, /, "") : null;
      throw new AppError(400, msg || "The bales could not be sent to the optimiser.", { detail });
    }
    if (err.response?.status === 413) {
      throw new AppError(400, err.response.data?.detail || "That is more bales than the optimiser accepts in one mix.");
    }
    logger.error(`Bale solver error: ${err.message}`);
    throw new AppError(502, "The optimiser returned an unexpected error.");
  }
}

/** Liveness probe, used by the health endpoint. */
async function health() {
  try {
    const { data } = await client.get("/health", { timeout: 3000 });
    return { reachable: true, ...data };
  } catch {
    return { reachable: false };
  }
}

module.exports = { solve, solveBales, health, BASE_URL };
