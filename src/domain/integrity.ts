/**
 * Integrity checks the SHAPE cannot express.
 *
 * These are deliberately NOT folded into schema.zod.ts. The zod mirror's job is
 * to be a faithful reflection of schema.ts; these are additional consistency
 * rules the draft schema implies in prose but does not enforce structurally.
 * Keeping them separate means the mirror stays diff-able against the schema and
 * these can be argued about on their own merits.
 *
 * Each finding is a WARNING or an ERROR:
 *   error   — the artifact is internally inconsistent and replay will misbehave
 *   warning — legal per the schema, but almost certainly an authoring mistake
 */
import type { Assertion, Capability, CapabilityOverlay, Signal, Target } from "./schema";

/** Control names that denote a commit. Kept in step with compileFlow's
 *  COMMIT_NAMES — this checks the declaration that lets the compiler skip it. */
const COMMIT_CONTROL_NAMES = /^(save|addline|add|create|valid|confirm|submit|delete|clone|send)/i;

export interface Finding {
  severity: "error" | "warning";
  code: string;
  path: string;
  message: string;
}

function eachTarget(capability: Capability): { path: string; target: Target }[] {
  const out: { path: string; target: Target }[] = [];
  const fromAssertions = (as: readonly { kind: string; target?: Target }[] | undefined, base: string) => {
    (as ?? []).forEach((a, i) => {
      if (a.target) out.push({ path: `${base}[${i}].target`, target: a.target });
    });
  };
  capability.steps.forEach((s, i) => {
    if (s.target) out.push({ path: `steps[${i}].target`, target: s.target });
    fromAssertions(s.precondition, `steps[${i}].precondition`);
    fromAssertions(s.postcondition, `steps[${i}].postcondition`);
  });
  fromAssertions(capability.checkpoint, "checkpoint");
  capability.watchers.forEach((w, i) => {
    if (w.detect.kind !== "path_matches") out.push({ path: `watchers[${i}].detect.target`, target: w.detect.target });
    if (w.recovery?.target) out.push({ path: `watchers[${i}].recovery.target`, target: w.recovery.target });
  });
  return out;
}

export function checkCapabilityIntegrity(capability: Capability): Finding[] {
  const findings: Finding[] = [];

  // 1. Every watcher outcomeCode must be declared in contract.outcomes.
  //    The schema types both as free strings, so nothing structurally links
  //    them — but a caller cannot handle an outcome it was never told about.
  const declared = new Set(capability.contract.outcomes.map((o) => o.code));
  capability.watchers.forEach((w, i) => {
    if (w.classify === "business_outcome" && w.outcomeCode !== undefined && !declared.has(w.outcomeCode)) {
      findings.push({
        severity: "error",
        code: "UNDECLARED_OUTCOME",
        path: `watchers[${i}].outcomeCode`,
        message: `watcher emits "${w.outcomeCode}" but contract.outcomes does not declare it; the caller cannot handle it`,
      });
    }
  });

  // 2. Declared outcomes that no watcher can ever produce.
  const emitted = new Set(
    capability.watchers.filter((w) => w.classify === "business_outcome").map((w) => w.outcomeCode),
  );
  capability.contract.outcomes.forEach((o, i) => {
    if (!emitted.has(o.code)) {
      findings.push({
        severity: "warning",
        code: "UNREACHABLE_OUTCOME",
        path: `contract.outcomes[${i}]`,
        message: `outcome "${o.code}" is declared but no watcher emits it`,
      });
    }
  });

  // 3. Step indices must be unique. steps is an ARRAY and Step carries its own
  //    `index`, so the two orderings can disagree. The executor sorts by index.
  const seen = new Set<number>();
  capability.steps.forEach((s, i) => {
    if (seen.has(s.index)) {
      findings.push({
        severity: "error",
        code: "DUPLICATE_STEP_INDEX",
        path: `steps[${i}].index`,
        message: `step index ${s.index} appears more than once`,
      });
    }
    seen.add(s.index);
  });

  // 4. confidence is an unbounded number in the schema, so 5.0 validates and
  //    would sail past any minConfidence. Flagged, not silently clamped.
  for (const { path, target } of eachTarget(capability)) {
    target.candidates.forEach((c: Signal, i) => {
      if (c.confidence < 0 || c.confidence > 1) {
        findings.push({
          severity: "error",
          code: "CONFIDENCE_OUT_OF_RANGE",
          path: `${path}.candidates[${i}].confidence`,
          message: `confidence ${c.confidence} is outside 0..1; the schema does not constrain this but the resolver assumes it`,
        });
      }
    });
    if (target.minConfidence < 0 || target.minConfidence > 1) {
      findings.push({
        severity: "error",
        code: "MIN_CONFIDENCE_OUT_OF_RANGE",
        path: `${path}.minConfidence`,
        message: `minConfidence ${target.minConfidence} is outside 0..1`,
      });
    }
    // v1.1: signal ids are the address overlay patches use, so a duplicate id
    // within one target makes replace_signal unresolvable.
    const idsSeen = new Set<string>();
    target.candidates.forEach((c: Signal, i) => {
      if (idsSeen.has(c.id)) {
        findings.push({
          severity: "error",
          code: "DUPLICATE_SIGNAL_ID",
          path: `${path}.candidates[${i}].id`,
          message: `signal id "${c.id}" appears more than once in this target; patches address signals by id`,
        });
      }
      idsSeen.add(c.id);
    });
    if (target.candidates.length === 0) {
      findings.push({
        severity: "error",
        code: "EMPTY_CANDIDATES",
        path: `${path}.candidates`,
        message: "target has no candidate signals and can never resolve",
      });
    }
    // 5. A target whose every candidate is downweighted can only ever resolve
    //    under a very low bar. Worth surfacing at authoring time.
    if (
      target.candidates.length > 0 &&
      target.candidates.every((c) => c.stability !== "stable")
    ) {
      findings.push({
        severity: "warning",
        code: "NO_STABLE_SIGNAL",
        path: `${path}.candidates`,
        message: "no stable candidate; this target relies entirely on value_derived/positional signals",
      });
    }
  }

  // 6. retry is INVALID on a non-idempotent step. This is the worst bug latent
  //    in the v1 shape: re-dispatching a submit that already created a record.
  capability.steps.forEach((s, i) => {
    if (s.retry !== undefined && !s.idempotent) {
      findings.push({
        severity: "error",
        code: "RETRY_ON_NON_IDEMPOTENT_STEP",
        path: `steps[${i}].retry`,
        message: `step ${s.index} declares retry but idempotent is false; re-running it could duplicate its effect`,
      });
    }
    // A step that is safe to retry but carries no retry block is fine (retry is
    // optional); the reverse is not.
  });

  // 7. A fill/select whose ValueRef names an input that does not exist.
  capability.steps.forEach((s, i) => {
    const a = s.action;
    if ((a.kind === "fill" || a.kind === "select") && a.value.from === "input") {
      if (!Object.prototype.hasOwnProperty.call(capability.contract.inputs, a.value.name)) {
        findings.push({
          severity: "error",
          code: "UNKNOWN_INPUT_REF",
          path: `steps[${i}].action.value.name`,
          message: `references input "${a.value.name}" which the contract does not declare`,
        });
      }
    }
    // 8. An extract whose `into` is not a declared output.
    if (a.kind === "extract" && !Object.prototype.hasOwnProperty.call(capability.contract.outputs, a.into)) {
      findings.push({
        severity: "error",
        code: "UNKNOWN_OUTPUT_REF",
        path: `steps[${i}].action.into`,
        message: `extracts into "${a.into}" which the contract does not declare as an output`,
      });
    }
  });

  // 9b. An EMPTY checkpoint passes vacuously.
  //
  //     `evaluateAll([])` finds no failure and no inconclusive, so it returns
  //     "pass" — which is right for a list of assertions and wrong for a
  //     CHECKPOINT, where an empty list means the run's success condition is
  //     "nothing". zod requires the key, not its contents, so `checkpoint: []`
  //     validates and then always succeeds. Same for a step's postcondition,
  //     whose schema comment reads "REQUIRED — every step is checkpointed":
  //     required is enforced as "the key is present", not "it asserts something".
  if (capability.checkpoint.length === 0) {
    findings.push({
      severity: "error",
      code: "EMPTY_CHECKPOINT",
      path: "checkpoint",
      message:
        "checkpoint is empty, so every run passes it vacuously; a capability with no success condition cannot fail at the end",
    });
  }
  capability.steps.forEach((s, i) => {
    if (s.postcondition.length === 0) {
      findings.push({
        severity: "warning",
        code: "EMPTY_POSTCONDITION",
        path: `steps[${i}].postcondition`,
        message: `step ${s.index} asserts nothing after acting; the schema requires the field but not its contents, so this step is checkpointed by nothing`,
      });
    }
  });

  // 9c. An assertion pattern that does not compile.
  //
  //     `text_matches` compiles its pattern with `new RegExp` at REPLAY time and
  //     `path_matches` at evaluation time. A malformed one throws a SyntaxError
  //     out of the executor, which catches only Refusal — so a bad artifact
  //     crashes the run instead of producing a failure arm. Caught here, at
  //     authoring time, where a bad pattern is a fixable mistake rather than an
  //     unhandled exception. inputs.ts guards the identical hazard on the
  //     caller-input side with INVALID_PATTERN.
  const checkPattern = (pattern: string, path: string) => {
    try {
      new RegExp(pattern);
    } catch (e) {
      findings.push({
        severity: "error",
        code: "INVALID_ASSERTION_PATTERN",
        path,
        message: `pattern ${JSON.stringify(pattern)} is not a valid regular expression (${String((e as Error).message)}); it would throw at replay time rather than fail`,
      });
    }
  };
  const eachAssertion = (as: readonly Assertion[] | undefined, base: string) => {
    (as ?? []).forEach((a, i) => {
      if (a.kind === "text_matches") checkPattern(a.pattern, `${base}[${i}].pattern`);
    });
  };
  capability.steps.forEach((s, i) => {
    eachAssertion(s.precondition, `steps[${i}].precondition`);
    eachAssertion(s.postcondition, `steps[${i}].postcondition`);
  });
  eachAssertion(capability.checkpoint, "checkpoint");
  capability.watchers.forEach((w, i) => {
    if (w.detect.kind === "text_matches") checkPattern(w.detect.pattern, `watchers[${i}].detect.pattern`);
  });

  // 9d. A capability declared risk:read whose steps look like commits.
  //
  //     `decideIdempotence` short-circuits on risk:read and marks every step
  //     idempotent BEFORE the commit rules run — correct for a genuine read
  //     (opening a record from a list gains a socid because we navigated to a
  //     card, not because we made one), and load-bearing on a mis-declaration:
  //     every step becomes retryable, including a submit, which is the exact
  //     combination RETRY_ON_NON_IDEMPOTENT_STEP exists to make impossible.
  //     The declaration is the author's, so cross-check it against the same
  //     evidence the compiler already had and then discarded.
  if (capability.contract.risk === "read") {
    capability.steps.forEach((s, i) => {
      const name = s.target?.candidates.find((c) => c.family === "dom_name") as { value: string } | undefined;
      if (s.action.kind === "click" && name !== undefined && COMMIT_CONTROL_NAMES.test(name.value)) {
        findings.push({
          severity: "warning",
          code: "READ_CAPABILITY_COMMIT_CONTROL",
          path: `steps[${i}]`,
          message:
            `capability declares risk:read, but step ${s.index} clicks a control named "${name.value}", which names a commit action. ` +
            `risk:read makes every step idempotent and retryable without further checks — if this really writes, the declaration is wrong.`,
        });
      }
    });
  }

  // 10. Required outputs never produced by any extract step.
  const extracted = new Set(
    capability.steps.flatMap((s) => (s.action.kind === "extract" ? [s.action.into] : [])),
  );
  for (const [name, spec] of Object.entries(capability.contract.outputs)) {
    if (spec.required && !extracted.has(name)) {
      findings.push({
        severity: "warning",
        code: "OUTPUT_NEVER_PRODUCED",
        path: `contract.outputs.${name}`,
        message: `required output "${name}" is not produced by any extract step`,
      });
    }
  }

  return findings;
}

export function checkOverlayIntegrity(overlay: CapabilityOverlay, base?: Capability): Finding[] {
  const findings: Finding[] = [];

  if (base !== undefined) {
    if (overlay.baseId !== base.id) {
      findings.push({
        severity: "error",
        code: "OVERLAY_BASE_MISMATCH",
        path: "baseId",
        message: `overlay targets "${overlay.baseId}" but was applied to "${base.id}"`,
      });
    }
    if (overlay.baseVersion !== base.version) {
      findings.push({
        severity: "error",
        code: "OVERLAY_VERSION_MISMATCH",
        path: "baseVersion",
        message: `overlay targets version ${overlay.baseVersion} but base is version ${base.version}; artifacts are immutable so this overlay must be re-pinned`,
      });
    }
  }

  overlay.patches.forEach((p, i) => {
    if (p.op === "replace_signal" || p.op === "replace_path" || p.op === "disable_step") {
      if (base !== undefined && !base.steps.some((s) => s.index === p.stepIndex)) {
        findings.push({
          severity: "error",
          code: "PATCH_UNKNOWN_STEP",
          path: `patches[${i}].stepIndex`,
          message: `patch targets step ${p.stepIndex} which does not exist in the base`,
        });
      }
    }

    if (p.op === "replace_signal" && base !== undefined) {
      const step = base.steps.find((s) => s.index === p.stepIndex);
      const matching = step?.target?.candidates.filter((c) => c.id === p.signalId) ?? [];
      if (matching.length === 0) {
        findings.push({
          severity: "error",
          code: "PATCH_NO_MATCHING_SIGNAL",
          path: `patches[${i}].signalId`,
          message: `no candidate with id "${p.signalId}" on step ${p.stepIndex} to replace`,
        });
      }
      // v1.1 killed PATCH_AMBIGUOUS_SIGNAL: ids are unique within a target
      // (DUPLICATE_SIGNAL_ID), so a signalId can never match two candidates.
      if (matching.length === 1 && p.with.id !== p.signalId) {
        findings.push({
          severity: "warning",
          code: "PATCH_RENAMES_SIGNAL",
          path: `patches[${i}].with.id`,
          message: `replacement id "${p.with.id}" differs from "${p.signalId}"; later patches addressing the old id will no longer resolve`,
        });
      }
    }

    if (p.op === "replace_path" && base !== undefined) {
      const step = base.steps.find((s) => s.index === p.stepIndex);
      if (step !== undefined && step.action.kind !== "navigate") {
        findings.push({
          severity: "error",
          code: "PATCH_PATH_ON_NON_NAVIGATE",
          path: `patches[${i}]`,
          message: `replace_path targets step ${p.stepIndex} whose action is "${step.action.kind}", not "navigate"`,
        });
      }
    }
  });

  return findings;
}

export const errorsOnly = (findings: Finding[]): Finding[] =>
  findings.filter((f) => f.severity === "error");
