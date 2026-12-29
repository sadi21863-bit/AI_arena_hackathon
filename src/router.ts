/**
 * Inference router — spec §6.
 *
 * Two providers, load split between them: Groq first, Cloudflare Workers AI
 * second. Lives directly in the Cloudflare Worker — no separate service, no
 * VM.
 */

export type TaskType =
  | "code_generation" | "architecture" | "research" | "judging"
  | "summarize" | "validate" | "design" | "test" | "reflect";

interface InferenceRequest {
  task_type: TaskType;
  prompt: string;
  max_tokens?: number;
  // Skips the normal Groq->Workers AI cascade and only tries this one
  // provider, returning null (not falling through) if it's unavailable —
  // see judges/scoring.ts and judges/calibration.ts (spec §13 P0-2: pin the
  // judging model for an event so it can't silently swap mid-event).
  pinned_provider?: "groq" | "workers_ai";
}

import type { Env } from "./env";

// Task -> candidate model per provider, from spec §5. Kept explicit rather
// than derived, so a model swap is a one-line change here, not a
// scoring-function debugging session.
//
// 2026-08-25: Groq removed llama-3.x models (llama-3.1-8b-instant,
// llama-3.3-70b-versatile now 404 — verified live via
// week0-spike/browser_research_probe & token_compression_probe). Updated to
// currently-available Groq ids (openai/gpt-oss-*, qwen/qwen3.6-27b,
// groq/compound-mini) — same tier/latency trade as before, just valid ids.
// See GET https://api.groq.com/openai/v1/models for the current list.
// Exported (not just used internally): scheduler.ts's capacity gate reads the
// live model ids from here so a model rotation is a one-file change, not a
// second hardcoded copy that drifts (the qwen3.6-27b decommission proved it will).
export const TASK_MODELS: Record<TaskType, { groq?: string; workers_ai?: string }> = {
  summarize: { groq: "openai/gpt-oss-20b", workers_ai: "@cf/meta/llama-3.3-70b-instruct-fp8-fast" },
  validate: { groq: "openai/gpt-oss-20b", workers_ai: "@cf/meta/llama-3.3-70b-instruct-fp8-fast" },
  test: { groq: "openai/gpt-oss-20b", workers_ai: "@cf/meta/llama-3.3-70b-instruct-fp8-fast" },
  research: { groq: "openai/gpt-oss-20b", workers_ai: "@cf/meta/llama-3.3-70b-instruct-fp8-fast" },
  design: { groq: "openai/gpt-oss-20b", workers_ai: "@cf/meta/llama-3.3-70b-instruct-fp8-fast" },
  // 2026-12-22: code-generation Workers AI fallback moved off the retired
  // DeepSeek model to a live coder model (verified in the live catalog and a
  // short live function-generation call).
  code_generation: { groq: "openai/gpt-oss-20b", workers_ai: "@cf/qwen/qwen2.5-coder-32b-instruct" },
  // judging deliberately does NOT share a model family with architecture
  // (both used to be gpt-oss-120b / llama-3.3-70b-instruct-fp8-fast on both
  // tiers) — self-preference bias is a documented effect where an LLM judge
  // scores its own model family's outputs higher on otherwise-equivalent
  // content, and this system's entire output is a ranking. Found live
  // (2026-07-22, first calibration run) that a previous Workers AI judging
  // fallback's hidden reasoning burned through the token budget without reaching the
  // visible JSON answer — re-verified live 2026-07-28
  // (docs/INVESTIGATION_2026-07-28.md P0-1) that the actual cause was
  // tryWorkersAI never passing max_tokens at all (see below), capping every
  // Workers AI call at the platform's 256-token default regardless of what
  // callers requested. With that fixed, the same model/prompt/max_tokens=700
  // combination now completes its reasoning and returns valid JSON —
  // confirmed directly against the live API, not assumed.
  // 2026-08-25: judging moved to qwen/qwen3.6-27b to stay distinct from
  // architecture's gpt-oss-120b (still avoids self-preference) and because
  // llama-3.3-70b-versatile is gone on Groq.
  // 2026-09-16: qwen3.6-27b itself verified DEAD live (model_not_found on a
  // real call; absent from GET /models catalog of 13 ids) — today's
  // provider_usage_log proves it: 21 judging calls fell through to Workers
  // AI and burned 4768 neurons. Moved Groq to qwen/qwen3.8-27b (present in
  // catalog, returns valid {"score": N} JSON with reasoning_effort:"none"
  // verified live). Still a different family from gpt-oss, so the
  // anti-self-preference design holds. qwen3.8 is current-best, not
  // permanent — re-check console.groq.com/docs/models before trusting it.
  // 2026-12-22: the former Workers AI judging fallback was retired on
  // 2026-11-20. Replaced with @cf/qwen/qwen3.8-27b (same family as Groq's
  // judging model, still distinct from architecture's gpt-oss-120b). Live
  // test with max_tokens=700 returned valid {"score": 5} JSON; the Workers
  // AI response is OpenAI-shaped (choices[0].message.content), so
  // workersAIText below accepts both that and the legacy response field.
  judging: { groq: "qwen/qwen3.8-27b", workers_ai: "@cf/qwen/qwen3.8-27b" },
  architecture: { groq: "openai/gpt-oss-120b", workers_ai: "@cf/meta/llama-3.3-70b-instruct-fp8-fast" },
  // No groq candidate, deliberately: spec §14 Tribunal reflection is
  // "non-time-critical," so it always routes straight to the cheaper
  // Workers AI tier rather than spending Groq's daily request caps (those
  // matter more during a live event) on post-event reflection.
  reflect: { workers_ai: "@cf/meta/llama-3.3-70b-instruct-fp8-fast" },
};

// Daily caps from spec §5 (Groq) and §6 (Workers AI, Neuron-derived).
// These are the PUBLISHED caps — replace with measured values from the Week 0
// spike (inference_pool_probe.js) once you have them; don't ship on estimates.
//
// 2026-08-25: groq caps updated for currently-available ids (see TASK_MODELS
// above). Legacy llama caps retained for history; inactive models simply never
// hit their cap because TASK_MODELS no longer points at them.
// 2026-09-16: dead-model caps REMOVED, not retained — DAILY_CAPS drives the
// public /headroom dashboard, and phantom tiers with full headroom mislead.
// llama-3.1-8b-instant + llama-3.3-70b-versatile (decommissioned 2026-08-16,
// model_not_found verified live) and qwen3.6-27b (same fate) are gone;
// qwen3.8-27b takes the 1000 RPD slot (same 30/1K/8K/200K free tier).
export const DAILY_CAPS: Record<string, number> = {
  "groq:groq/compound-mini": 14400,
  "groq:qwen/qwen3.8-27b": 1000,
  "groq:openai/gpt-oss-120b": 1000,
  "groq:openai/gpt-oss-20b": 1000,
  // 8500 was an unmeasured conservative guess below spec §6's published
  // 10,000/day. Found live (2026-07-26, Week 7 closed beta): the app's own
  // tracked usage hit 8802 (over its own cap) while a direct real call
  // against Cloudflare's account still succeeded fine -- the app was
  // blocking well before the real account-side limit, not because of it.
  // 9500 keeps a real safety margin below the actual published ceiling
  // instead of an arbitrary one below an arbitrary one.
  // 2026-12-22: the Workers AI pool is shared across models (no per-model
  // entries). Live calls measured ~63.0 neurons for a judging
  // @cf/qwen/qwen3.8-27b call (max_tokens 700) and ~8.6 neurons for a short
  // @cf/qwen/qwen2.5-coder-32b-instruct call, both within this shared pool;
  // the 9500 cap stays unchanged.
  "workers_ai": 9500,
};

function todayUTC(): string {
  return new Date().toISOString().slice(0, 10);
}

// Exported so index.ts's public embed-costing routes (/archive/query,
// /agents/:id?recall=) can fail fast against the same shared cap instead of
// spending the event engine's Neurons budget on unauthenticated queries.
export async function unitsUsedToday(env: Env, provider: string, modelId?: string): Promise<number> {
  const row = await env.DB.prepare(
    `SELECT COALESCE(SUM(units_used), 0) as used FROM provider_usage_log
     WHERE day = ? AND provider = ? AND (? IS NULL OR model_id = ?)`
  ).bind(todayUTC(), provider, provider === "groq" ? modelId : null, modelId ?? null).first<{ used: number }>();
  return row?.used ?? 0;
}

// taskType is `TaskType | "embed"`, not just TaskType — agents/memory.ts's
// embed() calls env.AI.run() directly (bypassing routeInference/TASK_MODELS
// entirely, since embedding isn't a chat-completion task) but still needs to
// record its real cost against the same provider_usage_log/DAILY_CAPS
// accounting everything else uses (P1-4, docs/INVESTIGATION_2026-07-28.md).
export async function recordUsage(env: Env, provider: string, modelId: string, taskType: TaskType | "embed", units: number) {
  await env.DB.prepare(
    `INSERT INTO provider_usage_log (day, provider, model_id, task_type, units_used, timestamp)
     VALUES (?, ?, ?, ?, ?, datetime('now'))`
  ).bind(todayUTC(), provider, modelId, taskType, units).run();
}

async function tryGroq(env: Env, model: string, req: InferenceRequest): Promise<string | null> {
  const capKey = `groq:${model}`;
  const used = await unitsUsedToday(env, "groq", model);
  if (used >= (DAILY_CAPS[capKey] ?? Infinity)) return null; // tier exhausted, fall through

  // reasoning_effort: "low" for gpt-oss models only — documented Groq
  // parameter (console.groq.com/docs/reasoning) that reduces how much
  // hidden <think> reasoning these models spend before their visible
  // answer. Attacks the actual cause of the truncation bug fixed today
  // (max_tokens bumped to 700 across judges/scoring.ts + calibration.ts)
  // rather than just widening the budget around it — found via live
  // research (2026-07-22 code review), not yet re-tuned down since the 700
  // budget is proven-working and this is additional headroom, not a
  // replacement for it. Not sent for non-gpt-oss models (llama-3.x) since
  // they don't support it and an unrecognized param risks a hard API error.
// 2026-08-25: qwen/qwen3.6-27b is also a reasoning model (qwen3 docs) but
// with a different param value — needs "none" to disable hidden reasoning
// that otherwise burns the 700-token budget on <think> and never reaches
// the visible JSON (verified live: 3223-char think, no JSON, vs 284-char
// valid JSON with reasoning_effort:"none"). Applies to qwen3.8-27b too
// (verified live 2026-09-16: valid {"score": 9} with "none").
  const isReasoningModel = model.includes("gpt-oss");
  const isQwen = model.includes("qwen");
  // Split randomly across 2 Groq accounts when the second is configured —
  // added live (2026-07-26, Week 7 closed beta) after individual judge
  // calls intermittently failed under concurrent load (7 judges' calls
  // fired together per scoreTarget) despite the daily cap having plenty of
  // headroom, pointing at a single account's per-minute rate limit rather
  // than daily exhaustion. Same account, same daily cap tracking below —
  // this spreads request-rate pressure, not daily budget.
  const apiKey = env.GROQ_API_KEY_2 && Math.random() < 0.5 ? env.GROQ_API_KEY_2 : env.GROQ_API_KEY;
  const res = await fetch("https://api.groq.com/openai/v1/chat/completions", {
    method: "POST",
    headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      model, messages: [{ role: "user", content: req.prompt }], max_completion_tokens: req.max_tokens ?? 500,
      ...(isReasoningModel ? { reasoning_effort: "low" } : isQwen ? { reasoning_effort: "none" } : {}),
    }),
  });
  if (!res.ok) return null; // real code should distinguish rate-limit (retry next tier) from hard error (log + alert)

  const data: any = await res.json();
  await recordUsage(env, "groq", model, req.task_type, 1); // Groq's cap is request-based, not token-based
  const content = data.choices?.[0]?.message?.content;
  // typeof-check, not just a truthiness/?? check: found live (2026-07-22,
  // Week 5 judging) that Groq's response for at least one reasoning model
  // (gpt-oss-120b) can come back with `content` as something other than a
  // plain string under conditions never pinned down exactly — every
  // downstream consumer assumed InferenceRequest's `text: string` contract
  // held and crashed on `.slice`/`.replace` when it didn't. Validating here,
  // at the API boundary, means the rest of the codebase can keep trusting
  // the type instead of every call site defensively re-checking it.
  return typeof content === "string" ? content : null;
}

/**
 * Extract visible text from a Workers AI result. Legacy models return
 * `{ response: string }`; @cf/qwen/qwen3.8-27b returns OpenAI-compatible
 * `{ choices: [{ message: { content: string, reasoning?: string } }] }`.
 * Never use `reasoning` as the answer.
 */
export function workersAIText(result: any): string | null {
  if (typeof result?.response === "string") return result.response;
  const content = result?.choices?.[0]?.message?.content;
  return typeof content === "string" ? content : null;
}

/**
 * @cf/qwen/qwen3.8-27b defaults to reasoning_effort "xhigh", which can spend a
 * small max_tokens budget entirely on hidden reasoning and return no visible
 * answer. "low" is the lowest value its model page documents.
 */
export function workersReasoningOptions(model: string): { reasoning_effort?: "low" } {
  return model === "@cf/qwen/qwen3.8-27b" ? { reasoning_effort: "low" } : {};
}

async function tryWorkersAI(env: Env, model: string, req: InferenceRequest): Promise<string | null> {
  const used = await unitsUsedToday(env, "workers_ai");
  if (used >= DAILY_CAPS["workers_ai"]) return null;

  // max_tokens was missing here entirely until found live (2026-07-28,
  // docs/INVESTIGATION_2026-07-28.md P0-1): Workers AI silently defaults to
  // 256 completion tokens when it's omitted, regardless of what a caller
  // passed as req.max_tokens (that value only ever reached tryGroq above).
  // Confirmed directly against the real API: a reasoning-model judging
  // prompt with no max_tokens burned all 256 tokens on hidden <think>
  // reasoning and never reached the visible JSON answer; the identical
  // request with max_tokens:700 completed the reasoning and returned valid
  // JSON. This affected every task type's Workers AI fallback tier, not
  // just judging — callers' max_tokens (e.g. judges/scoring.ts and
  // calibration.ts's 700) is now actually honored on this path too.
  const result: any = await env.AI.run(model as any, {
    messages: [{ role: "user", content: req.prompt }],
    max_tokens: req.max_tokens ?? 500,
    ...workersReasoningOptions(model),
  });
  // env.AI.run()'s response carries the real per-call cost in result.usage.neurons
  // (confirmed 2026-07-21 against the raw HTTP API: a 94-token exchange on
  // llama-3.3-70b-instruct-fp8-fast cost ~9.99 neurons). Use it directly
  // instead of a flat guess — request sizes vary enough (see Week 0 probe
  // results: 94-345 tokens across task types) that a single constant would
  // always be wrong in one direction.
  // Round up (not just round) so summing many calls never under-counts
  // against DAILY_CAPS — units_used is INTEGER, the raw value isn't.
  const neurons = Math.ceil(result?.usage?.neurons ?? 300); // fallback only if the field is ever absent
  await recordUsage(env, "workers_ai", model, req.task_type, neurons);
  // Visible-text typeof check, same reasoning as tryGroq's content
  // validation above. Accept both the legacy `response` field and the
  // OpenAI-compatible choices[0].message.content shape; never use the
  // hidden `reasoning` field as the answer.
  return workersAIText(result);
}

/**
 * Routes an inference request through Groq -> Workers AI, per spec §6.
 * Returns null (rather than throwing) if both are exhausted or fail — caller
 * decides whether to queue.
 */
export async function routeInference(env: Env, req: InferenceRequest): Promise<{ text: string; provider: string; model: string } | null> {
  const candidates = TASK_MODELS[req.task_type];
  if (!candidates) throw new Error(`Unknown task_type: ${req.task_type}`);

  // pinned_provider set: only try that one tier, don't fall through to the
  // other even if it fails — a caller pinning a provider wants a clean
  // retry-later on the SAME model, not a silent swap to the other one.
  const tryOrder: Array<"groq" | "workers_ai"> = req.pinned_provider ? [req.pinned_provider] : ["groq", "workers_ai"];

  for (const provider of tryOrder) {
    const model = candidates[provider];
    if (!model) continue;
    const text = provider === "groq" ? await tryGroq(env, model, req) : await tryWorkersAI(env, model, req);
    if (text) return { text, provider, model };
  }
  return null; // caller should queue the request, not fail the user's turn
}
