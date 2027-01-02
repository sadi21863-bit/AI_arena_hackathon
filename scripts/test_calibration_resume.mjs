// Behavioral test: calibration keeps the scores it already has, so a retry only
// makes the missing calls, and waiting on quota does not count as a stall only
// inside the grace window.
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import fs from "node:fs";
import os from "node:os";
import { build } from "esbuild";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const out = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "calib-")), "calibration.mjs");
await build({ entryPoints: [path.join(root, "src/judges/calibration.ts")], bundle: true, format: "esm", platform: "node", outfile: out, logLevel: "error" });
const { runCalibration } = await import(pathToFileURL(out).href);

const sqlite = new DatabaseSync(":memory:");
sqlite.exec(`
  CREATE TABLE archive_events (id TEXT PRIMARY KEY, last_progress_at TEXT, judging_provider TEXT, judging_model TEXT);
  CREATE TABLE calibration_runs (id TEXT PRIMARY KEY, event_id TEXT, correlation REAL, passed INTEGER, details TEXT, created_at DATETIME DEFAULT CURRENT_TIMESTAMP);
  CREATE TABLE usage_log (date TEXT, provider TEXT, model TEXT, task_type TEXT, units INTEGER);
  INSERT INTO archive_events (id, last_progress_at) VALUES ('e1', '2000-01-01 00:00:00');
`);
const statement = (sql, args = []) => ({
  bind: (...a) => statement(sql, a),
  run: async () => sqlite.prepare(sql).run(...args),
  all: async () => ({ results: sqlite.prepare(sql).all(...args) }),
  first: async () => sqlite.prepare(sql).get(...args) ?? null,
});
// No network in tests: Groq always refuses, so every call falls through to the fake Workers AI.
globalThis.fetch = async () => new Response("rate limited", { status: 429 });
let calls = 0;
let budget = 10;
const options = [];
const env = {
  DB: {
    // Router bookkeeping tables are not under test: ignore what this schema lacks.
    prepare: (sql) => /usage|quota/i.test(sql) && !/calibration|archive_events/i.test(sql)
      ? { bind() { return this; }, run: async () => ({}), first: async () => null, all: async () => ({ results: [] }) }
      : statement(sql),
    batch: async (list) => { for (const s of list) await s.run(); },
  },
  AI: {
    run: async (_model, opts) => {
      options.push(opts);
      if (budget <= 0) return { choices: [{ message: { content: null } }] };
      budget--;
      calls++;
      const score = /IDEA: /.test(opts.messages[0].content) ? 5 + (calls % 3) : 5;
      return { response: JSON.stringify({ score }), usage: { neurons: 1 } };
    },
  },
};
const count = () => sqlite.prepare("SELECT COUNT(*) n FROM calibration_partial WHERE judge_name != '__started'").get().n;
const progress = () => sqlite.prepare("SELECT last_progress_at p FROM archive_events").get().p;

await assert.rejects(runCalibration(env, "e1"), /Inference exhausted/);
assert.equal(count(), 10, "successful scores must survive a failed run");
assert.notEqual(progress(), "2000-01-01 00:00:00", "inside the grace window this is not a stall");
assert.equal(options[0].reasoning_effort, "low");

budget = 100;
await runCalibration(env, "e1");
assert.equal(calls, 21, "the retry must only make the 11 missing calls");
assert.equal(count(), 21);
assert.equal(sqlite.prepare("SELECT COUNT(*) n FROM calibration_runs").get().n, 1);
assert.equal(sqlite.prepare("SELECT judging_provider p FROM archive_events").get().p, "workers_ai");

// Past the grace window the watchdog clock is left alone.
sqlite.exec(`
  UPDATE calibration_partial SET created_at = datetime('now', '-100 hours') WHERE judge_name = '__started';
  UPDATE archive_events SET last_progress_at = '2000-01-01 00:00:00';
`);
await runCalibration(env, "e1");
assert.equal(progress(), "2000-01-01 00:00:00");
console.log("calibration resume tests passed");
