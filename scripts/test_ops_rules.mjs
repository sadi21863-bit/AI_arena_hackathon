#!/usr/bin/env node
/**
 * Ops-rule regression tests (2026-11-01).
 *
 * Two rules are easy to get subtly wrong and hard to notice in production:
 *   - the agreement statistic (an earlier version summed expected agreement
 *     over every cell, so kappa silently came back undefined);
 *   - the quota-posture revisit proxy (the thresholds are a documented owner
 *     prompt, so a changed number should fail a test, not a review).
 *
 * Run with: npm run test:ops
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { recordCallAndGetId, recordResearchResults } from "../src/agents/research-sources.ts";
import { raiseTestAlert, WEBHOOK_UNCONFIGURED } from "../src/observability/alert-notify.ts";
import { agreementBand, cohenKappa } from "./lib/agreement.mjs";
import {
  openRouterAccountForTeam,
  openRouterAccountsForTeam,
  openRouterKeyForTeam,
  keyForAccount,
  pinForAccount,
} from "../src/events/build-quota.ts";
import { accountIndependence, accountsIndependent, probeOpenRouterAccounts } from "../src/observability/quota-accounts.ts";
import {
  QUOTA_POSTURE_BOTH_ACCOUNTS_DAYS_THRESHOLD,
  QUOTA_POSTURE_DAY_THRESHOLD,
  QUOTA_POSTURE_EVENT_THRESHOLD,
  quotaPostureReviewDue,
  quotaPostureTrigger,
} from "../src/observability/quota-posture.ts";
import { findOverScopedIdeas } from "./lib/scope_audit.mjs";
import { completionTier } from "./lib/completion_tier.mjs";
import { hasSuccessfulTurn, allTurnsFailed } from "./lib/build_outcome.mjs";
import { weightedPanelScore } from "../src/judges/panel-score.ts";
import { partialJudgingAlert } from "../src/observability/partial-judging.ts";
import { MAX_DERIVED_PER_EVENT, QUOTA_PENALTY, isDerivedClass, quotaPenalty } from "../src/conduct/quota.ts";
import { CONDUCT_SATURATION_RATIO, PRIVILEGE_LIMIT, conductSaturationDue } from "../src/conduct/limits.ts";
import { TASK_MODELS, DAILY_CAPS, workersAIText } from "../src/router.ts";
import {
  HARNESS_REPORT,
  AGENT_REPORT,
  chooseVerificationReport,
  parseTurnId,
  harnessReportFreshness,
} from "./lib/verification_report.mjs";

// Cohen's kappa: known 2x2 example. fail=0, weak=1, pass=2.
// A: fail, fail, pass, pass; B: fail, fail, pass, weak.
// po = 3/4; pe = (2/4)(2/4) + (2/4)(1/4) = 0.375; kappa = 0.6.
const known = cohenKappa([
  [0, 0],
  [0, 0],
  [2, 2],
  [2, 1],
]);
assert.equal(known.unweighted, 0.6, "known 2x2 kappa should be 0.6");
assert.equal(known.po, 0.75, "observed agreement should be 0.75");
assert.equal(known.pe, 0.375, "expected agreement should be 0.375");

const perfect = cohenKappa([
  [0, 0],
  [1, 1],
  [2, 2],
]);
assert.equal(perfect.unweighted, 1, "identical verdicts should give kappa 1");

const degenerate = cohenKappa([
  [1, 1],
  [1, 1],
]);
assert.equal(degenerate.unweighted, null, "a constant category makes kappa undefined, not zero");
assert.equal(degenerate.quadratic, null);

assert.equal(agreementBand(0.138), "slight");
assert.equal(agreementBand(0.63), "substantial");
assert.equal(agreementBand(null), "undefined");

// Two independent accounts, pinned one per team (measured 2026-11-01).
assert.equal(openRouterAccountForTeam("beta", "key2"), 2);
assert.equal(openRouterAccountForTeam("alpha", "key2"), 1);
assert.equal(openRouterAccountForTeam("gamma", "key2"), 1, "only beta is pinned to account 2");
assert.equal(openRouterAccountForTeam("beta"), 2, "beta's primary pin is account 2 even when unset (fail closed)");
assert.equal(openRouterAccountForTeam("beta", ""), 2, "empty key 2 still pins beta to account 2, never to alpha");
assert.equal(openRouterKeyForTeam("beta", "k1", "k2"), "k2");
assert.equal(openRouterKeyForTeam("beta", "k1", undefined), undefined, "unset key 2 never falls back to key 1 (fail closed)");
assert.equal(openRouterKeyForTeam("alpha", "k1", "k2"), "k1");

// Four accounts, two per team (measured 2026-11-27). The pairs are disjoint:
// no team can spend the other's budget even when its own accounts are spent.
const four = { key1: "k1", key2: "k2", key3: "k3", key4: "k4" };
assert.deepEqual(openRouterAccountsForTeam("alpha", four), [1, 3]);
assert.deepEqual(openRouterAccountsForTeam("beta", four), [2, 4]);
assert.deepEqual(openRouterAccountsForTeam("gamma", four), [1, 3]);
assert.deepEqual(openRouterAccountsForTeam("alpha", { key1: "k1" }), [1]);
assert.deepEqual(openRouterAccountsForTeam("beta", { key1: "k1", key3: "k3" }), [], "beta with only alpha's keys owns nothing");
assert.deepEqual(openRouterAccountsForTeam("beta", {}), [], "beta with no keys holds");
assert.deepEqual(openRouterAccountsForTeam("beta", { key2: "k2", key4: "k4" }), [2, 4]);
assert.equal(keyForAccount(four, 3), "k3");
assert.equal(pinForAccount(4), "KEY_4");
assert.equal(openRouterKeyForTeam("beta", "k1", "k2", "k3", "k4"), "k2");
assert.equal(openRouterKeyForTeam("alpha", "k1", "k2", "k3", "k4"), "k1");

// Exhaustive set/unset matrix (2^4 = 16 combinations). A team may only ever
// spend its own pair; an unset key must never fall back across the boundary.
const ALPHA_ACCOUNTS = [1, 3];
const BETA_ACCOUNTS = [2, 4];
let combinations = 0;
for (let mask = 0; mask < 16; mask += 1) {
  const keys = {
    key1: mask & 1 ? "k1" : undefined,
    key2: mask & 2 ? "k2" : undefined,
    key3: mask & 4 ? "k3" : undefined,
    key4: mask & 8 ? "k4" : undefined,
  };
  for (const [team, owned] of [
    ["alpha", ALPHA_ACCOUNTS],
    ["beta", BETA_ACCOUNTS],
    ["gamma", ALPHA_ACCOUNTS],
  ]) {
    const accounts = openRouterAccountsForTeam(team, keys);
    assert.ok(accounts.every((a) => owned.includes(a)), `${team} escaped its pool for mask ${mask}: ${accounts}`);
    assert.equal(new Set(accounts).size, accounts.length, `duplicate account for ${team} mask ${mask}`);
  }
  const alpha = openRouterAccountsForTeam("alpha", keys);
  const beta = openRouterAccountsForTeam("beta", keys);
  assert.equal(alpha.some((a) => BETA_ACCOUNTS.includes(a)), false, `alpha borrowed beta for mask ${mask}`);
  assert.equal(beta.some((a) => ALPHA_ACCOUNTS.includes(a)), false, `beta borrowed alpha for mask ${mask}`);
  const betaKey = openRouterKeyForTeam("beta", keys.key1, keys.key2, keys.key3, keys.key4);
  assert.ok(
    betaKey === undefined || betaKey === keys.key2 || betaKey === keys.key4,
    `beta key fell back outside its pool for mask ${mask}: ${betaKey ?? "unset"}`,
  );
  combinations += 1;
}
assert.equal(combinations, 16, "all 16 set/unset combinations were checked");

// Independence must never be claimed from a missing or failed probe.
assert.equal(accountIndependence(null, "abc"), null);
assert.equal(accountIndependence("abc", null), null);
assert.equal(accountIndependence("abc", "def"), true);
assert.equal(accountIndependence("abc", "abc"), false);
assert.equal(accountsIndependent(["a", "b", "c"]), true);
assert.equal(accountsIndependent(["a", "a", "c"]), false);
assert.equal(accountsIndependent(["a"]), null);

// The admin probe must never echo key material, and must not claim
// independence when the provider returns the same (or no) account id.
const realFetch = globalThis.fetch;
const fetchStub = (sameAccount) => async (_url, init) => {
  const auth = init?.headers?.Authorization ?? "";
  const n = auth.includes("k4") ? 4 : auth.includes("k3") ? 3 : auth.includes("k2") ? 2 : 1;
  const id = sameAccount ? "user_same" : `user_${n}`;
  return new Response(
    JSON.stringify({
      data: {
        creator_user_id: id,
        workspace_id: `ws_${id}`,
        is_free_tier: true,
        free_model_daily_requests: { used: 1, limit: 50, remaining: 49 },
      },
    }),
    { status: 200 },
  );
};

globalThis.fetch = fetchStub(false);
const twoAccounts = await probeOpenRouterAccounts({
  OPEN_ROUTER_API_KEY: "k1-secret",
  OPEN_ROUTER_API_KEY_2: "k2-secret",
});
assert.equal(twoAccounts.independent, true);
assert.match(twoAccounts.verdict, /2 independent accounts/);
assert.equal(twoAccounts.accounts[0].daily_remaining, 49);
assert.equal(JSON.stringify(twoAccounts).includes("k1-secret"), false, "probe must not echo key 1");
assert.equal(JSON.stringify(twoAccounts).includes("k2-secret"), false, "probe must not echo key 2");

globalThis.fetch = fetchStub(false);
const fourAccounts = await probeOpenRouterAccounts({
  OPEN_ROUTER_API_KEY: "k1-secret",
  OPEN_ROUTER_API_KEY_2: "k2-secret",
  OPEN_ROUTER_API_KEY_3: "k3-secret",
  OPEN_ROUTER_API_KEY_4: "k4-secret",
});
assert.equal(fourAccounts.independent, true);
assert.match(fourAccounts.verdict, /4 independent accounts/);
assert.equal(fourAccounts.accounts.length, 4);
for (const secret of ["k1-secret", "k2-secret", "k3-secret", "k4-secret"]) {
  assert.equal(JSON.stringify(fourAccounts).includes(secret), false, `probe must not echo ${secret.slice(0, 2)}`);
}

globalThis.fetch = fetchStub(true);
const sameAccount = await probeOpenRouterAccounts({
  OPEN_ROUTER_API_KEY: "k1-secret",
  OPEN_ROUTER_API_KEY_2: "k2-secret",
});
assert.equal(sameAccount.independent, false);
assert.match(sameAccount.verdict, /DUPLICATE account ids/);

// A provider error body is untrusted: even if it echoes the Authorization
// header, the admin-only response must not contain either key.
globalThis.fetch = async (_url, init) =>
  new Response(
    JSON.stringify({ error: { message: `invalid credential ${init?.headers?.Authorization ?? ""}` } }),
    { status: 401 },
  );
const failedProbe = await probeOpenRouterAccounts({
  OPEN_ROUTER_API_KEY: "k1-secret",
  OPEN_ROUTER_API_KEY_2: "k2-secret",
});
assert.equal(failedProbe.accounts[0].http_status, 401);
assert.match(failedProbe.verdict, /probe failed/);
assert.equal(JSON.stringify(failedProbe).includes("k1-secret"), false, "error body must not echo key 1");
assert.equal(JSON.stringify(failedProbe).includes("k2-secret"), false, "error body must not echo key 2");

globalThis.fetch = realFetch;

// Quota posture: both accounts on the same UTC day, OR two distinct events,
// OR three distinct UTC days in the window.
assert.equal(QUOTA_POSTURE_BOTH_ACCOUNTS_DAYS_THRESHOLD, 1);
assert.equal(QUOTA_POSTURE_EVENT_THRESHOLD, 2);
assert.equal(QUOTA_POSTURE_DAY_THRESHOLD, 3);
assert.equal(quotaPostureReviewDue(0, 0, 0), false);
assert.equal(quotaPostureReviewDue(0, 1, 2), false);
assert.equal(quotaPostureReviewDue(1, 0, 0), true, "both accounts on one day is an arena-wide squeeze");
assert.equal(quotaPostureReviewDue(0, 2, 0), true);
assert.equal(quotaPostureReviewDue(0, 0, 3), true);
assert.equal(quotaPostureTrigger(1, 2, 3), "both_accounts_same_day", "same-day both accounts wins");
assert.equal(quotaPostureTrigger(0, 2, 3), "events", "events wins over days");
assert.equal(quotaPostureTrigger(0, 1, 3), "days");
assert.equal(quotaPostureTrigger(0, 1, 2), null);

// Architecture over-scope tripwire: a banned term is a warning, but a
// sentence that explicitly excludes it is compliant (the prompt tells the
// model to list these under "out of scope").
const overScoped = findOverScopedIdeas([
  { id: "a", title: "K8s app", build_scope: "Deploy the service on Kubernetes with a multi-region database." },
]);
assert.deepEqual(overScoped.map((i) => i.id), ["a"]);
assert.deepEqual([...overScoped[0].terms].sort(), ["kubernetes", "multi-region"]);
assert.deepEqual(
  findOverScopedIdeas([{ id: "b", title: "Scoped", build_scope: "One repo, one command. Out of scope: Kubernetes, blockchain, custom model training." }]),
  [],
);
assert.deepEqual(
  findOverScopedIdeas([{ id: "c", title: "Negated", build_scope: "No Kubernetes. No multi-cloud. The app writes to SQLite." }]),
  [],
);
assert.deepEqual(
  findOverScopedIdeas([{ id: "d", title: "Plain", build_scope: "Static frontend plus a small Node service with SQLite storage." }]),
  [],
);
assert.deepEqual(findOverScopedIdeas([{ id: "e", title: "Empty", build_scope: "" }]), []);

// Completion tiers (A5): structural, never a quality certificate. The word
// "substantial" is reserved for complete + the A5b rubric and is not emitted.
const goodBuild = {
  product_files: ["server.js", "public/index.html"],
  test_files: ["tests/app.test.js"],
  code: { nonblank_lines: 240, assertion_hits: 4 },
  verdict: "READY",
  checks: { repo_present: true, product_work: true, has_test: true },
};
assert.equal(completionTier({ successful_turns: 1 }, goodBuild), "complete");
assert.equal(completionTier({ successful_turns: 0 }, goodBuild), "partial", "0 successful turns is not complete");
assert.equal(completionTier({ successful_turns: 1 }, { ...goodBuild, verdict: "NOT READY" }), "partial");
assert.equal(completionTier({ successful_turns: 1 }, { ...goodBuild, code: { nonblank_lines: 12, assertion_hits: 4 } }), "scaffold");
assert.equal(completionTier({ successful_turns: 1 }, { ...goodBuild, product_files: [] }), "empty");

// Build outcome (A5c): a failed run still has a run id and a head SHA, so
// activity alone cannot say a team delivered anything. Zero successes must
// fail, even when every turn failed for quota and the report is waived.
assert.equal(hasSuccessfulTurn({ successful_turns: 0 }), false, "zero successful turns is not a build");
assert.equal(hasSuccessfulTurn({ successful_turns: "0" }), false, "string zero is still zero");
assert.equal(hasSuccessfulTurn({ successful_turns: 1 }), true);
assert.equal(hasSuccessfulTurn({ successful_turns: null }), false);
assert.equal(allTurnsFailed({ turns: 8, failed_turns: 8, successful_turns: 0 }), true);
assert.equal(allTurnsFailed({ turns: 8, failed_turns: 7, successful_turns: 1 }), false);

// Partial judging: the stall watchdog finalizes with whoever answered. The
// seven weights sum to 1, so a full panel must be unchanged; a partial panel
// must be renormalized, or an 8/10 scored by one judge becomes ~1.2 and loses
// to every full panel for a reason unrelated to quality.
const ideathonWeights = [0.20, 0.20, 0.20, 0.15, 0.15, 0.05, 0.05];
assert.equal(
  Math.abs(ideathonWeights.reduce((sum, w) => sum + w, 0) - 1) < 1e-12,
  true,
  "ideathon weights must sum to 1",
);
assert.equal(
  weightedPanelScore(ideathonWeights.map((weight) => ({ score: 8, weight }))),
  8,
  "a full panel is unchanged by renormalization",
);
assert.equal(
  weightedPanelScore([{ score: 8, weight: 0.15 }]),
  8,
  "one of seven judges must stay on the 0-10 scale",
);
assert.equal(
  Math.abs(weightedPanelScore([{ score: 9, weight: 0.2 }, { score: 7, weight: 0.15 }]) - 57 / 7) < 1e-12,
  true,
  "mixed partial panel is weighted by present judge weights",
);
assert.equal(weightedPanelScore([]), 0, "no judge rows must not divide by zero");
assert.equal(weightedPanelScore([{ score: 8, weight: 0 }]), 0, "zero weight must not divide by zero");

// The watchdog alert must name the degraded panel and map the target type to
// the queue task it came from. The DB insert/dedupe lives in alerts.ts; this
// asserts the payload contract without a live database.
const partial = partialJudgingAlert("event_x", "idea", "idea_y", 1, 7);
assert.equal(partial.kind, "partial_judging");
assert.equal(partial.severity, "warning");
assert.equal(partial.event_id, "event_x");
assert.equal(partial.task_type, "judge_idea");
assert.match(partial.message, /1\/7 judges/);
assert.deepEqual(JSON.parse(partial.details), {
  target_type: "idea",
  target_id: "idea_y",
  judges: 1,
  panel_size: 7,
});
assert.equal(partialJudgingAlert("event_x", "team", "team_y", 6, 7).task_type, "judge_team");

// R1 quota: one derived submission per event, and the extra ones are a score
// penalty only. `dup` is R6 (no strike, not quota); a pre-conduct null class is
// not derived. Counting every prior idea instead of only derived ones would
// penalize a fresh-first agent's first legitimate evolution.
assert.equal(MAX_DERIVED_PER_EVENT, 1);
assert.equal(isDerivedClass(null), false);
assert.equal(isDerivedClass("fresh"), false);
assert.equal(isDerivedClass("dup"), false);
for (const cls of ["evolution", "marginal", "violation", "hard"]) {
  assert.equal(isDerivedClass(cls), true, `${cls} is derived`);
}
assert.equal(quotaPenalty("fresh", 5), 0);
assert.equal(quotaPenalty("dup", 5), 0);
assert.equal(quotaPenalty("evolution", 0), 0, "the first derived idea is legal");
assert.equal(quotaPenalty("evolution", 1), QUOTA_PENALTY, "the second derived idea is penalized");
assert.equal(quotaPenalty("violation", 1), -1);

// Conduct saturation tripwire: half the pool at/above the suspension threshold
// is the shape that blocked 30/33 live ideas on 2026-11-02.
assert.equal(PRIVILEGE_LIMIT, 3);
assert.equal(CONDUCT_SATURATION_RATIO, 0.5);
assert.equal(conductSaturationDue(5, 12), false);
assert.equal(conductSaturationDue(6, 12), true);
assert.equal(conductSaturationDue(7, 12), true);
assert.equal(conductSaturationDue(0, 12), false);
assert.equal(conductSaturationDue(0, 0), false, "no agents must not divide by zero");

// A3 Step 1 migration: additive table for research source identifiers. The
// full snippet must NOT be stored; only a hash and the numbered label.
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const migration = fs.readFileSync(path.join(repoRoot, "db", "schema_research_results.sql"), "utf8");
assert.ok(migration.includes("CREATE TABLE IF NOT EXISTS research_results"), "migration must be idempotent");
for (const col of [
  "event_id", "agent_id", "call_id", "source_id", "url", "title", "snippet_hash",
]) {
  assert.ok(migration.includes(col), `research_results must have ${col}`);
}
assert.ok(migration.includes("UNIQUE (call_id, source_id)"), "retries must not duplicate sources");
assert.ok(!/\bsnippet\s+TEXT\b/i.test(migration), "full snippet text must not be stored");
const applySchema = fs.readFileSync(path.join(repoRoot, "scripts", "apply_schema.js"), "utf8");
const registration = '{ file: "schema_research_results.sql", sentinel: { type: "table", name: "research_results" } }';
assert.ok(applySchema.includes(registration), "migration must be registered with a sentinel");
const regAt = applySchema.indexOf(registration);
assert.ok(
  regAt > applySchema.indexOf('file: "schema_research_budget.sql"') &&
    regAt < applySchema.indexOf('file: "schema_hackathon_events.sql"'),
  "research_results must be ordered after research_calls",
);
assert.ok(
  fs.readFileSync(path.join(repoRoot, "db", "APPLY_ORDER.md"), "utf8").includes("`schema_research_results.sql`"),
  "apply order doc must list the migration",
);

// Phase B harness limits (2026-12-05): the locked-down verification container
// runs the team's own `npm test`. Three Vitest fork workers exceed a 50-pid
// ceiling and die at startup; 256 matches the Phase A agent container and
// passed the same 3-file suite in a controlled run. Keep the isolation flags.
const harnessWorkflow = fs.readFileSync(
  path.join(repoRoot, ".github", "workflows", "team-build-turn.yml"),
  "utf8",
);
const phaseB = /- name: Phase B[^\n]*locked-down verification[^\n]*\n[\s\S]*?docker run --rm[\s\S]*?--pids-limit=(\d+)[\s\S]*?--network=none --read-only/.exec(harnessWorkflow);
assert.ok(phaseB, "Phase B verification docker block must exist");
assert.equal(Number(phaseB[1]), 256, "Phase B must allow the Vitest fork pool (256, not 50)");
assert.match(phaseB[0], /--read-only/, "Phase B must stay read-only");
assert.match(phaseB[0], /--network=none/, "Phase B must stay network-isolated");
assert.ok(
  !/--pids-limit=50\b/.test(harnessWorkflow),
  "the 50-pid ceiling that killed Vitest workers must not return",
);

// Apply the migration to an in-memory SQLite database when node:sqlite is
// available, and prove the uniqueness contract with a real insert.
try {
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(":memory:");
  db.exec(migration);
  const cols = db.prepare("PRAGMA table_info(research_results)").all().map((c) => c.name);
  assert.ok(cols.includes("source_id") && cols.includes("snippet_hash"));
  const insert = db.prepare(
    "INSERT INTO research_results (event_id, agent_id, call_id, source_id, url, title, snippet_hash) VALUES (?, ?, ?, ?, ?, ?, ?)",
  );
  insert.run("e1", "a1", 7, "S1", "https://example.test/a", "A title", "abc123");
  assert.throws(
    () => insert.run("e1", "a1", 7, "S1", "https://example.test/b", "B title", "def456"),
    /UNIQUE/,
    "same call/source must be rejected",
  );
  insert.run("e1", "a1", 7, "S2", "https://example.test/b", "B title", "def456");
  db.close();
} catch (err) {
  if (err?.code === "ERR_MODULE_NOT_FOUND" || /Unknown module.*node:sqlite/.test(String(err))) {
    console.log("node:sqlite unavailable — migration dynamic checks skipped");
  } else {
    throw err;
  }
}

// A3 Step 2 write path: one batch per call, source ids, no full snippet text,
// and failures never break research.
const capturedBatches = [];
const fakeDB = {
  prepare(sql) {
    return {
      bind(...args) {
        return { sql, args, async run() { return { meta: { last_row_id: 42 } }; } };
      },
    };
  },
  async batch(statements) { capturedBatches.push(statements); return []; },
};
const callId = await recordCallAndGetId({ DB: fakeDB }, "e1", "a1", "ideathon", "q");
assert.equal(callId, "42", "recordCallAndGetId must return the id used as call_id");
await recordResearchResults({ DB: fakeDB }, {
  eventId: "e1", agentId: "a1", callId,
  results: [
    { source: "tavily", title: "T1", url: "https://example.test/1", snippet: "full snippet one" },
    { source: "tavily", title: "T2", url: "https://example.test/2", snippet: "full snippet two" },
  ],
});
assert.equal(capturedBatches.length, 1, "one batch per research call");
assert.equal(capturedBatches[0].length, 2);
assert.equal(capturedBatches[0][0].args[3], "S1");
assert.equal(capturedBatches[0][1].args[3], "S2");
for (const stmt of capturedBatches[0]) {
  assert.ok(stmt.sql.includes("INSERT OR IGNORE"), "retries must be safe");
  assert.equal(stmt.args[6].length, 64, "snippet hash is SHA-256 hex");
  assert.ok(!stmt.args.includes("full snippet one") && !stmt.args.includes("full snippet two"));
}
capturedBatches.length = 0;
await recordResearchResults({ DB: fakeDB }, {
  eventId: "e1", agentId: "a1", callId,
  results: Array.from({ length: 8 }, (_, i) => ({ source: "tavily", title: `T${i}`, url: `https://example.test/${i}`, snippet: "s" })),
});
assert.equal(capturedBatches[0].length, 5, "source list is capped at S1..S5");
const originalWarn = console.warn;
console.warn = () => {};
await recordResearchResults({ DB: { ...fakeDB, async batch() { throw new Error("D1 down"); } } }, {
  eventId: "e1", agentId: "a1", callId,
  results: [{ source: "tavily", title: "T", url: "https://example.test/1", snippet: "s" }],
}); // must not throw
console.warn = originalWarn;

// Task 10: admin test alert persists evidence and distinguishes an
// unconfigured receiver from a successful delivery.
function alertDb() {
  const rows = new Map();
  return {
    rows,
    prepare(sql) {
      return {
        bind(...args) {
          return {
            async run() {
              if (sql.includes("INSERT INTO ops_alerts")) {
                rows.set(args[0], { id: args[0], notified_at: null, notify_error: null });
              } else if (sql.includes("SET notified_at")) {
                const row = rows.get(args[0]);
                if (row) { row.notified_at = "now"; row.notify_error = null; }
              } else if (sql.includes("SET notify_error")) {
                const row = rows.get(args[1]);
                if (row) row.notify_error = args[0];
              }
              return { meta: {} };
            },
            async first() {
              const row = rows.get(args[0]);
              return row ? { notified_at: row.notified_at, notify_error: row.notify_error } : null;
            },
          };
        },
      };
    },
  };
}

const unconfiguredDb = alertDb();
const unconfigured = await raiseTestAlert({ DB: unconfiguredDb });
assert.equal(unconfigured.pushed, false);
assert.equal(unconfigured.notified_at, null);
assert.equal(unconfigured.notify_error, WEBHOOK_UNCONFIGURED, "unset webhook must be explicit in the row");
assert.equal(unconfiguredDb.rows.size, 1, "the row is persisted even when no webhook exists");

const configuredDb = alertDb();
const realFetch2 = globalThis.fetch;
let posted = 0;
globalThis.fetch = async () => { posted += 1; return { ok: true, status: 204, text: async () => "" }; };
const delivered = await raiseTestAlert({ DB: configuredDb, ALERT_WEBHOOK_URL: "https://receiver.test/hook" });
globalThis.fetch = realFetch2;
assert.equal(posted, 1, "one POST to the configured receiver");
assert.equal(delivered.pushed, true);
assert.equal(delivered.notified_at, "now");
assert.equal(delivered.notify_error, null);

// A receiver error or a thrown fetch must be visible in the row, not silent.
const rejectedDb = alertDb();
globalThis.fetch = async () => ({ ok: false, status: 500, text: async () => "" });
const rejected = await raiseTestAlert({ DB: rejectedDb, ALERT_WEBHOOK_URL: "https://receiver.test/hook" });
globalThis.fetch = realFetch2;
assert.equal(rejected.pushed, false);
assert.equal(rejected.notified_at, null);
assert.equal(rejected.notify_error, "webhook HTTP 500");

const thrownDb = alertDb();
globalThis.fetch = async () => { throw new Error("network down"); };
const thrown = await raiseTestAlert({ DB: thrownDb, ALERT_WEBHOOK_URL: "https://receiver.test/hook" });
globalThis.fetch = realFetch2;
assert.equal(thrown.pushed, false);
assert.equal(thrown.notified_at, null);
assert.match(thrown.notify_error ?? "", /network down/);

// Verification reports (2026-12-05): the harness owns the authoritative
// verdict, separate from the agent's self-assessment. A stale agent READY
// must lose to a failing harness result; a present-but-unreadable harness
// report must not fall back to the agent's READY either.
const staleAgentReady = "# Verification report\n\n## Verdict\nREADY\n";
const harnessNotReady = chooseVerificationReport({
  harnessContent: "# Harness verification — turn t1\n\n- Turn: `t1`\n\n## Verdict\nNOT READY\n",
  agentContent: staleAgentReady,
});
assert.equal(harnessNotReady.source, "harness");
assert.equal(harnessNotReady.path, HARNESS_REPORT);
assert.equal(harnessNotReady.verdict, "NOT READY", "a failing harness result must beat a stale agent READY");

const harnessUnverified = chooseVerificationReport({
  harnessContent: "## Verdict\nUNVERIFIED\n",
  agentContent: staleAgentReady,
});
assert.equal(harnessUnverified.verdict, "UNVERIFIED", "an unverified harness result must beat a stale agent READY");

const harnessUnreadable = chooseVerificationReport({
  harnessContent: "",
  agentContent: staleAgentReady,
});
assert.equal(harnessUnreadable.source, "harness");
assert.equal(harnessUnreadable.verdict, null, "an unreadable harness report must not become the agent's READY");

const legacyAgentOnly = chooseVerificationReport({
  agentContent: "## Verdict\nREADY\n",
});
assert.equal(legacyAgentOnly.source, "agent");
assert.equal(legacyAgentOnly.verdict, "READY", "legacy repos without a harness report still audit");

assert.equal(chooseVerificationReport({}).path, null);

// A harness report only describes the latest turn. Match, mismatch, and a
// missing turn id must be distinguishable so the audit can downgrade stale
// verdicts instead of treating an old READY as current.
const currentHarness = "# Harness verification — turn t1\n\n- Turn: `t1`\n\n## Verdict\nREADY\n";
assert.equal(parseTurnId(currentHarness), "t1");
assert.deepEqual(harnessReportFreshness(currentHarness, "t1"), { turnId: "t1", current: true });
assert.deepEqual(harnessReportFreshness(currentHarness, "t2"), { turnId: "t1", current: false });
const noTurnId = "# Harness verification\n\n## Verdict\nREADY\n";
assert.equal(parseTurnId(noTurnId), null);
assert.deepEqual(harnessReportFreshness(noTurnId, "t1"), { turnId: null, current: false });

// latest_turn_id is the highest completed turn, not the newest dispatched
// row: an in-flight turn must not make a current report look stale.
try {
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(":memory:");
  db.exec(`CREATE TABLE build_turns (
    team_id TEXT NOT NULL,
    turn_id TEXT NOT NULL,
    turn_number INTEGER NOT NULL,
    completed_at TEXT
  );`);
  const insert = db.prepare(
    `INSERT INTO build_turns (team_id, turn_id, turn_number, completed_at) VALUES (?, ?, ?, ?)`,
  );
  insert.run("a", "a1", 1, "2026-12-01 00:00:00");
  insert.run("a", "a2", 2, "2026-12-02 00:00:00");
  insert.run("a", "a3", 3, null);
  insert.run("b", "b1", 1, "2026-12-01 00:00:00");
  insert.run("b", "b2", 2, null);
  insert.run("c", "c1", 1, null);
  const latest = db.prepare(
    `SELECT b2.turn_id FROM build_turns b2
      WHERE b2.team_id = ? AND b2.completed_at IS NOT NULL
      ORDER BY b2.turn_number DESC LIMIT 1`,
  );
  assert.equal(latest.get("a")?.turn_id, "a2", "a newer in-flight turn must not displace the latest completed turn");
  assert.equal(latest.get("b")?.turn_id, "b1");
  assert.equal(latest.get("c"), undefined, "no completed turn must yield no latest id");
  db.close();
} catch (err) {
  if (err?.code === "ERR_MODULE_NOT_FOUND" || /Unknown module.*node:sqlite/.test(String(err))) {
    console.log("node:sqlite unavailable — latest-completed-turn dynamic check skipped");
  } else {
    throw err;
  }
}
for (const file of ["artifact_audit.mjs", "completion_tiers.mjs"]) {
  const source = fs.readFileSync(path.join(repoRoot, "scripts", file), "utf8");
  assert.match(
    source,
    /WHERE b2\.team_id = t\.id AND b2\.completed_at IS NOT NULL\s+ORDER BY b2\.turn_number DESC LIMIT 1\) AS latest_turn_id/,
    `${file} must select the latest completed turn, not the latest dispatched`,
  );
}

// The workflow must write the harness report every turn (no "if absent"
// escape), carry the turn id, verify committed HEAD even when the output gate
// fails, and never publish after Commit progress failed to land work.
const harnessWorkflowText = fs.readFileSync(
  path.join(repoRoot, ".github", "workflows", "team-build-turn.yml"),
  "utf8",
);
const outputGateStep = /- name: Enforce real build output[\s\S]*?(?=\n      - name:)/.exec(harnessWorkflowText)?.[0] ?? "";
assert.ok(outputGateStep, "output gate step must exist");
assert.match(outputGateStep, /id: output_gate/, "Phase B needs the output gate outcome");
assert.match(outputGateStep, /Build turn produced no file changes and no commits/);
assert.doesNotMatch(outputGateStep, /continue-on-error:\s*true/, "the output gate must still fail a no-output turn");
const afterGateFailure = /if: \$\{\{ !cancelled\(\) && \(success\(\) \|\| steps\.output_gate\.outcome == 'failure'\) \}\}/;
const phaseBInstallStep = /- name: Phase B[^\n]*install dependencies[\s\S]*?(?=\n      - name:)/.exec(harnessWorkflowText)?.[0] ?? "";
const phaseBVerifyStep = /- name: Phase B[^\n]*locked-down verification[\s\S]*?(?=\n      - name:)/.exec(harnessWorkflowText)?.[0] ?? "";
assert.match(phaseBInstallStep, afterGateFailure, "Phase B install must run after a failed output gate");
assert.match(phaseBVerifyStep, afterGateFailure, "Phase B verification must run after a failed output gate");
assert.match(phaseBInstallStep, /set \+e/, "Phase B install must remain fail-open");
assert.match(phaseBVerifyStep, /set \+e/, "Phase B verification must remain fail-open");
const harnessStep = /- name: Write harness verification result \(every turn\)[\s\S]*?(?=\n      - name:)/.exec(harnessWorkflowText)?.[0] ?? "";
assert.ok(harnessStep, "harness verification step must exist");
assert.match(harnessStep, /VERIFICATION_HARNESS\.md/, "harness report must be a separate file");
assert.match(harnessStep, /turn_id/, "harness report must carry the turn id");
assert.match(harnessStep, /RUNNER_TEMP/, "harness report must not be written into the product tree");
assert.doesNotMatch(harnessStep, /REPORT=".*github\.workspace/, "the product commit must not pick up the harness report");
assert.match(harnessStep, /UNVERIFIED/);
assert.match(harnessStep, /NOT READY/);
assert.match(harnessStep, /READY/);
assert.match(harnessStep, /continue-on-error:\s*true/, "harness report failure must not change the turn conclusion");
assert.doesNotMatch(harnessStep, /REPORT=".*VERIFICATION_REPORT\.md"/, "the harness must not write the agent report");
const publishStep = /- name: Publish harness report to arena-harness[\s\S]*?(?=\n      - name:)/.exec(harnessWorkflowText)?.[0] ?? "";
assert.ok(publishStep, "harness report must be published to a side branch");
assert.match(publishStep, /refs\/heads\/arena-harness/);
assert.match(publishStep, /\[skip ci\]/, "the side-branch push must not trigger Product CI");
assert.match(publishStep, /continue-on-error:\s*true/, "publish failure must not change the turn conclusion");
assert.match(
  publishStep,
  /steps\.harness_report\.outcome == 'success'/,
  "publish must still key off the report step's outcome, not conclusion",
);
assert.match(
  publishStep,
  /steps\.commit\.outcome == 'success' \|\| steps\.commit\.outcome == 'skipped'/,
  "publish must not run when Commit progress failed to land work",
);
assert.match(publishStep, /GIT_CONFIG_GLOBAL:\s*\/dev\/null/, "global git config must be disabled");
assert.match(publishStep, /GIT_CONFIG_SYSTEM:\s*\/dev\/null/, "system git config must be disabled");
assert.match(publishStep, /-c core\.hooksPath=\/dev\/null/, "git hooks must be disabled");
assert.match(publishStep, /PUBLISH_DIR=.*RUNNER_TEMP/, "publish repo must live in RUNNER_TEMP");
assert.match(publishStep, /cd "\$PUBLISH_DIR"/, "publish must operate in the fresh repo");
assert.match(publishStep, /git init -q/, "publish must initialize a fresh repo");
assert.doesNotMatch(publishStep, /git hash-object|git mktree|commit-tree/, "publish must not use the workspace repo");
const commitStep = /- name: Commit progress[\s\S]*?(?=\n      - name:)/.exec(harnessWorkflowText)?.[0] ?? "";
assert.match(commitStep, /id: commit/, "publish needs the Commit progress outcome");
assert.doesNotMatch(commitStep, /^\s+if:/m, "Commit progress must stay unconditional as on master");

// Workers AI fallback models (2026-12-22): the retired DeepSeek fallback is
// gone and both live replacements are pinned; response extraction accepts
// both the legacy `response` field and the OpenAI-compatible choices shape.
assert.equal(TASK_MODELS.judging.workers_ai, "@cf/qwen/qwen3.8-27b");
assert.equal(TASK_MODELS.code_generation.workers_ai, "@cf/qwen/qwen2.5-coder-32b-instruct");
assert.equal(TASK_MODELS.judging.groq, "qwen/qwen3.8-27b");
assert.equal(DAILY_CAPS["workers_ai"], 9500);
assert.equal(workersAIText({ response: "legacy text" }), "legacy text");
assert.equal(
  workersAIText({ choices: [{ message: { content: '{"score": 5}' } }] }),
  '{"score": 5}',
  "OpenAI-shaped Workers AI content must be extracted",
);
assert.equal(
  workersAIText({ choices: [{ message: { content: null, reasoning: "hidden chain" } }] }),
  null,
  "hidden reasoning must never be used as the visible answer",
);
const srcDir = path.join(repoRoot, "src");
const srcFiles = [];
(function walk(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const entryPath = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(entryPath);
    else srcFiles.push(entryPath);
  }
})(srcDir);
assert.ok(srcFiles.length > 0, "src files must be found");
for (const file of srcFiles) {
  assert.ok(
    !fs.readFileSync(file, "utf8").includes("deepseek-r1-distill-qwen-32b"),
    `${path.relative(repoRoot, file)} still references the retired Workers AI model`,
  );
}

console.log("ops rule tests passed");
