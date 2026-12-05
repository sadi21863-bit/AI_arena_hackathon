/**
 * Verification-report policy (2026-12-05).
 *
 * The harness writes VERIFICATION_HARNESS.md every turn. The agent writes
 * VERIFICATION_REPORT.md as its own self-assessment. They are deliberately
 * separate files: an agent READY must never stand in for the harness verdict,
 * and an old harness READY must never survive a later failing turn.
 *
 * Historical repos predate VERIFICATION_HARNESS.md; for those only, the audit
 * falls back to the agent report. A repo that HAS a harness report never falls
 * back, even when that report is unreadable — the absence of a harness verdict
 * must stay visible rather than silently becoming the agent's READY.
 */

export const HARNESS_REPORT = "VERIFICATION_HARNESS.md";
export const AGENT_REPORT = "VERIFICATION_REPORT.md";

/**
 * Parse the fixed `## Verdict` line. The same format is used by the workflow,
 * so the audit and the harness cannot drift on what "READY" means.
 *
 * @param {unknown} content
 * @returns {"READY" | "NOT READY" | "UNVERIFIED" | null}
 */
export function parseVerdict(content) {
  if (typeof content !== "string") return null;
  const match = content.match(
    /(?:^|\n)\s*(?:#+\s*)?\*{0,2}Verdict\*{0,2}\s*:?\s*\*{0,2}\s*(READY|NOT READY|UNVERIFIED)/i,
  );
  return match ? match[1].toUpperCase() : null;
}

/**
 * Choose the authoritative report.
 *
 * `harnessContent` is a string whenever the harness report was found,
 * including `""` for an unreadable/failed fetch. That sentinel is what
 * prevents a stale agent READY from winning when the harness report exists
 * but is broken. The harness report is normally read from the `arena-harness`
 * side branch, so this function does not depend on the product branch's tree.
 *
 * @param {{ harnessContent?: string | null, agentContent?: string | null }} input
 * @returns {{ path: string | null, source: "harness" | "agent" | null, content: string | null, verdict: "READY" | "NOT READY" | "UNVERIFIED" | null }}
 */
export function chooseVerificationReport({ harnessContent = null, agentContent = null } = {}) {
  if (typeof harnessContent === "string") {
    return {
      path: HARNESS_REPORT,
      source: "harness",
      content: harnessContent,
      verdict: parseVerdict(harnessContent),
    };
  }
  if (typeof agentContent === "string") {
    return {
      path: AGENT_REPORT,
      source: "agent",
      content: agentContent,
      verdict: parseVerdict(agentContent),
    };
  }
  return { path: null, source: null, content: null, verdict: null };
}
