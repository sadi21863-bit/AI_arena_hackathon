/**
 * Single source of constants for the scripts/*_sim.js files.
 *
 * Rules and weights are READ FROM src/ on every run, so a sim cannot quietly
 * drift from production; a renamed or moved constant makes the sim throw.
 *
 * The score model is fitted to the live judge_scores table (2026-12-31,
 * 1,675 ideathon scores, 238 fully judged ideas): integers only, never above
 * 9, mean 6.0, spread between judges on one idea sd 1.40, implied spread of
 * true idea quality sd 1.68. The 1.40 includes real differences between
 * criteria, so treat it as an upper bound on judge noise.
 */
const fs = require("fs");
const path = require("path");

const read = (p) => fs.readFileSync(path.join(__dirname, "..", "..", "src", p), "utf8");
const num = (file, pattern) => {
  const m = read(file).match(pattern);
  if (!m) throw new Error(`arena_rules: ${pattern} not found in src/${file}`);
  return Number(m[1]);
};

const classify = "conduct/classify.ts";
const BANDS = {};
for (const k of ["fresh", "evolution", "marginal", "hard"]) {
  BANDS[k] = num(classify, new RegExp(`CONDUCT_BANDS = \\{[\\s\\S]*?\\b${k}: ([\\d.]+)`));
}
const PENALTY = {};
for (const k of ["evolutionCredit", "marginal", "violationFirst", "violationRepeat", "hard", "dup"]) {
  PENALTY[k] = num(classify, new RegExp(`CONDUCT_PENALTIES = \\{[\\s\\S]*?\\b${k}: (-?[\\d.]+)`));
}
PENALTY.quota = num("conduct/quota.ts", /QUOTA_PENALTY = (-?[\d.]+)/);

// Measured mean offset of each live judge from the panel mean.
const BIAS = { Mason: 0, Nora: 0, Owen: -0.11, Piper: 0.12, Quinn: 0.24, Reed: -0.07, Sage: -0.28 };
const JUDGES = [...read("judges/personas.ts").matchAll(
  /name: "(\w+)", criterion: "([^"]+)", ideathonWeight: ([\d.]+), hackathonWeight: ([\d.]+)/g
)].map((m) => ({ name: m[1], criterion: m[2], wI: Number(m[3]), wH: Number(m[4]), bias: BIAS[m[1]] ?? 0 }));
if (JUDGES.length !== 7) throw new Error(`arena_rules: expected 7 judges, found ${JUDGES.length}`);

const SCORE = { mean: 6.0, qualitySd: 1.68, noiseSd: 1.40, min: 0, max: 9 };

/**
 * One judge score. z is true quality in standard deviations from average;
 * noise is this call's error in points (already scaled).
 */
const judgeScore = (z, noise, bias = 0) =>
  Math.max(SCORE.min, Math.min(SCORE.max, Math.round(SCORE.mean + SCORE.qualitySd * z + bias + noise)));

module.exports = {
  BANDS,
  PENALTY,
  JUDGES,
  SCORE,
  judgeScore,
  STRIKE_LIMIT: num("conduct/limits.ts", /PRIVILEGE_LIMIT = (\d+)/),
  DUPLICATE_THRESHOLD: num("events/executor.ts", /DUPLICATE_SIMILARITY_THRESHOLD = ([\d.]+)/),
  RUNOFF_MARGIN: num("judges/runoff.ts", /RUNOFF_MARGIN = ([\d.]+)/),
  W_IDEATHON: num("events/executor.ts", /finalScore = ideathonScore \* ([\d.]+)/),
  W_HACKATHON: num("events/executor.ts", /hackathonTotal \* ([\d.]+)/),
};
