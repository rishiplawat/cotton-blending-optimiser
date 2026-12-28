// The part of the mixing API that is not in the public version. Where it is
// used, and what surrounds it, is the real code.

const { AppError } = require("./utils/appError");

/**
 * The fibre a yarn needs: limits for length, strength, micronaire and the rest,
 * from its count, its quality level and how it is spun.
 *
 * @returns {{ targets: object, standard: object }}
 */
function standardTargets(_body) {
  throw new AppError(501, "The standard fibre limits are not included in the public version. Give your own limits instead.");
}

module.exports = { standardTargets };
