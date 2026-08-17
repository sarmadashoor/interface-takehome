/**
 * Replay executor.
 *
 * Deterministic. No planner, no LLM — `.dependency-cruiser.cjs` forbids this
 * directory from importing ports.discovery.ts, so that is structural.
 *
 * Two orderings are load-bearing and tested:
 *   1. Watchers are evaluated after EVERY action, BEFORE postconditions.
 *      A watcher describes a condition the step did not anticipate; checking
 *      postconditions first would report "expected X, observed Y" for what is
 *      actually a known business outcome.
 *   2. Ownership and policy are asserted at a SINGLE chokepoint (`dispatch`),
 *      which is the only function in this file permitted to call surface.act.
 */
import type {
  Action,
  Capability,
  EvidenceRef,
  NumberLocale,
  ParamSpec,
  ReplayResult,
  Step,
  Target,
  ValueRef,
  Watcher,
} from "../schema";
import type {
  Evidence,
  EvidenceEvent,
  HumanAction,
  Observation,
  Operator,
  Surface,
  SurfaceAction,
} from "../ports";
import type { OwnershipState } from "../ownership";
import { checkDispatchAllowed, type ActionAllowlist } from "../chokepoint";
import { decideReplayPolicy, type RunMode } from "../policy";
import { evaluateAll, evaluateAssertion } from "../assertions";
import { dispositionOf, resolveTarget, type RefusalDisposition, type Resolution } from "../resolver";
import { buildEvidenceFields, declaredKeys } from "../redaction";

/**
 * EXTRACT SEMANTICS — decided, not configurable.
 *
 *   absent + required: false   → SUCCESS, output omitted from the map
 *   absent + required: true    → FAILURE, expected/observed populated
 *   unparseable (either)       → FAILURE, always
 *
 * GOVERNING PRINCIPLE: business meaning is DECLARED explicitly, never inferred
 * from missing data. If a specific absence is meaningful to the caller ("no
 * credit line on file"), it must be modelled as a WATCHER with an outcomeCode —
 * never smuggled in through extract semantics. That keeps the outcome
 * vocabulary readable straight off the contract: everything a caller must
 * handle appears in contract.outcomes, and nothing appears anywhere else.
 *
 * `unparseable` is always a failure regardless of `required`, because a present
 * value we cannot read is evidence the artifact's model of the page is wrong.
 * That is drift, not an empty field.
 */

export interface ExecutorDeps {
  surface: Surface;
  evidence: Evidence;
  operator: Operator;
  /**
   * REQUIRED, and deliberately not defaulted. Deployment configuration, not
   * artifact content — see chokepoint.ts. A caller that has not thought about
   * which hosts and action kinds are permitted must not silently get "all".
   */
  allowlist: ActionAllowlist;
  /** Read-only view of ownership. An adapter drives the machine. */
  ownership: () => OwnershipState;
  /** Injected so the domain stays pure and tests stay deterministic. */
  now: () => string;
  newId: (prefix: string) => string;
  /** Honours Step.retry.backoffMs. Injected because the domain owns no timers.
   *  When absent, backoff is skipped and only the attempt count is honoured. */
  delay?: (ms: number) => Promise<void>;
  trace?: (e: { phase: TracePhase; step: number }) => void;
}

export type TracePhase =
  | "precondition"
  | "action"
  | "watchers"
  | "postcondition"
  | "checkpoint";

export interface ExecuteOptions {
  runId: string;
  mode: RunMode;
}

/** Thrown only for refusals at the chokepoint; converted to a ReplayResult. */
class Refusal extends Error {
  constructor(
    readonly kind: "ownership" | "policy" | "allowlist",
    readonly detail: string,
    readonly step: number,
  ) {
    super(detail);
  }
}

/**
 * THE DOMAIN DECIDES *WHEN* A RICHER SIGNAL IS CAPTURED; THE ADAPTER DECIDES
 * *WHAT*.
 *
 * `failure` and `escalated` are the two arms where a human is going to have to
 * look at the page — one to debug it, one to finish the work. `success` and
 * `outcome` are not: an outcome is a result the caller already knows how to
 * handle, and screenshotting every successful run would be a standing privacy
 * cost (screenshots are unredactable, spike-handoff §7) for evidence nobody
 * reads.
 *
 * Wrapped around the run rather than threaded through its many return points,
 * so there is exactly one place that decides this and it cannot be forgotten at
 * the seventh `return { status: "failure" }`.
 */
export async function executeReplay(
  capability: Capability,
  inputs: Record<string, unknown>,
  deps: ExecutorDeps,
  options: ExecuteOptions,
): Promise<ReplayResult> {
  const result = await runReplay(capability, inputs, deps, options);
  if (result.status === "failure" || result.status === "escalated") {
    const reason =
      result.status === "failure"
        ? `failure at step ${result.step}: expected ${result.expected}, observed ${result.observed}`
        : `escalated at step ${result.step}: ${result.reason}`;
    // A diagnostics capture must never turn a reported failure into a thrown
    // one — the result we already have is more valuable than the screenshot.
    try {
      const refs = await deps.evidence.captureDiagnostics(options.runId, reason);
      await deps.evidence.record(options.runId, {
        at: deps.now(),
        kind: "diagnostics_captured",
        fields: { count: refs.length, paths: refs.map((r) => r.path) },
      });
    } catch {
      /* deliberately swallowed; see above */
    }
  }
  return result;
}

async function runReplay(
  capability: Capability,
  inputs: Record<string, unknown>,
  deps: ExecutorDeps,
  options: ExecuteOptions,
): Promise<ReplayResult> {
  const { runId, mode } = options;
  const declared = declaredKeys(capability.contract.inputs, capability.contract.outputs);
  // The ADAPTER declares what each signal family is worth on its surface; the
  // resolver applies it. Nothing Playwright-shaped crosses this line.
  const weights = deps.surface.profile.familyWeights;
  const evidenceRef: EvidenceRef = { runId, path: `runs/${runId}` };
  const outputs: Record<string, unknown> = {};

  const emit = async (kind: EvidenceEvent["kind"], fields: Record<string, unknown>, step?: number) => {
    const { fields: safe } = buildEvidenceFields(declared, fields);
    const event: EvidenceEvent = { at: deps.now(), kind, fields: safe };
    if (step !== undefined) event.step = step;
    await deps.evidence.record(runId, event);
  };

  // ---- policy, once, up front ------------------------------------------
  const policy = decideReplayPolicy(capability, mode);
  if (!policy.allowed) {
    await emit("policy_refused", { reason: policy.reason, capabilityId: capability.id });
    return {
      status: "failure",
      step: -1,
      expected: `replay permitted in mode "${mode}"`,
      observed: policy.reason,
      evidence: evidenceRef,
    };
  }

  /* ==================================================================== */
  /* THE CHOKEPOINT — the only function that may call surface.act.        */
  /* ==================================================================== */
  const dispatch = async (surfaceAction: SurfaceAction, step: number) => {
    // The SAME guard discovery uses. Ownership and policy are both re-asserted
    // here, not only up front: mode can be narrowed between steps, and this is
    // the single place that would otherwise miss it.
    const refusal = checkDispatchAllowed({
      ownership: deps.ownership(),
      risk: capability.contract.risk,
      approval: capability.approval,
      mode,
      allowlist: deps.allowlist,
      action: surfaceAction,
      origin: deps.surface.profile.origin,
    });
    if (refusal) {
      const kind =
        refusal.kind === "ownership"
          ? "ownership_refused"
          : refusal.kind === "allowlist"
            ? "allowlist_refused"
            : "policy_refused";
      await emit(
        kind,
        { ownershipState: refusal.ownershipState, reason: refusal.reason, actionKind: surfaceAction.kind },
        step,
      );
      throw new Refusal(refusal.kind, refusal.reason, step);
    }
    await emit("action_dispatched", { actionKind: surfaceAction.kind, stepIndex: step }, step);
    return deps.surface.act(surfaceAction);
  };

  /**
   * Values PRODUCED by this run, keyed by capture name (see Step.capture).
   *
   * Run-scoped and never persisted: the whole point is that the invoice id
   * belongs to THIS execution. Persisting it would recreate the bug the capture
   * mechanism exists to fix.
   */
  const captured = new Map<string, string>();

  /**
   * Resolve `{name}` placeholders in a navigate path against captures, then
   * inputs.
   *
   * Captures win over inputs deliberately: a value this run produced is more
   * specific than one the caller supplied, and if both are in play the produced
   * one is the one that identifies the record we just made.
   *
   * An unresolved placeholder is an ERROR, never left literal. A navigate to a
   * URL containing a stray `{facid}` does not fail loudly — it loads some other
   * page, or a 404 that looks like drift, and the run reports a confusing
   * downstream symptom instead of the actual cause.
   */
  const substitutePath = (path: string): string | { error: string } => {
    const missing: string[] = [];
    const out = path.replace(/\{([A-Za-z0-9_]+)\}/g, (_m, name: string) => {
      const fromCapture = captured.get(name);
      if (fromCapture !== undefined) return fromCapture;
      const fromInput = inputs[name];
      if (typeof fromInput === "string" || typeof fromInput === "number") return String(fromInput);
      missing.push(name);
      return "";
    });
    if (missing.length > 0) {
      return {
        error:
          `navigate path "${path}" references ${missing.map((m) => `{${m}}`).join(", ")}, ` +
          `which no earlier step captured and no input supplies`,
      };
    }
    return out;
  };

  /** Read this step's declared captures out of the URL it landed on. */
  const applyCaptures = async (step: Step, url: string) => {
    if (step.capture === undefined) return;
    for (const [name, spec] of Object.entries(step.capture)) {
      let value: string | null = null;
      try {
        value = new URL(url).searchParams.get(spec.param);
      } catch {
        value = null;
      }
      if (value !== null && value !== "") {
        captured.set(name, value);
        await emit("capture_recorded", { stepIndex: step.index, name, param: spec.param }, step.index);
      }
    }
  };

  const resolveValue = (ref: ValueRef): string | number => {
    if (ref.from === "literal") return ref.value;
    const v = inputs[ref.name];
    if (typeof v === "string" || typeof v === "number") return v;
    return String(v ?? "");
  };

  const toSurfaceAction = (
    action: Action,
    resolution: Resolution | undefined,
  ): SurfaceAction | { error: string } => {
    switch (action.kind) {
      case "navigate": {
        const path = substitutePath(action.path);
        if (typeof path !== "string") return { error: path.error };
        return { kind: "navigate", path };
      }
      case "waitFor":
        return resolution?.ok
          ? { kind: "waitFor", handle: resolution.element.handle }
          : { kind: "waitFor" };
      case "click":
        if (!resolution?.ok) return { error: "click requires a resolved target" };
        return { kind: "click", handle: resolution.element.handle };
      case "fill":
        if (!resolution?.ok) return { error: "fill requires a resolved target" };
        return { kind: "fill", handle: resolution.element.handle, value: resolveValue(action.value) };
      case "select":
        if (!resolution?.ok) return { error: "select requires a resolved target" };
        return { kind: "select", handle: resolution.element.handle, value: resolveValue(action.value) };
      case "extract":
        if (!resolution?.ok) return { error: "extract requires a resolved target" };
        return { kind: "read", handle: resolution.element.handle };
    }
  };

  const resolveIfNeeded = async (
    target: Target | undefined,
    observation: Observation,
    step: number,
  ): Promise<Resolution | undefined> => {
    if (target === undefined) return undefined;
    const r = resolveTarget(target, observation, weights);
    if (!r.ok) {
      await emit(
        "resolver_refused",
        { reason: r.reason, score: r.bestScore, stepIndex: step },
        step,
      );
      return r;
    }
    // Successful resolutions were not recorded until the ablation run needed
    // them. "Which family carried this step, and at what score" is not
    // reconstructable from the artifact — the artifact says which candidates
    // were STORED, and the answer depends on what the live page offered.
    await emit(
      "resolver_resolved",
      {
        stepIndex: step,
        score: Number(r.score.toFixed(3)),
        matchedFamilies: r.matchedFamilies.join(","),
        resolvedHandle: r.element.handle,
      },
      step,
    );
    return r;
  };

  /** How many times one run may cede control. A loop of escalate → resume →
   *  escalate with no progress is a worse outcome than stopping. */
  const MAX_HANDOFFS = 2;
  let handoffsUsed = 0;

  /**
   * ESCALATE, CEDE, WAIT, RESUME.
   *
   * The order of the first two lines is the load-bearing part, and it comes
   * straight out of spike-handoff §7: **capture the state BEFORE ceding
   * control.** A screenshot is unredactable, and one taken during a
   * human-controlled window contains whatever the human has typed. The moment
   * automation still holds the session is the only moment the pixels are ours
   * to keep.
   *
   * Returns `undefined` when control came back and the caller should retry the
   * step, or a terminal `escalated` result when it did not. "Did not" covers
   * two cases and they are deliberately treated the same: an Operator with no
   * handback capability (its `awaitHandback` throws), and a handback that timed
   * out. Both mean nobody took over, and the run must stop with an intervention
   * on record rather than press on alone.
   */
  const escalateAndHandback = async (
    step: number,
    reason: string,
  ): Promise<ReplayResult | undefined> => {
    // 1. Capture while WE still own the session. See above.
    let evidenceRefs: EvidenceRef[] = [];
    try {
      evidenceRefs = await deps.evidence.captureDiagnostics(runId, `intervention at step ${step}: ${reason}`);
    } catch {
      /* a failed capture must not prevent the escalation itself */
    }

    const observed = await deps.surface.perceive();
    const { interventionId } = await deps.operator.raiseIntervention({
      runId,
      capabilityId: capability.id,
      goal: capability.description,
      step,
      reason,
      currentUrl: observed.url,
      evidence: evidenceRefs,
      detail: buildEvidenceFields(declared, { stepIndex: step, reason }).fields,
    });
    await emit("intervention_raised", { interventionId, reason, blobCount: evidenceRefs.length }, step);

    const terminal: ReplayResult = {
      status: "escalated",
      interventionId,
      step,
      reason,
      evidence: evidenceRef,
    };

    if (handoffsUsed >= MAX_HANDOFFS) {
      await emit("run_finished", { verdict: "escalated", detail: "handoff budget exhausted" }, step);
      return terminal;
    }
    handoffsUsed += 1;

    // 2. Cede. The ownership machine is driven by the adapter; the domain
    //    ASSERTS the transition happened rather than assuming it, because every
    //    guard downstream is only as good as this state being true.
    await emit("control_ceded", { interventionId, ownershipState: deps.ownership() }, step);
    if (deps.ownership() === "AUTOMATION") {
      // The Operator claimed an intervention but never took the session. Acting
      // now would be acting into an unknown state.
      await emit("run_finished", { verdict: "escalated", detail: "operator did not take control" }, step);
      return terminal;
    }

    // 3. Wait. Resolves ONLY on an explicit signal — never on idleness.
    let handback: { acceptedAt: string; humanActions: HumanAction[] };
    try {
      handback = await deps.operator.awaitHandback(interventionId);
    } catch (e) {
      await emit(
        "run_finished",
        { verdict: "escalated", detail: `handback not received: ${String((e as Error).message ?? e).slice(0, 200)}` },
        step,
      );
      return terminal;
    }

    // 4. Record what the human did. DESCRIPTORS AND FIELD NAMES ONLY — the
    //    HumanAction type has nowhere to put a value, by construction, because
    //    keystrokes ARE the value (spike-handoff §7).
    await deps.operator.recordHumanActions(interventionId, handback.humanActions);
    await emit(
      "human_actions_recorded",
      {
        interventionId,
        humanActionCount: handback.humanActions.length,
        humanActionKinds: [...new Set(handback.humanActions.map((a) => a.kind))].join(","),
        // FIELD NAMES ONLY, and deliberately not descriptors: a descriptor
        // falls back to the element's own text, and on a list row that text is
        // the record. See redaction.ts.
        humanActionFields: [...new Set(handback.humanActions.map((a) => a.fieldName).filter(Boolean))].join(","),
      },
      step,
    );

    // 5. Resume. Assert again: the adapter must have taken the session back.
    await emit(
      "control_resumed",
      { interventionId, acceptedAt: handback.acceptedAt, ownershipState: deps.ownership() },
      step,
    );
    if (deps.ownership() !== "AUTOMATION") {
      await emit("run_finished", { verdict: "escalated", detail: "handback signalled but ownership not returned" }, step);
      return terminal;
    }
    return undefined;
  };

  /**
   * Put the surface at the capability's declared entry point before step 0.
   *
   * The artifact's steps assume the run STARTS there — discovery navigated to
   * `app.entryPath` before its first proposal, so step 0 of a compiled flow is
   * whatever the planner did once already on that page. Replay was not doing
   * it, which made every artifact whose first step is not itself a navigate
   * fail at step 0 with `no_candidates_matched`: the right locator, evaluated
   * on the wrong page.
   *
   * It goes through `dispatch`, so the entry navigation is subject to the
   * allowlist like any other. An entry point outside the permitted routes is
   * refused, which is correct — that is a capability this deployment may not run.
   */
  const goToEntryPoint = async (): Promise<ReplayResult | undefined> => {
    const r = await dispatch({ kind: "navigate", path: capability.app.entryPath }, -1);
    if (r.ok) return undefined;
    return {
      status: "failure",
      step: -1,
      expected: `navigate to the capability entry point "${capability.app.entryPath}"`,
      observed: r.reason,
      evidence: evidenceRef,
    };
  };

  /* ==================================================================== */
  /* Watchers — after EVERY action, BEFORE postconditions.                */
  /* ==================================================================== */
  type WatcherVerdict =
    | { kind: "clear" }
    | { kind: "result"; result: ReplayResult }
    | { kind: "recovered"; observation: Observation }
    /** A human took the session, fixed the condition, and handed back. The
     *  step is retried from the top rather than continued from the middle:
     *  the page the human left is not the page the step was interrupted on. */
    | { kind: "handed_back" };

  const runWatchers = async (
    observation: Observation,
    step: number,
  ): Promise<WatcherVerdict> => {
    deps.trace?.({ phase: "watchers", step });
    let current = observation;

    for (const watcher of capability.watchers) {
      const evaluation = evaluateAssertion(watcher.detect, current, weights);
      // An inconclusive detector does NOT fire. A watcher that cannot tell
      // whether its condition holds must not manufacture an outcome.
      if (evaluation.verdict !== "pass") continue;

      await emit(
        "watcher_fired",
        { watcherName: watcher.name, stepIndex: step, outcomeCode: watcher.outcomeCode },
        step,
      );

      switch (watcher.classify) {
        case "business_outcome": {
          // Zod guarantees outcomeCode exists; this keeps the type honest.
          const code = watcher.outcomeCode ?? "UNSPECIFIED_OUTCOME";
          return {
            kind: "result",
            result: {
              status: "outcome",
              code,
              detail: `watcher "${watcher.name}" fired at step ${step}`,
              evidence: evidenceRef,
            },
          };
        }

        case "hard_failure": {
          if (watcher.escalate === true) {
            const result = await escalateAndHandback(
              step,
              `watcher "${watcher.name}" (hard_failure, escalate)`,
            );
            // undefined means a human took over, fixed it, and handed back.
            // The step is retried from the top — see the attempt loop.
            return result === undefined ? { kind: "handed_back" } : { kind: "result", result };
          }
          return {
            kind: "result",
            result: {
              status: "failure",
              step,
              expected: `watcher "${watcher.name}" not to fire`,
              observed: evaluation.observed,
              evidence: evidenceRef,
            },
          };
        }

        case "recoverable": {
          const recovered = await attemptRecovery(watcher, step);
          if (recovered.kind === "result") return recovered;
          // A recovery that exhausted and escalated may have been handed back.
          if (recovered.kind === "handed_back") return recovered;
          current = recovered.observation;
          continue;
        }
      }
    }
    return { kind: "clear" };
  };

  const attemptRecovery = async (
    watcher: Watcher,
    step: number,
  ): Promise<Extract<WatcherVerdict, { kind: "result" } | { kind: "recovered" } | { kind: "handed_back" }>> => {
    const recovery = watcher.recovery;
    if (recovery === undefined) {
      // Zod prevents this; defensive only.
      return {
        kind: "result",
        result: {
          status: "failure",
          step,
          expected: `watcher "${watcher.name}" to carry a recovery`,
          observed: "recoverable watcher had no recovery block",
          evidence: evidenceRef,
        },
      };
    }

    let observation = await deps.surface.perceive();
    for (let attempt = 1; attempt <= recovery.maxAttempts; attempt++) {
      const resolution = await resolveIfNeeded(recovery.target, observation, step);
      const sa = toSurfaceAction(recovery.action, resolution);
      if ("error" in sa) {
        return {
          kind: "result",
          result: {
            status: "failure",
            step,
            expected: `recovery for "${watcher.name}" to be dispatchable`,
            observed: sa.error,
            evidence: evidenceRef,
          },
        };
      }
      await emit("watcher_fired", { watcherName: watcher.name, attempt, maxAttempts: recovery.maxAttempts }, step);
      await dispatch(sa, step);
      observation = await deps.surface.perceive();
      if (evaluateAssertion(watcher.detect, observation, weights).verdict !== "pass") {
        return { kind: "recovered", observation };
      }
    }

    // Bounded, and the bound is enforced here. onExhausted decides the arm:
    // a transient condition that will not clear is usually a human's problem.
    const exhausted = `watcher "${watcher.name}" still firing after ${recovery.maxAttempts} attempts`;
    if (recovery.onExhausted === "escalate") {
      const r = await escalateAndHandback(step, exhausted);
      return r === undefined ? { kind: "handed_back" } : { kind: "result", result: r };
    }
    return {
      kind: "result",
      result: {
        status: "failure",
        step,
        expected: `watcher "${watcher.name}" to clear within ${recovery.maxAttempts} attempts`,
        observed: exhausted,
        evidence: evidenceRef,
      },
    };
  };

  /**
   * Sentinel returned by `runStep` when a human took over and handed back.
   *
   * Not a ReplayResult: nothing has been decided yet. The attempt loop turns it
   * into "run this step again", and it is deliberately identity-compared so it
   * can never be confused with a real failure that happens to look similar.
   */
  const HANDED_BACK = {
    status: "failure" as const,
    step: -2,
    expected: "(internal) step retried after handback",
    observed: "(internal)",
    evidence: evidenceRef,
  };

  /* ==================================================================== */
  /* Step loop                                                            */
  /* ==================================================================== */
  try {
    // Start where the capability says it starts. See goToEntryPoint.
    const entryFailure = await goToEntryPoint();
    if (entryFailure) return entryFailure;

    for (const step of [...capability.steps].sort((a, b) => a.index - b.index)) {
      // TRANSIENT-driven retry. Presence of `retry` drives it — there is no
      // longer an onFail: "retry" arm, so retry is expressed in exactly one
      // place. Gated on `idempotent` so a submit that already created a record
      // can never be re-dispatched; integrity.ts rejects the combination at
      // authoring time and this is the belt-and-braces at execution time.
      const mayRetry = step.retry !== undefined && step.idempotent;
      const attempts = mayRetry ? Math.max(1, step.retry?.attempts ?? 1) : 1;
      let last: ReplayResult | undefined;
      // A handback grants one extra attempt, on top of any transient retry
      // budget. They are different mechanisms: `retry` is for a world that
      // blipped, a handback is for a human who fixed something. Sharing a
      // budget would let a transient retry consume the human's turn.
      let handbackAttempts = MAX_HANDOFFS;
      for (let attempt = 1; attempt <= attempts; attempt++) {
        last = await runStep(step);
        if (last === undefined) break; // step passed
        if (last === HANDED_BACK) {
          if (handbackAttempts-- > 0) {
            attempt -= 1; // the human's fix does not spend a transient retry
            continue;
          }
          last = { ...HANDED_BACK, step: step.index, expected: "progress after handback", observed: "the same step failed again after control returned" };
          break;
        }
        if (last.status !== "failure") break; // outcome / escalated are terminal
        if (attempt < attempts) {
          const backoff = step.retry?.backoffMs;
          if (backoff !== undefined && deps.delay) await deps.delay(backoff);
        }
      }
      if (last !== undefined) return last;
    }

    // ---- final checkpoint ------------------------------------------------
    const finalObs = await deps.surface.perceive();
    deps.trace?.({ phase: "checkpoint", step: -1 });
    const cp = evaluateAll(capability.checkpoint, finalObs, weights);
    await emit("checkpoint_evaluated", { verdict: cp.verdict });
    if (cp.verdict !== "pass") {
      const problem = cp.firstProblem;
      const expected = problem?.expected ?? "checkpoint to pass";
      const observed = problem?.observed ?? cp.verdict;
      // An inconclusive checkpoint is "we could not tell", not "the app is
      // wrong" — a human settles it in seconds.
      if (problem?.disposition === "ambiguity") {
        // A handed-back checkpoint is re-evaluated by falling through to a
        // fresh perceive on the next loop; here there is no next loop, so an
        // accepted handback simply re-runs the checkpoint once.
        const handed = await escalateAndHandback(
          capability.steps.length,
          `checkpoint inconclusive: ${expected} / ${observed}`,
        );
        if (handed !== undefined) return handed;
        const retried = evaluateAll(capability.checkpoint, await deps.surface.perceive(), weights);
        await emit("checkpoint_evaluated", { verdict: retried.verdict, afterHandback: true });
        if (retried.verdict !== "pass") {
          return {
            status: "failure",
            step: capability.steps.length,
            expected: retried.firstProblem?.expected ?? "checkpoint to pass after handback",
            observed: retried.firstProblem?.observed ?? retried.verdict,
            evidence: evidenceRef,
          };
        }
        // THE HUMAN FIXED IT AND THE CHECKPOINT NOW PASSES — that is a SUCCESS.
        //
        // Without this return, control fell through to the unconditional
        // failure below and reported the recovered run as broken, carrying the
        // STALE pre-handback expected/observed: a complaint about a condition
        // the human had just resolved. It survived because the only test on
        // this path asserts the escalated arm — the case where nobody hands
        // back — so the one arm the whole checkpoint escalation exists to reach
        // was never exercised.
        await emit("run_finished", { verdict: "success", afterHandback: true });
        return { status: "success", outputs, evidence: evidenceRef };
      }
      return {
        status: "failure",
        step: capability.steps.length,
        expected,
        observed,
        evidence: evidenceRef,
      };
    }

    await emit("run_finished", { verdict: "success" });
    return { status: "success", outputs, evidence: evidenceRef };
  } catch (e) {
    if (e instanceof Refusal) {
      const expected =
        e.kind === "ownership"
          ? "automation to hold the session"
          : e.kind === "allowlist"
            ? "the action to be inside the configured allowlist"
            : "policy to permit replay";
      return { status: "failure", step: e.step, expected, observed: e.detail, evidence: evidenceRef };
    }
    throw e;
  }

  /** Returns a ReplayResult to stop, or undefined to continue. */
  async function runStep(step: Step): Promise<ReplayResult | undefined> {
    await emit("step_started", { stepIndex: step.index, actionKind: step.action.kind }, step.index);

    let observation = await deps.surface.perceive();

    // ---- preconditions ---------------------------------------------------
    if (step.precondition !== undefined && step.precondition.length > 0) {
      deps.trace?.({ phase: "precondition", step: step.index });
      const pre = evaluateAll(step.precondition, observation, weights);
      if (pre.verdict !== "pass") {
        return onStepProblem(
          step,
          pre.firstProblem?.expected ?? "precondition",
          pre.firstProblem?.observed ?? pre.verdict,
          pre.firstProblem?.disposition,
        );
      }
    }

    // ---- resolve + act ---------------------------------------------------
    const resolution = await resolveIfNeeded(step.target, observation, step.index);
    if (resolution !== undefined && !resolution.ok) {
      // ASK THE WATCHERS FIRST.
      //
      // The module header says watchers run before postconditions, because
      // reporting "expected X, observed Y" for a known condition describes the
      // symptom instead of the cause. The identical argument applies one layer
      // earlier and was missing here: a condition that stops the target
      // resolving AT ALL never reached the watcher layer, because watchers only
      // ran after an action was dispatched.
      //
      // Session expiry is exactly that shape, and it is the case this matters
      // most for. When the session lapses, Dolibarr replaces the page with the
      // login form — so the step's element is genuinely absent, the resolver
      // says `no_candidates_matched`, and that is classified as DRIFT, which
      // FAILS. The run would report "the application changed" for a session
      // that merely needs logging into, and would never escalate to the one
      // person who could fix it in ten seconds.
      //
      // So: give the watchers the observation we already have. A watcher that
      // fires names the condition; only if none does is an unresolvable target
      // treated as drift.
      const watchedBefore = await runWatchers(observation, step.index);
      if (watchedBefore.kind === "result") return watchedBefore.result;
      if (watchedBefore.kind === "handed_back") return HANDED_BACK;

      // WAS IT ABSENT, OR DID WE NOT LOOK AT IT?
      //
      // `no_candidates_matched` is classified as DRIFT, which fails and tells a
      // reviewer the application changed. That is only true if the element was
      // genuinely not on the page. Perception filters the observation before
      // matching — chrome exclusion alone removes exactly 120 elements per page
      // on this application — so a target inside a filtered region produces the
      // identical refusal while the page is completely unchanged.
      //
      // Reporting that as drift is the system blaming the application for its
      // own window, which is the same class as the three harness defects in
      // NOTES.md §15.1 one layer up. It gets its own diagnostic rather than a
      // reworded one: distinguishable in the event stream (`window_suspect`)
      // and in the failure detail a human reads.
      //
      // It does NOT change the arm. The run still cannot proceed; what changes
      // is whether the next person goes looking at the application or at us.
      const p = observation.perception;
      const dropped = p === undefined ? 0 : p.addressable - p.kept;
      if (resolution.reason === "no_candidates_matched" && dropped > 0) {
        await emit(
          "window_suspect",
          {
            stepIndex: step.index,
            reason: resolution.reason,
            addressable: p!.addressable,
            excludedAsChrome: p!.excludedAsChrome,
            kept: p!.kept,
          },
          step.index,
        );
        return onStepProblem(
          step,
          `resolve ${step.target?.description ?? "target"} at >= ${resolution.minConfidence}`,
          `TRUNCATED OBSERVATION, not necessarily drift: no candidate matched, but ` +
            `${dropped} of ${p!.addressable} addressable elements were filtered out before matching ` +
            `(${p!.excludedAsChrome} as chrome), leaving ${p!.kept}. The target may lie outside the ` +
            `observation window rather than off the page. Check the window before concluding the app changed.`,
          dispositionOf(resolution.reason),
        );
      }

      // AMBIGUITY IS HUMAN-RESOLVABLE; ABSENCE IS A DRIFT BUG.
      return onStepProblem(
        step,
        `resolve ${step.target?.description ?? "target"} at >= ${resolution.minConfidence}`,
        `resolver refused: ${resolution.reason} (best ${resolution.bestScore.toFixed(3)})`,
        dispositionOf(resolution.reason),
      );
    }

    const surfaceAction = toSurfaceAction(step.action, resolution);
    if ("error" in surfaceAction) {
      return onStepProblem(step, "dispatchable action", surfaceAction.error);
    }

    deps.trace?.({ phase: "action", step: step.index });
    const actResult = await dispatch(surfaceAction, step.index);

    // ---- extract writes an output ---------------------------------------
    if (step.action.kind === "extract") {
      const into = step.action.into;
      const spec: ParamSpec | undefined = capability.contract.outputs[into];
      // Fail closed: an undeclared output is treated as required. integrity.ts
      // rejects this at authoring time (UNKNOWN_OUTPUT_REF).
      const isRequired = spec?.required ?? true;
      const raw = actResult.ok ? actResult.value : undefined;
      const c = coerce(raw, step.action.coerce, step.action.locale);

      if (c.ok) {
        outputs[into] = c.value;
      } else if (c.reason === "absent") {
        if (isRequired) {
          return onStepProblem(
            step,
            `extract required output "${into}" as ${step.action.coerce}`,
            "element resolved, no value present",
          );
        }
        // absent + required: false -> SUCCESS, output simply omitted.
        // Deliberately NOT an outcome: business meaning is declared, never
        // inferred from missing data (see module header).
        await emit("postcondition_evaluated", { verdict: "optional_output_absent", stepIndex: step.index }, step.index);
      } else if (c.reason === "ambiguous") {
        // Refusing to guess, exactly as the resolver refuses below minConfidence.
        return onStepProblem(
          step,
          `extract "${into}" as ${step.action.coerce} with an unambiguous separator convention`,
          "value is ambiguous under both separator conventions; set action.locale",
        );
      } else {
        // unparseable -> ALWAYS a failure, required or not. A present value we
        // cannot read is drift, not an empty field.
        return onStepProblem(
          step,
          `extract "${into}" as ${step.action.coerce}`,
          "value present but did not coerce",
        );
      }
    }

    // ---- WATCHERS: after the action, BEFORE postconditions ---------------
    observation = await deps.surface.perceive();

    // Captures are read from the URL the step LANDED on, which is why this sits
    // after the re-perceive and not next to the dispatch: the id of a record a
    // commit just created only exists once the commit's response has loaded.
    await applyCaptures(step, observation.url);

    const watched = await runWatchers(observation, step.index);
    if (watched.kind === "result") return watched.result;
    if (watched.kind === "handed_back") return HANDED_BACK;
    if (watched.kind === "recovered") observation = watched.observation;

    // ---- postconditions --------------------------------------------------
    deps.trace?.({ phase: "postcondition", step: step.index });
    const post = evaluateAll(step.postcondition, observation, weights);
    await emit("postcondition_evaluated", { verdict: post.verdict, stepIndex: step.index }, step.index);
    if (post.verdict !== "pass") {
      return onStepProblem(
        step,
        post.firstProblem?.expected ?? "postcondition",
        post.firstProblem?.observed ?? post.verdict,
        post.firstProblem?.disposition,
      );
    }

    return undefined;
  }

  /**
   * The single place a step problem becomes a ReplayResult arm.
   *   onFail: "escalate"        → always escalated (author's explicit choice)
   *   disposition "ambiguity"   → escalated  (we could not tell; a human can)
   *   disposition "drift"/none  → failure    (the UI changed; re-record it)
   */
  async function onStepProblem(
    step: Step,
    expected: string,
    observed: string,
    disposition?: RefusalDisposition,
  ): Promise<ReplayResult> {
    if (step.onFail === "escalate") {
      const handed = await escalateAndHandback(step.index, `${expected} / observed: ${observed}`);
      return handed ?? HANDED_BACK;
    }
    if (disposition === "ambiguity") {
      const handed = await escalateAndHandback(step.index, `ambiguous: ${expected} / observed: ${observed}`);
      return handed ?? HANDED_BACK;
    }
    return { status: "failure", step: step.index, expected, observed, evidence: evidenceRef };
  }
}

/** Four outcomes, because "absent", "unparseable" and "ambiguous" drive
 *  different arms and collapsing them loses the distinction. */
export type CoerceResult =
  | { ok: true; value: string | number }
  | { ok: false; reason: "absent" | "unparseable" | "ambiguous" };

/**
 * Numeric coercion.
 *
 * `locale` states the separator convention explicitly. When absent we infer,
 * and where inference is genuinely undecidable we REFUSE rather than guess —
 * the same house style as Target.minConfidence. "1.234" is 1234 under grouping
 * and 1.234 under a decimal point, and nothing in the string settles it.
 *
 * The rule that makes this decidable: a grouping run is ALWAYS exactly three
 * digits. So a single separator followed by exactly three digits at the end is
 * ambiguous; any other digit count is not.
 */
export function coerce(
  raw: string | undefined,
  as: "string" | "number" | "integer",
  locale?: NumberLocale,
): CoerceResult {
  if (raw === undefined) return { ok: false, reason: "absent" };
  const trimmed = raw.trim();

  if (as === "string") {
    return trimmed.length > 0
      ? { ok: true, value: trimmed }
      : { ok: false, reason: "absent" };
  }

  // Spaces (incl. NBSP and narrow NBSP) are ALWAYS grouping, never decimal.
  const despaced = trimmed.replace(/[\s\u00a0\u202f]/g, "");
  // Drop currency symbols and letters.
  let t = despaced.replace(/[^0-9.,+-]/g, "");
  if (t === "" || !/\d/.test(t)) {
    return { ok: false, reason: trimmed.length === 0 ? "absent" : "unparseable" };
  }

  const lastDot = t.lastIndexOf(".");
  const lastComma = t.lastIndexOf(",");

  if (locale !== undefined) {
    const decimal = locale === "dot_decimal" ? "." : ",";
    const grouping = locale === "dot_decimal" ? "," : ".";
    t = t.split(grouping).join("");
    if (decimal === ",") t = t.replace(",", ".");
  } else if (lastDot !== -1 && lastComma !== -1) {
    // Both present: the rightmost is the decimal separator. Unambiguous.
    const dotIsDecimal = lastDot > lastComma;
    t = dotIsDecimal ? t.split(",").join("") : t.split(".").join("").replace(",", ".");
  } else if (lastDot !== -1 || lastComma !== -1) {
    const sep = lastDot !== -1 ? "." : ",";
    const occurrences = t.split(sep).length - 1;
    const tail = t.length - t.lastIndexOf(sep) - 1;
    if (occurrences > 1) {
      // "1.234.567" — repeated separators can only be grouping.
      t = t.split(sep).join("");
    } else if (tail === 3) {
      // "1.234" / "1,234" — 1234 under grouping, 1.234 under a decimal point.
      // Genuinely undecidable. Refuse.
      return { ok: false, reason: "ambiguous" };
    } else {
      // Grouping runs are always exactly 3, so any other tail is a decimal.
      t = sep === "," ? t.replace(",", ".") : t;
    }
  }

  if (!/^[+-]?\d*\.?\d+$/.test(t)) return { ok: false, reason: "unparseable" };
  const n = Number(t);
  if (!Number.isFinite(n)) return { ok: false, reason: "unparseable" };
  if (as === "integer" && !Number.isInteger(n)) return { ok: false, reason: "unparseable" };
  return { ok: true, value: n };
}
