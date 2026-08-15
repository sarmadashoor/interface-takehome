/**
 * Deterministic implementation of the Planner port.
 *
 * WHY THIS EXISTS: `ANTHROPIC_API_KEY` is not set in this environment, so
 * `AnthropicPlanner` could not be exercised. Everything else in the vertical
 * slice — the loop, the zod boundary, the chokepoint, the transcript, the
 * compiler, the evidence — is genuinely exercised end to end against live
 * Dolibarr; only the source of the proposals differs. Swapping the planner is a
 * one-line change at the call site because both sit behind the same port.
 *
 * It is deliberately NOT a recording of a known-good handle sequence: handles
 * are regenerated on every observation, so each step names its element by a
 * PREDICATE over observed signals and resolves it against the live page. If the
 * page differs from what the script expects, the step fails to resolve and the
 * runner records a dead end — exactly as a model's hallucinated handle would.
 */
import type { Action } from "../../domain/schema";
import type { Observation, ObservedElement } from "../../domain/ports";
import type {
  Planner,
  PlannerGoal,
  PlannerHistoryEntry,
  PlannerProposal,
} from "../../domain/ports.discovery";

/** How to locate an element in the CURRENT observation. */
export interface Find {
  domId?: string;
  domName?: string;
  /** Match the sibling-cell label; picks the value cell, not the whole row. */
  labelEquals?: string;
  /** Exact text. `$name` interpolates a goal parameter value. */
  textEquals?: string;
  /** Substring of the element's text. `$name` interpolates too. */
  textContains?: string;
  pathContains?: string;
}

export interface ScriptStep {
  rationale: string;
  action: Action;
  find?: Find;
  /** Skip this step unless the current URL contains this substring. */
  whenUrlContains?: string;
}

export class ScriptedPlanner implements Planner {
  readonly id: string;
  #steps: ScriptStep[];
  #cursor = 0;
  #skipped: number[] = [];
  #paramValues: Record<string, string | number>;

  constructor(id: string, steps: ScriptStep[], paramValues: Record<string, string | number> = {}) {
    this.id = `scripted:${id}`;
    this.#steps = steps;
    this.#paramValues = paramValues;
  }

  async propose(
    _goal: PlannerGoal,
    observation: Observation,
    _history: PlannerHistoryEntry[],
  ): Promise<PlannerProposal> {
    // Skip steps gated on a URL we are not on.
    while (
      this.#cursor < this.#steps.length &&
      this.#steps[this.#cursor]!.whenUrlContains !== undefined &&
      !observation.url.includes(this.#steps[this.#cursor]!.whenUrlContains!)
    ) {
      this.#skipped.push(this.#cursor);
      this.#cursor++;
    }

    if (this.#cursor >= this.#steps.length) {
      if (this.#skipped.length > 0) {
        // Do NOT report the goal met. Steps were skipped because the flow never
        // reached the page they were gated on, which means the goal was not
        // achieved — reporting success here would be the single most misleading
        // thing this planner could do.
        throw new Error(
          `script exhausted with ${this.#skipped.length} step(s) skipped (${this.#skipped.join(", ")}): the flow never reached the pages they were gated on`,
        );
      }
      return { action: { kind: "waitFor" }, rationale: "every scripted step ran; goal complete", done: true };
    }

    const step = this.#steps[this.#cursor]!;
    this.#cursor++;

    const proposal: PlannerProposal = { action: step.action, rationale: step.rationale };
    if (step.find !== undefined) {
      const el = this.#resolve(step.find, observation);
      if (el === undefined) {
        // Same failure shape a model produces when it names an element that is
        // not there. The runner treats it as a dead end.
        throw new Error(
          `script step ${this.#cursor - 1} could not resolve ${JSON.stringify(step.find)} on ${observation.url}`,
        );
      }
      proposal.handle = el.handle;
    }
    return proposal;
  }

  #resolve(find: Find, observation: Observation): ObservedElement | undefined {
    const interp = (v: string | undefined): string | undefined =>
      v?.startsWith("$") ? String(this.#paramValues[v.slice(1)] ?? v) : v;
    const want = interp(find.textEquals);
    const contains = interp(find.textContains);

    const matches = observation.elements.filter((el) => {
      const sig = (family: string) => el.signals.find((s) => s.family === family);
      if (find.domId !== undefined) {
        const s = sig("dom_id");
        if (!s || (s as { value: string }).value !== find.domId) return false;
      }
      if (find.domName !== undefined) {
        const s = sig("dom_name");
        if (!s || (s as { value: string }).value !== find.domName) return false;
      }
      if (find.labelEquals !== undefined) {
        const s = sig("label_proximity");
        if (!s || (s as { labelText: string }).labelText !== find.labelEquals) return false;
        // Reject the enclosing row, whose text is "<label> <value>".
        const t = (el.text ?? "").trim();
        if (t === "" || t.startsWith(find.labelEquals)) return false;
      }
      if (want !== undefined && (el.text ?? "").trim() !== want) return false;
      if (contains !== undefined && !(el.text ?? "").toLowerCase().includes(contains.toLowerCase())) return false;
      if (find.pathContains !== undefined) {
        const s = sig("structural_path");
        if (!s || !(s as { path: string }).path.includes(find.pathContains)) return false;
      }
      return true;
    });

    if (matches.length === 0) return undefined;
    // Prefer the tightest element: on a card page the label matches both the
    // <tr> and the value <td>, and the value cell is the one worth acting on.
    return matches.sort((a, b) => (a.text ?? "").length - (b.text ?? "").length)[0];
  }
}
