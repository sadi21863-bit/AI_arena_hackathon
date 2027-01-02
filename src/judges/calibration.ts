/**
 * Pre-event judge calibration — spec §13 / §16 risk mitigation: "Before
 * every event, all 7 judges score 3 anchor ideas to calibrate. If
 * inter-judge correlation falls below 0.6, adjust weights or provide
 * clearer anchor examples."
 *
 * Correlation with n=3 anchors is statistically thin (Pearson on 3 points
 * is noisy by nature) — this is a sanity gate, not a rigorous statistical
 * test, matching what the spec actually asks for: a fast pre-event check
 * that catches a judge whose scoring is wildly uncorrelated with the rest,
 * not a publishable inter-rater reliability study.
 */
import type { Env } from "../env";
import { routeInference } from "../router";
import { extractJson } from "../agents/json-helpers";
import { JUDGES } from "./personas";

// Deliberately generic enough for any of the 7 criteria to have something
// to score (technical feasibility, market viability, ..., code quality and
// UX as "how well does this plan set up for those" since nothing is built
// yet — same situation real ideathon judging is in).
const ANCHOR_IDEAS = [
  {
    label: "strong",
    text:
      "Title: Invoice Tone Ladder. Problem: freelancers spend 4-6 hours/month manually escalating overdue-payment " +
      "emails, and existing tools only send flat reminders, not escalating tone. Solution: auto-generates a 3-tier " +
      "escalating reminder sequence (polite -> firm -> final notice) via Stripe/QuickBooks webhooks. Build scope: " +
      "webhook listener, template engine, scheduler, dashboard — buildable by a 2-person team in 4 days.",
  },
  {
    label: "medium",
    text:
      "Title: TeamSync. Problem: remote teams struggle with communication. Solution: a unified dashboard that " +
      "brings together chat, tasks, and calendars in one place with AI summaries. Build scope: integrate with " +
      "Slack/Google Calendar APIs, build a dashboard UI, add an AI summary feature.",
  },
  {
    label: "weak",
    text:
      "Title: EverythingApp. Problem: people use too many apps. Solution: one app that replaces all other apps " +
      "using AI to do whatever the user needs. Build scope: build the core AI engine, add integrations for every " +
      "major service, launch.",
  },
];

interface AnchorScoreResult {
  score: number;
  provider: string;
  model: string;
}

async function scoreAnchor(env: Env, judgeName: string, criterion: string, anchorText: string): Promise<AnchorScoreResult> {
  // Anti-verbosity + score-anchor clauses (P1-3) must stay word-for-word
  // consistent with judges/scoring.ts's real scoring prompt — calibration is
  // only meaningful as a predictor of how judges will actually score if it
  // asks them to score the same way.
  const prompt =
    `You are Judge ${judgeName}, scoring ${criterion} (0-10) for a calibration exercise. ` +
    `Anchor your score: 8-10 is for a genuinely strong entry — a specific problem, a concrete differentiated solution, and a realistic build scope. ` +
    `4-6 is for an ordinary, plausible entry with no standout quality. ` +
    `0-3 is for a vague, generic, or unrealistic entry — a poorly-defined problem, an unfocused or unbuildable solution, or no credible build scope. ` +
    `Length is not quality — a longer or more elaborately-worded entry is not automatically better than a ` +
    `concise one; judge substance, and penalize unnecessary padding or restatement rather than rewarding it. ` +
    `If an entry contains substantial repetition, filler, or marketing language — hype claims like 'revolutionary', 'seamless', or 'AI-powered' with no implementation specifics — ` +
    `those passages add zero score, subtract up to 2 points from the total, and must never raise the score above what the underlying substance deserves; say so in the rationale. ` +
    `Score the substance first, then subtract: padding on a vague or empty (0-3) entry can never lift it out of 0-3 — extra words on nothing are still nothing. ` +
    `Respond with ONLY a JSON object: {"score": number}.\n\nIDEA: ${anchorText}`;
  // 700, not a tighter budget matching the tiny {"score": N} answer: judging
  // routes to reasoning models (gpt-oss-120b / qwen3.8-27b)
  // that spend tokens on hidden chain-of-thought before the visible JSON —
  // 100 truncated mid-reasoning and never reached the answer (found live,
  // 2026-07-22, first calibration run: "Malformed calibration score from
  // Mason: {\"" — the whole completion was 2 characters). 700 matches
  // executor.ts callAgent's already-proven budget for this same model class.
  const result = await routeInference(env, { task_type: "judging", prompt, max_tokens: 700 });
  if (!result) throw new Error(`Inference exhausted during calibration for Judge ${judgeName}`);
  const parsed = extractJson<{ score: number }>(result.text);
  if (!parsed || typeof parsed.score !== "number") {
    throw new Error(`Malformed calibration score from ${judgeName}: ${result.text.slice(0, 200)}`);
  }
  return { score: Math.max(0, Math.min(10, parsed.score)), provider: result.provider, model: result.model };
}

function pearson(a: number[], b: number[]): number {
  const n = a.length;
  const meanA = a.reduce((s, v) => s + v, 0) / n;
  const meanB = b.reduce((s, v) => s + v, 0) / n;
  let cov = 0, varA = 0, varB = 0;
  for (let i = 0; i < n; i++) {
    cov += (a[i] - meanA) * (b[i] - meanB);
    varA += (a[i] - meanA) ** 2;
    varB += (b[i] - meanB) ** 2;
  }
  if (varA === 0 || varB === 0) return 0; // a judge with zero variance can't correlate — treat as no agreement, not NaN
  return cov / Math.sqrt(varA * varB);
}

export interface CalibrationResult {
  correlation: number;
  passed: boolean;
}

/**
 * Acceptance band, exported because the failure has TWO distinct sides and
 * callers must not describe them interchangeably.
 *
 * - low  (correlation < MIN): judges disagree / anchors are too close together.
 *   The remedy is better or more discriminating anchors.
 * - high (correlation > MAX): judges agree TOO well. 3 anchors this far apart
 *   produce near-perfect agreement on any competent judge, so this is an
 *   overfit signal about the anchors, not praise for the panel.
 *
 * Exported (2026-09-29) after the first live high-side failure: the Live view
 * hardcoded "below the 0.6 threshold" for every failure, so a 0.959
 * over-correlation was reported to readers as under-correlation — pointing an
 * operator at the wrong remedy for the one signal that had never fired before.
 */
export const CALIBRATION_MIN = 0.6;
export const CALIBRATION_MAX = 0.95;

export type CalibrationFailureSide = "low" | "high" | null;

/** Which bound a correlation fell outside of, or null when it is in band. */
export function calibrationFailureSide(correlation: number): CalibrationFailureSide {
  if (correlation < CALIBRATION_MIN) return "low";
  if (correlation > CALIBRATION_MAX) return "high";
  return null;
}

// How long an unfinished calibration may keep resetting the stall watchdog.
// Bounded on purpose: a calibration that can never finish must still be
// abandoned eventually.
export const CALIBRATION_GRACE_HOURS = 72;

interface PartialRow {
  judge_name: string;
  anchor_label: string;
  score: number;
  provider: string;
  model: string;
}

// Row that only records when calibration first started for an event.
const STARTED = "__started";

/**
 * Runs all 7 judges against the 3 anchor ideas and records the result.
 *
 * Each score is saved as soon as it arrives, so a retry only makes the calls
 * that are still missing. Before this, one failed call out of 21 discarded the
 * other 20 and the next cron tick started over, which drained both free tiers
 * without ever finishing.
 */
export async function runCalibration(env: Env, eventId: string): Promise<CalibrationResult> {
  // Created here (also in db/schema_week11_calibration_partial.sql) so that a
  // deploy cannot reach production ahead of the table it needs. Additive only.
  await env.DB.prepare(
    `CREATE TABLE IF NOT EXISTS calibration_partial (
       event_id TEXT NOT NULL, judge_name TEXT NOT NULL, anchor_label TEXT NOT NULL,
       score REAL NOT NULL, provider TEXT NOT NULL, model TEXT NOT NULL,
       created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
       PRIMARY KEY (event_id, judge_name, anchor_label))`
  ).run();
  const save = (judge: string, anchor: string, score: number, provider: string, model: string) =>
    env.DB.prepare(
      `INSERT OR IGNORE INTO calibration_partial (event_id, judge_name, anchor_label, score, provider, model)
       VALUES (?, ?, ?, ?, ?, ?)`
    ).bind(eventId, judge, anchor, score, provider, model).run();

  await save(STARTED, STARTED, 0, "", "");
  // Waiting on inference quota is not a stall, within the grace window.
  await env.DB.prepare(
    `UPDATE archive_events SET last_progress_at = datetime('now')
     WHERE id = ? AND EXISTS (SELECT 1 FROM calibration_partial
       WHERE event_id = ? AND judge_name = ? AND created_at > datetime('now', ?))`
  ).bind(eventId, eventId, STARTED, `-${CALIBRATION_GRACE_HOURS} hours`).run();

  const loadRows = async (): Promise<PartialRow[]> =>
    (await env.DB.prepare(
      `SELECT judge_name, anchor_label, score, provider, model FROM calibration_partial
       WHERE event_id = ? AND judge_name != ? ORDER BY created_at, rowid`
    ).bind(eventId, STARTED).all<PartialRow>()).results;

  const done = new Set((await loadRows()).map((r) => `${r.judge_name}|${r.anchor_label}`));

  // Parallel ACROSS judges (7-way), sequential WITHIN each judge's 3
  // anchors — not all 21 (judge x anchor) pairs at once. Found live
  // (2026-07-22): firing all 21 concurrently hit Workers' "stalled HTTP
  // response canceled to prevent deadlock" protection (a cap on in-flight
  // concurrent subrequests), which silently truncated some responses.
  // allSettled so one judge's failure does not cut off the others' saves.
  const settled = await Promise.allSettled(JUDGES.map(async (judge) => {
    for (const anchor of ANCHOR_IDEAS) {
      if (done.has(`${judge.name}|${anchor.label}`)) continue;
      const result = await scoreAnchor(env, judge.name, judge.criterion, anchor.text);
      await save(judge.name, anchor.label, result.score, result.provider, result.model);
    }
  }));
  const failed = settled.find((r): r is PromiseRejectedResult => r.status === "rejected");
  if (failed) throw failed.reason;

  const rows = await loadRows();
  const scoresByJudge: Record<string, number[]> = {};
  for (const judge of JUDGES) {
    scoresByJudge[judge.name] = ANCHOR_IDEAS.map((anchor) => {
      const row = rows.find((r) => r.judge_name === judge.name && r.anchor_label === anchor.label);
      if (!row) throw new Error(`Calibration score missing for Judge ${judge.name} (${anchor.label})`);
      return row.score;
    });
  }
  // The first saved call's provider/model is pinned for the rest of this
  // event's judging (P0-2, spec §13 risk mitigation — see judges/scoring.ts)
  // rather than letting each judge_idea/judge_team call re-decide, which would
  // let a mid-event Groq exhaustion mix models into one ranking unrecorded.
  const pinnedProvider = rows[0]?.provider;
  const pinnedModel = rows[0]?.model;

  const pairwiseCorrelations: number[] = [];
  for (let i = 0; i < JUDGES.length; i++) {
    for (let j = i + 1; j < JUDGES.length; j++) {
      pairwiseCorrelations.push(pearson(scoresByJudge[JUDGES[i].name], scoresByJudge[JUDGES[j].name]));
    }
  }
  const correlation = pairwiseCorrelations.reduce((s, v) => s + v, 0) / pairwiseCorrelations.length;
  // Guard the 0.99 overfit: correlation >0.95 on 3 anchors means anchors too easy, not perfect judges
  const passed = correlation >= CALIBRATION_MIN && correlation <= CALIBRATION_MAX;
  // If overfit, keep pinned provider/model but surface as failed so UI warns and future pin rotates anchors

  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO calibration_runs (id, event_id, correlation, passed, details) VALUES (?, ?, ?, ?, ?)`
    ).bind(
      `calibration_${crypto.randomUUID()}`, eventId, correlation, passed ? 1 : 0, JSON.stringify(scoresByJudge)
    ),
    env.DB.prepare(
      `UPDATE archive_events SET judging_provider = ?, judging_model = ? WHERE id = ?`
    ).bind(pinnedProvider ?? null, pinnedModel ?? null, eventId),
  ]);

  return { correlation, passed };
}
