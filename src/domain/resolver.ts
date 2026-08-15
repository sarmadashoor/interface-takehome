/**
 * Target resolution.
 *
 * Empirical basis (spike-ax §4.3): Dolibarr wraps <select> in select2, and the
 * resulting combobox's accessible NAME is its CURRENTLY SELECTED VALUE
 * ("crabe", "Euros (€)", "Account for cash") rather than its field label. A
 * locator keyed on that name self-invalidates the moment the field is filled —
 * strictly worse than a missing name, because it looks like it works.
 *
 * Hence SignalStability is machine-readable and the downweight is applied
 * REGARDLESS OF FAMILY: an ax_role_name signal marked value_derived is
 * downweighted exactly as hard as a coordinates signal marked positional. The
 * family says where the signal came from; the stability says whether it will
 * still be true in one second.
 *
 * The resolver REFUSES below the Target's minConfidence rather than picking the
 * best of a bad set. minConfidence is per-Target by design: a checkpoint on an
 * unambiguous URL and a click on an ambiguous table row should not share a
 * threshold.
 */
import type { Signal, SignalFamily, SignalStability, SignalValue, Target } from "./schema";
import type { FamilyWeights, ObservedElement, Observation } from "./ports";

/**
 * Multipliers applied to a candidate's stored confidence.
 *
 * SEAM: stability weights live HERE because stability is a property of the
 * signal's relationship to the page, not of the adapter. FAMILY weights live in
 * the ADAPTER (Surface.profile.familyWeights) because how much a family is
 * worth is entirely app- and adapter-specific. The resolver applies both and
 * knows nothing about Playwright, the DOM, or accessibility trees.
 */
export const STABILITY_WEIGHT: Record<SignalStability, number> = {
  stable: 1.0,
  value_derived: 0.3,
  positional: 0.2,
};

/** All families equal. Used when no adapter profile is supplied (unit tests). */
export const NEUTRAL_FAMILY_WEIGHTS: FamilyWeights = {
  dom_id: 1,
  dom_name: 1,
  ax_role_name: 1,
  label_proximity: 1,
  structural_path: 1,
  coordinates: 1,
};

export function isDownweighted(stability: SignalStability): boolean {
  return stability === "value_derived" || stability === "positional";
}

/**
 * Stored confidence adjusted for (a) how long the signal will remain true and
 * (b) how much this adapter says the family is worth on this surface.
 */
export function effectiveConfidence(
  signal: Signal,
  familyWeights: FamilyWeights = NEUTRAL_FAMILY_WEIGHTS,
): number {
  const fam = familyWeights[signal.family as SignalFamily] ?? 1;
  return signal.confidence * STABILITY_WEIGHT[signal.stability] * fam;
}

/**
 * Do a stored candidate and a perceived signal refer to the same thing?
 * Compares SignalValues only — family + payload. The candidate's id,
 * confidence, stability and note play no part in matching, which is exactly
 * why an adapter never needs to invent them.
 */
export function signalsMatch(candidate: SignalValue, observed: SignalValue): boolean {
  if (candidate.family !== observed.family) return false;
  switch (candidate.family) {
    case "dom_id":
    case "dom_name":
      return candidate.value === (observed as Extract<SignalValue, { family: "dom_id" }>).value;
    case "ax_role_name": {
      const o = observed as Extract<SignalValue, { family: "ax_role_name" }>;
      return candidate.role === o.role && candidate.name === o.name;
    }
    case "label_proximity":
      return (
        candidate.labelText ===
        (observed as Extract<SignalValue, { family: "label_proximity" }>).labelText
      );
    case "structural_path":
      return candidate.path === (observed as Extract<SignalValue, { family: "structural_path" }>).path;
    case "coordinates": {
      const o = observed as Extract<SignalValue, { family: "coordinates" }>;
      // Coordinates are positional by definition; allow a small tolerance.
      return Math.abs(candidate.x - o.x) <= 2 && Math.abs(candidate.y - o.y) <= 2;
    }
  }
}

export interface ScoredElement {
  element: ObservedElement;
  score: number;
  /** Distinct candidate families that matched — drives require_consensus. */
  matchedFamilies: SignalFamily[];
  matched: Signal[];
}

export type ResolutionRefusalReason =
  | "no_candidates_matched"
  | "below_min_confidence"
  | "no_consensus"
  | "ambiguous_tie";

/**
 * AMBIGUITY IS HUMAN-RESOLVABLE; ABSENCE IS A DRIFT BUG.
 *
 * The resolver's two failure modes are semantically opposite and must land in
 * different ReplayResult arms:
 *
 *   drift     — nothing matched any candidate. Real evidence the UI changed.
 *               A human taking over cannot fix it; RE-RECORDING can. Escalating
 *               would page an operator for a problem they have no way to solve.
 *               → ReplayResult "failure"
 *
 *   ambiguity — something matched, but we declined to commit (too low, no
 *               consensus, a tie). "We could not tell" is exactly what the
 *               escalated arm is for; a human resolves it in seconds.
 *               → ReplayResult "escalated"
 */
export type RefusalDisposition = "drift" | "ambiguity";

export function dispositionOf(reason: ResolutionRefusalReason): RefusalDisposition {
  return reason === "no_candidates_matched" ? "drift" : "ambiguity";
}

export type Resolution =
  | { ok: true; element: ObservedElement; score: number; matchedFamilies: SignalFamily[] }
  | {
      ok: false;
      reason: ResolutionRefusalReason;
      /** Best score seen, so the refusal is reviewable. */
      bestScore: number;
      minConfidence: number;
      /** How many elements matched at all. */
      considered: number;
    };

/**
 * Score every observed element against the Target's stored candidates.
 * Score = max effective confidence across matching candidates. Max, not sum:
 * summing would let three weak positional signals outvote one stable id.
 */
export function scoreElements(
  target: Target,
  observation: Observation,
  familyWeights: FamilyWeights = NEUTRAL_FAMILY_WEIGHTS,
): ScoredElement[] {
  const scored: ScoredElement[] = [];
  for (const element of observation.elements) {
    const matched: Signal[] = [];
    const families = new Set<SignalFamily>();
    for (const candidate of target.candidates) {
      for (const observed of element.signals) {
        if (signalsMatch(candidate, observed)) {
          matched.push(candidate);
          families.add(candidate.family);
          break;
        }
      }
    }
    if (matched.length === 0) continue;
    const score = Math.max(...matched.map((m) => effectiveConfidence(m, familyWeights)));
    scored.push({ element, score, matchedFamilies: [...families], matched });
  }
  // Ordered by score, then by CORROBORATION.
  //
  // `score` is the max over matched signals, deliberately — a strong signal is
  // not made stronger by a weak one agreeing with it, and summing would let two
  // positional paths out-score one server-rendered id. But max alone means an
  // element matching TWO families ties exactly with one matching a single
  // family, which throws away the only evidence that distinguishes them.
  //
  // Live consequence, on the real customer card: the label heuristic reads the
  // enclosing row's first cell, so the value `<td>` AND its parent `<tr>` both
  // carry `label_proximity: "Customer Code"`. The td also matches the stored
  // structural_path; the tr does not. Under max-only they scored identically
  // and the resolver refused `ambiguous_tie` — on a page where exactly one
  // element was corroborated twice.
  return scored.sort((a, b) => b.score - a.score || b.matchedFamilies.length - a.matchedFamilies.length);
}

export function resolveTarget(
  target: Target,
  observation: Observation,
  familyWeights: FamilyWeights = NEUTRAL_FAMILY_WEIGHTS,
): Resolution {
  const scored = scoreElements(target, observation, familyWeights);

  if (scored.length === 0) {
    return {
      ok: false,
      reason: "no_candidates_matched",
      bestScore: 0,
      minConfidence: target.minConfidence,
      considered: 0,
    };
  }

  const best = scored[0]!;

  if (target.resolution === "require_consensus") {
    // Consensus means >= 2 DISTINCT families agreeing on the same element.
    // Distinct families matter: two positional signals agreeing is not
    // corroboration, it is the same fragile evidence counted twice.
    if (best.matchedFamilies.length < 2) {
      return {
        ok: false,
        reason: "no_consensus",
        bestScore: best.score,
        minConfidence: target.minConfidence,
        considered: scored.length,
      };
    }
  }

  // REFUSE rather than pick. This is the point of the whole module.
  if (best.score < target.minConfidence) {
    return {
      ok: false,
      reason: "below_min_confidence",
      bestScore: best.score,
      minConfidence: target.minConfidence,
      considered: scored.length,
    };
  }

  // A tie at the top is ambiguity, not a decision. Refuse.
  //
  // "Tie" now means equal score AND equally corroborated. An element matched by
  // two independent families beats one matched by a single family at the same
  // score — that is not a coin flip, it is more evidence. Refusing there would
  // escalate to a human whose entire job would be to notice the corroboration
  // the resolver already had in hand.
  const runnerUp = scored[1];
  if (
    runnerUp !== undefined &&
    runnerUp.score === best.score &&
    runnerUp.matchedFamilies.length === best.matchedFamilies.length
  ) {
    return {
      ok: false,
      reason: "ambiguous_tie",
      bestScore: best.score,
      minConfidence: target.minConfidence,
      considered: scored.length,
    };
  }

  return {
    ok: true,
    element: best.element,
    score: best.score,
    matchedFamilies: best.matchedFamilies,
  };
}

/**
 * Resolve a target to the SET of elements that satisfy it, rather than picking
 * one. `count_at_least` and `count_equals` are built on this.
 *
 * Counting rows was never a perception problem — perceive() already returns
 * every element with its signals. It was inexpressible only because resolution
 * was single-address. Same threshold and the same consensus rule as
 * resolveTarget, applied per element; the only thing that changes is that a
 * population is returned instead of a winner, so `ambiguous_tie` has no meaning
 * here (a tie is two matches, which is exactly what a count wants).
 */
export function resolveAll(
  target: Target,
  observation: Observation,
  familyWeights: FamilyWeights = NEUTRAL_FAMILY_WEIGHTS,
): ScoredElement[] {
  return scoreElements(target, observation, familyWeights).filter((s) => {
    if (s.score < target.minConfidence) return false;
    if (target.resolution === "require_consensus" && s.matchedFamilies.length < 2) return false;
    return true;
  });
}

/** How many elements a target matches at or above its threshold. */
export function countAtOrAbove(
  target: Target,
  observation: Observation,
  familyWeights: FamilyWeights = NEUTRAL_FAMILY_WEIGHTS,
): number {
  return resolveAll(target, observation, familyWeights).length;
}
