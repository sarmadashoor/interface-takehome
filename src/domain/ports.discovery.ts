/**
 * Planner port — DISCOVERY ONLY.
 *
 * This file is deliberately isolated. `.dependency-cruiser.cjs` forbids
 * src/domain/replay/** from importing it, so "no LLM in the replay decision
 * loop" is enforced by the build rather than by convention. If someone adds
 * `import { Planner } from "../ports.discovery"` to the executor, `npm run
 * lint` fails.
 *
 * It is imported by src/domain/discovery/** and by the planner adapters, and by
 * nothing under src/domain/replay/**.
 */
import type { Action } from "./schema";
import type { Observation } from "./ports";

export interface PlannerGoal {
  capabilityId: string;
  description: string;
  inputs: Record<string, unknown>;
}

export interface PlannerHistoryEntry {
  action: Action;
  handle?: string;
  observedUrl: string;
  ok: boolean;
  rationale: string;
}

/**
 * A proposal, not a command.
 *
 * The planner picks an element by the OPAQUE HANDLE it was shown in the
 * Observation — it does not author a Target. Targets carry ids, confidences and
 * stability classifications, which are compiler judgements the planner has no
 * basis to make; letting a model emit one would put unvetted scoring into the
 * artifact. The compiler mints the Target afterwards from what was actually
 * observed at the handle.
 */
export interface PlannerProposal {
  action: Action;
  /** Handle from the observation the planner was shown. Omitted for navigate. */
  handle?: string;
  /** Why. Recorded in evidence and folded into the compiled step's `intent`. */
  rationale: string;
  /** The planner believes the goal is met and no further action is needed. */
  done?: boolean;
}

/**
 * The model hit its output ceiling before emitting an answer.
 *
 * This is NOT a dead end and must never be recorded as one. A dead end means
 * the application offered no way forward; a truncation means our harness gave
 * the model too small a budget and threw away whatever it was about to say. One
 * is a finding about the app, the other is a bug in us — conflating them files
 * a harness defect as a discovery result.
 */
export class PlannerTruncatedError extends Error {
  readonly kind = "planner_truncated" as const;
  constructor(
    readonly maxTokens: number,
    readonly outputTokens: number,
    readonly model: string,
  ) {
    super(
      `planner output truncated: stop_reason=max_tokens after ${outputTokens} output tokens ` +
        `against a max_tokens of ${maxTokens} (model ${model}). On this model thinking is ON BY ` +
        `DEFAULT and max_tokens caps thinking + visible text TOGETHER, so the budget was spent ` +
        `before any text block was produced. Raise max_tokens; do not disable thinking.`,
    );
    this.name = "PlannerTruncatedError";
  }
}

export interface Planner {
  propose(
    goal: PlannerGoal,
    observation: Observation,
    history: PlannerHistoryEntry[],
  ): Promise<PlannerProposal>;
}
