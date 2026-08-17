/**
 * Assertion evaluation.
 *
 * FRICTION, recorded rather than smoothed over (see NOTES.md §2):
 * Assertion reuses Target, so four of the five assertion kinds inherit the
 * resolver's REFUSE behaviour. That produces a third verdict that a boolean
 * assertion language does not have room for:
 *
 *   pass         — the assertion is true
 *   fail         — the assertion is false
 *   inconclusive — we could not look hard enough to say
 *
 * `element_absent` is where this bites hardest. If the resolver refuses because
 * every candidate scored below minConfidence, "I could not find it" and "it is
 * not there" are the SAME observation, and they must not be the same verdict.
 * Collapsing them inverts the logic: LOWER confidence would make absence checks
 * pass MORE often, so a sloppier target would look more correct. So only a total
 * non-match satisfies an absence check; a confidence refusal is `inconclusive`.
 *
 * Each non-pass verdict caused by a refusal carries a `disposition` that decides
 * its ReplayResult arm — "drift" → failure, "ambiguity" → escalated. See
 * resolver.dispositionOf for the reasoning.
 */
import type { Assertion, Target } from "./schema";
import type { FamilyWeights, Observation } from "./ports";
import {
  NEUTRAL_FAMILY_WEIGHTS,
  countAtOrAbove,
  dispositionOf,
  resolveTarget,
  type RefusalDisposition,
  type Resolution,
} from "./resolver";

export type Verdict = "pass" | "fail" | "inconclusive";

export interface AssertionEvaluation {
  verdict: Verdict;
  /** Human-readable, for ReplayResult.expected / .observed. Never a value. */
  expected: string;
  observed: string;
  /** Present when the assertion had to resolve a target. */
  resolution?: Resolution;
  /** Set on a non-pass verdict caused by a resolver refusal. Decides the arm:
   *  "drift" → failure, "ambiguity" → escalated. See resolver.dispositionOf. */
  disposition?: RefusalDisposition;
}

/**
 * Path pattern language, deliberately tiny:
 *   `:name` matches one path/query segment ([^/?&#]+)
 *   everything else is literal
 * `card.php?facid=:id` therefore matches `/compta/facture/card.php?facid=460`
 * as a substring. Substring, not full match: entryPath is relative and the base
 * URL is config, never baked into the artifact (AppIdentity.entryPath).
 */
export function pathPatternToRegExp(pattern: string): RegExp {
  const escaped = pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const withParams = escaped.replace(/:([A-Za-z_][A-Za-z0-9_]*)/g, "[^/?&#]+");
  return new RegExp(withParams);
}

export function pathMatches(url: string, pattern: string): boolean {
  return pathPatternToRegExp(pattern).test(url);
}

/** Same guard as `safeRegExp`, for the path pattern language. The escaping in
 *  `pathPatternToRegExp` makes a throw unlikely rather than impossible, and
 *  "unlikely" is not the standard the rest of this file holds to. */
function safePathMatches(url: string, pattern: string): boolean | { error: string } {
  try {
    return pathPatternToRegExp(pattern).test(url);
  } catch (e) {
    return { error: `path pattern ${JSON.stringify(pattern)} did not compile: ${String((e as Error).message)}` };
  }
}

function describeTarget(t: Target): string {
  return `${t.description} (minConfidence ${t.minConfidence}, ${t.resolution})`;
}

/**
 * Compile a pattern without throwing.
 *
 * `new RegExp` on an artifact-supplied string threw a SyntaxError straight out
 * of `evaluateAssertion`, through `evaluateAll`, and out of the executor — whose
 * catch handles `Refusal` and nothing else. A malformed pattern therefore
 * crashed the run: no ReplayResult, no `run_finished`, no diagnostics.
 * `integrity.ts` now rejects uncompilable patterns at authoring time, but replay
 * only WARNS on integrity errors by design — replaying a known-bad artifact and
 * watching it fail is the evidence a reviewer wants — so the evaluation path has
 * to hold its own.
 *
 * A bad pattern is an ARTIFACT defect, so it fails rather than escalating: an
 * operator handed the session cannot fix a regular expression, which is the same
 * argument `dispositionOf` makes about drift.
 */
function safeRegExp(pattern: string): RegExp | { error: string } {
  try {
    return new RegExp(pattern);
  } catch (e) {
    return { error: `pattern ${JSON.stringify(pattern)} is not a valid regular expression: ${String((e as Error).message)}` };
  }
}

function refusalObserved(r: Extract<Resolution, { ok: false }>): string {
  return `resolver refused: ${r.reason} (best ${r.bestScore.toFixed(3)} < min ${r.minConfidence}, ${r.considered} considered)`;
}

export function evaluateAssertion(
  assertion: Assertion,
  observation: Observation,
  familyWeights: FamilyWeights = NEUTRAL_FAMILY_WEIGHTS,
): AssertionEvaluation {
  switch (assertion.kind) {
    case "path_matches": {
      const ok = safePathMatches(observation.url, assertion.pattern);
      if (typeof ok !== "boolean") {
        return {
          verdict: "fail",
          expected: `path matches ${assertion.pattern}`,
          observed: ok.error,
        };
      }
      return {
        verdict: ok ? "pass" : "fail",
        expected: `path matches ${assertion.pattern}`,
        observed: observation.url,
      };
    }

    case "element_present": {
      const r = resolveTarget(assertion.target, observation, familyWeights);
      if (r.ok) {
        return {
          verdict: "pass",
          expected: `present: ${describeTarget(assertion.target)}`,
          observed: `resolved handle ${r.element.handle} @ score ${r.score.toFixed(3)}`,
          resolution: r,
        };
      }
      // A confidence refusal is NOT a failure: we did not establish absence, we
      // declined to guess. Distinguishing these is the whole point.
      return {
        verdict: r.reason === "no_candidates_matched" ? "fail" : "inconclusive",
        expected: `present: ${describeTarget(assertion.target)}`,
        observed: r.reason === "no_candidates_matched" ? "no element matched any candidate" : refusalObserved(r),
        resolution: r,
        disposition: dispositionOf(r.reason),
      };
    }

    case "element_absent": {
      const r = resolveTarget(assertion.target, observation, familyWeights);
      if (r.ok) {
        return {
          verdict: "fail",
          expected: `absent: ${describeTarget(assertion.target)}`,
          observed: `element present (handle ${r.element.handle}, score ${r.score.toFixed(3)})`,
          resolution: r,
        };
      }
      // Only a total non-match is real evidence of absence. Any confidence-based
      // refusal is inconclusive — see the module header.
      if (r.reason === "no_candidates_matched") {
        return {
          verdict: "pass",
          expected: `absent: ${describeTarget(assertion.target)}`,
          observed: "no element matched any candidate",
          resolution: r,
        };
      }
      return {
        verdict: "inconclusive",
        expected: `absent: ${describeTarget(assertion.target)}`,
        observed: `${refusalObserved(r)} — cannot distinguish "absent" from "not confidently found"`,
        resolution: r,
        disposition: dispositionOf(r.reason),
      };
    }

    case "text_matches": {
      const r = resolveTarget(assertion.target, observation, familyWeights);
      if (!r.ok) {
        return {
          verdict: r.reason === "no_candidates_matched" ? "fail" : "inconclusive",
          expected: `text ~ /${assertion.pattern}/ at ${describeTarget(assertion.target)}`,
          observed:
            r.reason === "no_candidates_matched"
              ? "no element matched any candidate"
              : refusalObserved(r),
          resolution: r,
          disposition: dispositionOf(r.reason),
        };
      }
      const text = r.element.text;
      if (text === undefined) {
        // Element found, value absent. This is exactly the open question in
        // NOTES.md §1 in its assertion form; here it is inconclusive, which
        // keeps the decision at the executor rather than pre-empting it.
        return {
          verdict: "inconclusive",
          expected: `text ~ /${assertion.pattern}/ at ${describeTarget(assertion.target)}`,
          observed: "element resolved but surface supplied no text",
          resolution: r,
          disposition: "ambiguity",
        };
      }
      const re = safeRegExp(assertion.pattern);
      if ("error" in re) {
        return {
          verdict: "fail",
          expected: `text ~ /${assertion.pattern}/ at ${describeTarget(assertion.target)}`,
          observed: re.error,
          resolution: r,
        };
      }
      const ok = re.test(text);
      return {
        verdict: ok ? "pass" : "fail",
        expected: `text ~ /${assertion.pattern}/ at ${describeTarget(assertion.target)}`,
        // The matched text is domain content, not a declared param; it is only
        // ever placed into ReplayResult.observed, never into an evidence field.
        observed: ok ? "matched" : "did not match",
        resolution: r,
      };
    }

    case "count_at_least": {
      const n = countAtOrAbove(assertion.target, observation, familyWeights);
      return {
        verdict: n >= assertion.n ? "pass" : "fail",
        expected: `at least ${assertion.n} of ${describeTarget(assertion.target)}`,
        observed: `${n} matched at or above threshold`,
      };
    }

    case "count_equals": {
      // Strictly stronger than count_at_least, and the difference matters: a
      // duplicated invoice line satisfies at_least(1) exactly as well as one
      // line does, so the checkpoint meant to catch a double-submit would not.
      const n = countAtOrAbove(assertion.target, observation, familyWeights);
      return {
        verdict: n === assertion.n ? "pass" : "fail",
        expected: `exactly ${assertion.n} of ${describeTarget(assertion.target)}`,
        observed: `${n} matched at or above threshold`,
      };
    }
  }
}

/** Evaluate a list; the worst verdict wins (fail > inconclusive > pass). */
export function evaluateAll(
  assertions: Assertion[],
  observation: Observation,
  familyWeights: FamilyWeights = NEUTRAL_FAMILY_WEIGHTS,
): { verdict: Verdict; evaluations: AssertionEvaluation[]; firstProblem?: AssertionEvaluation } {
  const evaluations = assertions.map((a) => evaluateAssertion(a, observation, familyWeights));
  const failed = evaluations.find((e) => e.verdict === "fail");
  if (failed) return { verdict: "fail", evaluations, firstProblem: failed };
  const inconclusive = evaluations.find((e) => e.verdict === "inconclusive");
  if (inconclusive) return { verdict: "inconclusive", evaluations, firstProblem: inconclusive };
  return { verdict: "pass", evaluations };
}
