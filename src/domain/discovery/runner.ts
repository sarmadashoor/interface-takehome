/**
 * Discovery runner: perceive → propose → policy → act → observe.
 *
 * Deterministic control flow around a non-deterministic planner. The planner
 * proposes; the runner decides whether the proposal is well-formed (zod), whether
 * it is permitted (the shared chokepoint), and whether the loop should continue
 * (four bounded stopping conditions). The planner never touches a Surface.
 *
 * The output is a Transcript. Compiling it into a Capability is a separate
 * module (`compile/`) — the runner records what happened and makes no judgements
 * about confidence, stability, or idempotence.
 */
import type {
  Action,
  OutcomeSpec,
  ParamSpec,
  RiskClass,
  SignalValue,
  ValueRef,
} from "../schema";
import type { ActionResult, Observation, PerceptionSummary, Surface, SurfaceAction } from "../ports";
import type { Planner, PlannerHistoryEntry } from "../ports.discovery";
import { PlannerTruncatedError } from "../ports.discovery";
import type { OwnershipState } from "../ownership";
import { checkDispatchAllowed, type ActionAllowlist } from "../chokepoint";
import type { RunMode } from "../policy";
import { parseProposal } from "./proposal.zod";

export interface DiscoveryGoal {
  id: string;
  capabilityId: string;
  title: string;
  /** Written for the planner, and reused as the capability description. */
  description: string;
  entryPath: string;
  risk: RiskClass;
  /**
   * Values handed to the run. A fill/select whose literal equals one of these is
   * recognised BY THE COMPILER as a typed input parameter — the runner only
   * records what was typed, it does not decide what becomes a parameter.
   */
  parameters: Record<string, { value: string | number; spec: ParamSpec }>;
  outputs: Record<string, ParamSpec>;
  outcomes: OutcomeSpec[];
  maxSteps: number;
  timeoutMs: number;
}

export interface TranscriptEntry {
  iteration: number;
  observedUrl: string;
  observedTitle: string;
  elementsSeen: number;
  /** What the adapter filtered away before the planner ever saw the page.
   *  Recorded per iteration because "the planner never saw the form" is a
   *  conclusion a reviewer must be able to reach from the transcript alone. */
  perception?: PerceptionSummary;
  action: Action;
  rationale: string;
  handle?: string;
  /** Everything the surface reported about the chosen element, verbatim. The
   *  compiler mints Signals from exactly this and nothing else. */
  observedSignals?: SignalValue[];
  observedText?: string;
  dispatched: boolean;
  refusal?: { kind: "ownership" | "policy" | "allowlist"; reason: string };
  result?: ActionResult;
  urlAfter?: string;
  extractedInto?: string;
  extractedOk?: boolean;
}

export type StopReason =
  | "goal_met"
  | "max_steps"
  | "timeout"
  | "dead_end"
  /** The harness gave the model too small an output budget. A defect in us, not
   *  a property of the application — kept distinct from dead_end for that
   *  reason, so a harness bug can never be filed as a discovery finding. */
  | "planner_truncated";

export interface Transcript {
  goalId: string;
  capabilityId: string;
  planner: string;
  startedAt: string;
  finishedAt: string;
  entryPath: string;
  entries: TranscriptEntry[];
  stop: { reason: StopReason; atIteration: number; detail: string };
  finalUrl: string;
  /** Raw planner output, pre-validation, for audit. Never dispatched from. */
  rejectedProposals: { iteration: number; raw: string; issues: string[] }[];
}

export interface DiscoveryDeps {
  /** REQUIRED. The same allowlist replay uses; discovery is not exempt. */
  allowlist: ActionAllowlist;
  surface: Surface;
  planner: Planner;
  /** Identifies the planner in evidence and in Provenance.model. */
  plannerId: string;
  ownership: () => OwnershipState;
  now: () => number;
  mode: RunMode;
  onEvent?: (e: { kind: string; detail: Record<string, unknown> }) => void;
}

const DEAD_END_REPEATS = 3;
const DEAD_END_FAILURES = 3;

export async function runDiscovery(
  goal: DiscoveryGoal,
  deps: DiscoveryDeps,
): Promise<Transcript> {
  const startedAt = deps.now();
  const entries: TranscriptEntry[] = [];
  const rejectedProposals: Transcript["rejectedProposals"] = [];
  const history: PlannerHistoryEntry[] = [];
  const say = (kind: string, detail: Record<string, unknown> = {}) =>
    deps.onEvent?.({ kind, detail });

  let stop: Transcript["stop"] = {
    reason: "max_steps",
    atIteration: goal.maxSteps,
    detail: `reached maxSteps=${goal.maxSteps}`,
  };
  /** A `from: "input"` ref names a parameter; the runner supplies its value.
   *  The planner is never shown the values (see describeParameters). */
  const resolveValue = (ref: ValueRef): string | number =>
    ref.from === "literal" ? ref.value : (goal.parameters[ref.name]?.value ?? ref.name);

  let consecutiveFailures = 0;
  const recentFingerprints: string[] = [];
  let lastUrl = "";

  for (let iteration = 0; iteration < goal.maxSteps; iteration++) {
    if (deps.now() - startedAt > goal.timeoutMs) {
      stop = { reason: "timeout", atIteration: iteration, detail: `exceeded ${goal.timeoutMs}ms` };
      break;
    }

    const observation = await deps.surface.perceive();
    lastUrl = observation.url;

    // ---- propose. The adapter validates at its boundary and throws on
    //      malformed output; a throw is a dead end, not a crash. ----
    let proposal;
    try {
      proposal = await deps.planner.propose(
        { capabilityId: goal.capabilityId, description: goal.description, inputs: describeParameters(goal) },
        observation,
        history,
      );
    } catch (e) {
      const issues = [String((e as Error).message ?? e).slice(0, 400)];
      rejectedProposals.push({ iteration, raw: "(planner threw)", issues });
      stop =
        e instanceof PlannerTruncatedError
          ? { reason: "planner_truncated", atIteration: iteration, detail: issues[0]! }
          : { reason: "dead_end", atIteration: iteration, detail: `planner failed: ${issues[0]}` };
      break;
    }

    // Belt-and-braces: re-validate the shape even though the adapter already
    // did. This is the boundary the type system points at, and it costs nothing.
    const revalidated = parseProposal(proposal);
    if (!revalidated.ok) {
      rejectedProposals.push({ iteration, raw: JSON.stringify(proposal), issues: revalidated.issues });
      stop = { reason: "dead_end", atIteration: iteration, detail: `invalid proposal: ${revalidated.issues.join("; ")}` };
      break;
    }
    const p = revalidated.proposal;
    say("proposed", { iteration, kind: p.action.kind, rationale: p.rationale });

    if (p.done === true) {
      stop = { reason: "goal_met", atIteration: iteration, detail: p.rationale };
      break;
    }

    const chosen = p.handle === undefined ? undefined : observation.elements.find((el) => el.handle === p.handle);
    if (p.handle !== undefined && chosen === undefined) {
      rejectedProposals.push({
        iteration,
        raw: JSON.stringify(proposal),
        issues: [`handle "${p.handle}" is not in the observation`],
      });
      stop = { reason: "dead_end", atIteration: iteration, detail: `hallucinated handle "${p.handle}"` };
      break;
    }

    const entry: TranscriptEntry = {
      iteration,
      observedUrl: observation.url,
      observedTitle: observation.title,
      elementsSeen: observation.elements.length,
      action: p.action,
      rationale: p.rationale,
      dispatched: false,
    };
    if (observation.perception !== undefined) entry.perception = observation.perception;
    if (p.handle !== undefined) entry.handle = p.handle;
    if (chosen) {
      entry.observedSignals = chosen.signals;
      if (chosen.text !== undefined) entry.observedText = chosen.text;
    }

    // Translation happens BEFORE the chokepoint, because the allowlist judges
    // the concrete SurfaceAction — "navigate where, exactly" is not answerable
    // from the artifact-level Action alone. Translation is pure and dispatches
    // nothing, so nothing reaches the surface any earlier than it did.
    const surfaceAction = toSurfaceAction(p.action, p.handle, resolveValue);
    if ("error" in surfaceAction) {
      entries.push(entry);
      stop = { reason: "dead_end", atIteration: iteration, detail: surfaceAction.error };
      break;
    }

    // ---- THE CHOKEPOINT. Same function replay uses. Discovery is not exempt. ----
    const refusal = checkDispatchAllowed({
      ownership: deps.ownership(),
      risk: goal.risk,
      // A capability being discovered does not exist yet, so it cannot be
      // approved. Discovery of a reversible_write therefore requires attended
      // mode, and of an irreversible, always.
      approval: "draft",
      mode: deps.mode,
      // Discovery is not exempt from the allowlist either. A planner proposing
      // a navigate off-host is precisely the case it exists for — and unlike
      // replay, discovery's actions are chosen by a model.
      allowlist: deps.allowlist,
      action: surfaceAction,
      origin: deps.surface.profile.origin,
    });
    if (refusal) {
      entry.refusal = { kind: refusal.kind, reason: refusal.reason };
      entries.push(entry);
      say("refused", { iteration, kind: refusal.kind, reason: refusal.reason });
      stop = { reason: "dead_end", atIteration: iteration, detail: `refused at chokepoint: ${refusal.reason}` };
      break;
    }

    const result = await deps.surface.act(surfaceAction);
    entry.dispatched = true;
    entry.result = result;

    if (p.action.kind === "extract") {
      entry.extractedInto = p.action.into;
      entry.extractedOk = result.ok && result.value !== undefined && result.value.trim() !== "";
    }

    const after = await deps.surface.perceive();
    entry.urlAfter = after.url;
    entries.push(entry);
    say("acted", { iteration, kind: p.action.kind, ok: result.ok, url: after.url });

    history.push({
      action: p.action,
      ...(p.handle === undefined ? {} : { handle: p.handle }),
      observedUrl: after.url,
      ok: result.ok,
      rationale: p.rationale,
    });

    // ---- dead-end detection ----
    consecutiveFailures = result.ok ? 0 : consecutiveFailures + 1;
    if (consecutiveFailures >= DEAD_END_FAILURES) {
      stop = {
        reason: "dead_end",
        atIteration: iteration,
        detail: `${DEAD_END_FAILURES} consecutive failed actions`,
      };
      break;
    }

    // A loop is the same action on the same element with the page unchanged.
    const fingerprint = `${p.action.kind}|${p.handle ?? ""}|${after.url}`;
    recentFingerprints.push(fingerprint);
    if (recentFingerprints.length > DEAD_END_REPEATS) recentFingerprints.shift();
    if (
      recentFingerprints.length === DEAD_END_REPEATS &&
      recentFingerprints.every((f) => f === fingerprint)
    ) {
      stop = {
        reason: "dead_end",
        atIteration: iteration,
        detail: `same action repeated ${DEAD_END_REPEATS}x with no state change (${fingerprint})`,
      };
      break;
    }

    lastUrl = after.url;
  }

  return {
    goalId: goal.id,
    capabilityId: goal.capabilityId,
    planner: deps.plannerId,
    startedAt: new Date(startedAt).toISOString(),
    finishedAt: new Date(deps.now()).toISOString(),
    entryPath: goal.entryPath,
    entries,
    stop,
    finalUrl: lastUrl,
    rejectedProposals,
  };
}

/** Parameter names and descriptions only — never the values. The planner is
 *  told a `customerRef` exists and what it means, and refers to it by name. */
function describeParameters(goal: DiscoveryGoal): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [name, p] of Object.entries(goal.parameters)) {
    out[name] = { type: p.spec.type, description: p.spec.description, required: p.spec.required };
  }
  return out;
}

function toSurfaceAction(
  action: Action,
  handle: string | undefined,
  resolve: (ref: ValueRef) => string | number,
): SurfaceAction | { error: string } {
  switch (action.kind) {
    case "navigate":
      return { kind: "navigate", path: action.path };
    case "waitFor":
      return handle === undefined ? { kind: "waitFor" } : { kind: "waitFor", handle };
    case "click":
      return handle === undefined ? { error: "click requires a handle" } : { kind: "click", handle };
    case "fill":
      return handle === undefined
        ? { error: "fill requires a handle" }
        : { kind: "fill", handle, value: resolve(action.value) };
    case "select":
      return handle === undefined
        ? { error: "select requires a handle" }
        : { kind: "select", handle, value: resolve(action.value) };
    case "extract":
      return handle === undefined ? { error: "extract requires a handle" } : { kind: "read", handle };
  }
}


