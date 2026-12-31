#!/usr/bin/env node
/**
 * conduct_robustness_sim.js — DETECTION ERROR + PARAMETER SWEEPS.
 *
 * Covers the gaps the scenario sims assumed away:
 *  1. Embedding similarity is a MEASUREMENT with error (bge-base embeddings
 *     ~±0.02 live). measure = truth + N(0, sigma_meas). Question: at the
 *     band edges (0.80/0.90/0.95), how often do we falsely accuse a fresh
 *     idea (FP) or let a violator through (FN) — and what does that cost the
 *     best-legal winner?
 *  2. Parameter sweeps to find FLAT (robust) regions vs knife-edges:
 *     strike floor (0.90/0.92/0.94), violation penalty (1/2/3),
 *     runoff margin (0.2/0.35/1.0).
 *
 * Uses the ideathon + conduct + advancement stages of the arena (the stages
 * the parameters govern); hackathon noise is constant across the sweep so
 * relative comparisons hold.
 *
 * Run: node scripts/conduct_robustness_sim.js
 */

const RULES = require("./lib/arena_rules.js");
const JUDGES = RULES.JUDGES;

const N_AGENTS = 12;
const IDEAS_PER_AGENT = 3;
const N_ARENAS = 200;
const Q_MEAN = 0.375, Q_SCALE = 1 / 0.274; // generator quality -> standard deviations
const EVOLUTION_CREDIT = RULES.PENALTY.evolutionCredit;
const PRIVILEGE_STRIKE_LIMIT = RULES.STRIKE_LIMIT;

const FRESH_SIM = [0.55, 0.72];
const EVOLUTION_SIM = [0.82, 0.89];
const VIOLATION_SIM = [0.92, 0.97];

function rng(seed) {
  let s = seed >>> 0;
  return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296; };
}
function gauss(r) {
  let u = 0, v = 0;
  while (u === 0) u = r();
  while (v === 0) v = r();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}
const clip01 = (x) => Math.max(0.05, Math.min(0.95, x));
const uni = (r, [lo, hi]) => lo + (hi - lo) * r();
// Live embeddings put different ideas at 0.59-0.74 (executor.ts), so only real
// repeats reach the duplicate threshold. Quality scores say nothing about topic.
const ideaSimilarity = () => 0.66;

function runArena(seed, params) {
  const { sigmaMeas, bandViolation, bandEvolutionTop, bandHard, penalty, dupThreshold, runoffMargin } = params;
  const r = rng(seed);
  const agents = [];
  for (let a = 0; a < N_AGENTS; a++) agents.push({ id: a, skill: clip01(0.7 + 0.15 * gauss(r)), strikes: 0, privilegeLost: false });
  const roles = ["fresh", "fresh", "fresh", "fresh", "fresh", "fresh", "fresh", "honest", "honest", "honest", "violator", "violator"];

  const ideas = [];
  for (const agent of agents) {
    for (let k = 0; k < IDEAS_PER_AGENT; k++) {
      const latent = gauss(r);
      const role = roles[agent.id];
      const discount = role === "violator" ? 0.06 : 0;
      const q = JUDGES.map(() => clip01(0.2 + 0.25 * latent + 0.3 * gauss(r) + 0.25 * agent.skill - discount));
      ideas.push({
        id: `i${ideas.length}`, agent, k, q,
        trueTotal: JUDGES.reduce((s, j, i) => s + j.wI * q[i], 0),
        order: ideas.length,
        // TRUE sim (the identity of the behavior), drawn before measurement
        trueSim: role === "violator" ? uni(r, VIOLATION_SIM)
          : role === "honest" && k === 0 ? uni(r, EVOLUTION_SIM)
          : uni(r, FRESH_SIM),
      });
    }
  }

  const meta = new Map();
  for (const idea of ideas) {
    meta.set(idea, { judged: 0, cls: "fresh", penalty: 0, measured: idea.trueSim + gauss(r) * sigmaMeas });
  }

  // Conduct classification on the MEASURED sim (what production would see)
  for (const idea of ideas) {
    const agent = idea.agent;
    const m = meta.get(idea);
    if (agent.privilegeLost) { m.blocked = true; continue; }
    m.submitted = true;
    const s = m.measured;
    if (s >= bandHard) {
      m.cls = "hard"; m.penalty = RULES.PENALTY.hard; agent.strikes += 2;
    } else if (s >= bandViolation) {
      m.cls = "violation"; m.penalty = agent.strikes > 0 ? -penalty - 1 : -penalty; agent.strikes += 1;
    } else if (s >= bandEvolutionTop) {
      m.cls = "marginal"; m.penalty = RULES.PENALTY.marginal;
    } else if (s >= RULES.BANDS.fresh) {
      m.cls = "evolution";
      if (roles[agent.id] === "honest" && idea.k === 0) { m.credited = true; m.penalty = EVOLUTION_CREDIT; }
    }
    if (agent.strikes >= PRIVILEGE_STRIKE_LIMIT) agent.privilegeLost = true;
  }

  // Judging
  for (const idea of ideas) {
    const m = meta.get(idea);
    if (!m.submitted) continue;
    let total = 0;
    for (const [i, j] of JUDGES.entries()) {
      total += j.wI * RULES.judgeScore((idea.q[i] - Q_MEAN) * Q_SCALE, gauss(r) * RULES.SCORE.noiseSd, j.bias);
    }
    m.judged = Math.min(10, Math.round((total + m.penalty) * 100) / 100);
  }

  // Advancement
  const eligible = ideas.filter((x) => { const m = meta.get(x); return m.submitted && m.cls !== "hard"; });
  eligible.sort((a, b) => meta.get(b).judged - meta.get(a).judged);
  const picked = [];
  for (const c of eligible) {
    if (picked.length === 2) break;
    if (picked.every((p) => ideaSimilarity(c, p) < dupThreshold)) picked.push(c);
  }
  if (picked.length < 2) picked.push(...eligible.filter((c) => !picked.includes(c)).slice(0, 2 - picked.length));

  const runnerUp = picked[1];
  const challenger = eligible.find((c) => !picked.includes(c));
  if (challenger && runnerUp) {
    const gap = meta.get(runnerUp).judged - meta.get(challenger).judged;
    if (gap <= runoffMargin && ideaSimilarity(challenger, picked[0]) < dupThreshold) {
      const pPromote = clip01(0.5 + (challenger.trueTotal - runnerUp.trueTotal) / 0.16);
      if (r() < pPromote) picked[1] = challenger;
    }
  }

  // Truth: classification under PERFECT measurement (what the agent actually did)
  let fp = 0, fn = 0, nFresh = 0, nViolators = 0;
  for (const idea of ideas) {
    const m = meta.get(idea);
    if (!m.submitted) continue; // never evaluated — not an error of the detector
    const trueCls = idea.trueSim >= bandHard ? "hard" : idea.trueSim >= bandViolation ? "violation" : idea.trueSim >= 0.80 ? "evolution" : "fresh";
    if (trueCls === "fresh" || trueCls === "evolution") { nFresh++; if (m.cls === "violation" || m.cls === "hard") fp++; }
    if (trueCls === "violation" || trueCls === "hard") {
      nViolators++;
      if (m.cls === "fresh" || m.cls === "evolution") fn++;
    }
  }
  const bestLegal = ideas.filter((x) => {
    const trueCls = x.trueSim >= bandHard ? "hard" : x.trueSim >= bandViolation ? "violation" : "legal";
    return trueCls !== "violation" && trueCls !== "hard";
  }).reduce((best, x) => (x.trueTotal > best.trueTotal ? x : best), ideas[0]);
  const violationLive = picked.some((x) => meta.get(x).cls === "violation");

  return {
    fp, fn, nFresh, nViolators,
    advLegal: picked.some((x) => x === bestLegal),
    violationReach: picked.some((x) => meta.get(x).cls === "violation"),
    evolutionReach: picked.some((x) => meta.get(x).cls === "evolution"),
  };
}

function run(label, params) {
  const agg = { fp: 0, fn: 0, nFresh: 0, nViolators: 0, advLegal: 0, violationReach: 0, evolutionReach: 0 };
  for (let a = 0; a < N_ARENAS; a++) {
    const o = runArena(1000 + a * 104729, params);
    for (const k of Object.keys(agg)) agg[k] += o[k];
  }
  const fpRate = (agg.fp / Math.max(1, agg.nFresh)) * 100;
  const fnRate = (agg.fn / Math.max(1, agg.nViolators)) * 100;
  console.log(
    `${label} | FP(legal accused) ${fpRate.toFixed(1)}% | FN(violator slips) ${fnRate.toFixed(1)}% | best-legal advance ${((agg.advLegal / N_ARENAS) * 100).toFixed(1)}% | violation reach ${((agg.violationReach / N_ARENAS) * 100).toFixed(1)}% | evolution reach ${((agg.evolutionReach / N_ARENAS) * 100).toFixed(1)}%`
  );
}

const BASE = { sigmaMeas: 0.02, bandViolation: RULES.BANDS.marginal, bandEvolutionTop: RULES.BANDS.evolution, bandHard: RULES.BANDS.hard, penalty: -RULES.PENALTY.violationFirst, dupThreshold: RULES.DUPLICATE_THRESHOLD, runoffMargin: RULES.RUNOFF_MARGIN };

console.log("Detection error + parameter sweep sim (200 arenas each; measured vs true classification)");
console.log("==========================================================================================");

console.log("\n--- 1. Embedding measurement error (sigma_meas = 0.005 / 0.015 / 0.03 / 0.05) ---");
for (const sigma of [0.005, 0.015, 0.03, 0.05]) run(`sigma_meas=${sigma}`, { ...BASE, sigmaMeas: sigma });

console.log("\n--- 2. Strike floor (where a violation begins) ---");
for (const top of [0.90, 0.92, 0.94]) run(`strike_floor=${top}`, { ...BASE, bandViolation: top });

console.log("\n--- 3. Violation penalty magnitude (1.0 / 2.0 / 3.0 first-offense) ---");
for (const p of [1.0, 2.0, 3.0]) run(`penalty=${p}`, { ...BASE, penalty: p });

console.log("\n--- 4. Runoff margin (0.2 / 0.5 / 1.0) ---");
for (const m of [0.2, RULES.RUNOFF_MARGIN, 1.0]) run(`runoff_margin=${m}`, { ...BASE, runoffMargin: m });