/**
 * Runtime validation at the boundary. Mirrors schema.ts EXACTLY.
 *
 * Drift is prevented by the mutual-assignability assertions at the bottom of
 * this file, which are checked by `npm run typecheck`. See NOTES.md §"Zod
 * drift check" for why mutual assignability rather than strict nominal
 * equality (TS models `SignalBase & {...}` and a flattened object as distinct
 * types even when they have identical members; that is a representation
 * artifact, not drift).
 *
 * The cross-field invariants that a plain shape cannot express
 * (business_outcome ⇒ outcomeCode, recoverable ⇒ recovery) are enforced with
 * .superRefine on WatcherZ so they fail at the boundary, not deep in replay.
 */
import { z } from "zod";
import type { AppProfile } from "./profile";
import type {
  Action,
  AppIdentity,
  Assertion,
  Capability,
  CapabilityOverlay,
  Contract,
  EvidenceRef,
  NumberLocale,
  OutcomeSpec,
  ParamSpec,
  Patch,
  Provenance,
  ReplayResult,
  RiskClass,
  Signal,
  SignalBase,
  SignalFamily,
  SignalStability,
  SignalValue,
  Step,
  Target,
  ValueRef,
  Watcher,
} from "./schema";

export const RiskClassZ = z.enum(["read", "reversible_write", "irreversible"]);

export const ParamSpecZ = z.object({
  type: z.enum(["string", "number", "integer", "boolean"]),
  required: z.boolean(),
  description: z.string(),
  sensitivity: z.enum(["public", "internal", "restricted"]),
  pattern: z.string().optional(),
  minimum: z.number().optional(),
  maximum: z.number().optional(),
});

export const OutcomeSpecZ = z.object({
  code: z.string(),
  description: z.string(),
});

export const AppIdentityZ = z.object({
  product: z.string(),
  variant: z.string().optional(),
  versionObserved: z.string(),
  entryPath: z.string(),
});

export const ContractZ = z.object({
  inputs: z.record(z.string(), ParamSpecZ),
  outputs: z.record(z.string(), ParamSpecZ),
  outcomes: z.array(OutcomeSpecZ),
  risk: RiskClassZ,
});

export const ValueRefZ = z.discriminatedUnion("from", [
  z.object({ from: z.literal("input"), name: z.string() }),
  z.object({ from: z.literal("literal"), value: z.union([z.string(), z.number()]) }),
]);

export const NumberLocaleZ = z.enum(["dot_decimal", "comma_decimal"]);

export const ActionZ = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("navigate"), path: z.string() }),
  z.object({ kind: z.literal("click") }),
  z.object({ kind: z.literal("fill"), value: ValueRefZ }),
  z.object({ kind: z.literal("select"), value: ValueRefZ }),
  z.object({
    kind: z.literal("extract"),
    into: z.string(),
    coerce: z.enum(["string", "number", "integer"]),
    locale: NumberLocaleZ.optional(),
  }),
  z.object({ kind: z.literal("waitFor") }),
]);

export const SignalStabilityZ = z.enum(["stable", "value_derived", "positional"]);

/** confidence is bounded HERE (the TS type cannot express a range). An
 *  out-of-range confidence would clear every minConfidence and silently defeat
 *  the refusal mechanism, so this is a hard reject at the boundary. */
export const SignalBaseZ = z.object({
  id: z.string().min(1),
  confidence: z.number().min(0).max(1),
  stability: SignalStabilityZ,
  note: z.string(),
});

/** Payload-only shapes, shared by SignalValue (perceived) and Signal (stored)
 *  so the two can never drift apart from each other either. */
const SIGNAL_PAYLOADS = {
  dom_id: { family: z.literal("dom_id"), value: z.string() },
  dom_name: { family: z.literal("dom_name"), value: z.string() },
  ax_role_name: { family: z.literal("ax_role_name"), role: z.string(), name: z.string() },
  label_proximity: { family: z.literal("label_proximity"), labelText: z.string() },
  structural_path: { family: z.literal("structural_path"), path: z.string() },
  coordinates: { family: z.literal("coordinates"), x: z.number(), y: z.number() },
} as const;

/** What an adapter emits. No id, confidence, stability or note. */
export const SignalValueZ = z.discriminatedUnion("family", [
  z.object(SIGNAL_PAYLOADS.dom_id),
  z.object(SIGNAL_PAYLOADS.dom_name),
  z.object(SIGNAL_PAYLOADS.ax_role_name),
  z.object(SIGNAL_PAYLOADS.label_proximity),
  z.object(SIGNAL_PAYLOADS.structural_path),
  z.object(SIGNAL_PAYLOADS.coordinates),
]);

export const SIGNAL_FAMILIES = [
  "dom_id",
  "dom_name",
  "ax_role_name",
  "label_proximity",
  "structural_path",
  "coordinates",
] as const;

export const SignalFamilyZ = z.enum(SIGNAL_FAMILIES);

/** What an artifact stores: the same payloads plus the compiler's judgement. */
export const SignalZ = z.discriminatedUnion("family", [
  SignalBaseZ.extend(SIGNAL_PAYLOADS.dom_id),
  SignalBaseZ.extend(SIGNAL_PAYLOADS.dom_name),
  SignalBaseZ.extend(SIGNAL_PAYLOADS.ax_role_name),
  SignalBaseZ.extend(SIGNAL_PAYLOADS.label_proximity),
  SignalBaseZ.extend(SIGNAL_PAYLOADS.structural_path),
  SignalBaseZ.extend(SIGNAL_PAYLOADS.coordinates),
]);

export const TargetZ = z.object({
  description: z.string(),
  candidates: z.array(SignalZ),
  resolution: z.enum(["highest_score", "require_consensus"]),
  // Bounded for the same reason as confidence: the two are compared directly.
  minConfidence: z.number().min(0).max(1),
});

export const AssertionZ = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("path_matches"), pattern: z.string() }),
  z.object({ kind: z.literal("element_present"), target: TargetZ }),
  z.object({ kind: z.literal("element_absent"), target: TargetZ }),
  z.object({ kind: z.literal("text_matches"), target: TargetZ, pattern: z.string() }),
  z.object({ kind: z.literal("count_at_least"), target: TargetZ, n: z.number() }),
  z.object({ kind: z.literal("count_equals"), target: TargetZ, n: z.number() }),
]);

export const CaptureZ = z.object({ from: z.literal("url_param"), param: z.string().min(1) });

export const StepZ = z.object({
  index: z.number(),
  intent: z.string(),
  action: ActionZ,
  target: TargetZ.optional(),
  precondition: z.array(AssertionZ).optional(),
  postcondition: z.array(AssertionZ),
  idempotent: z.boolean(),
  onFail: z.enum(["fail", "escalate"]),
  retry: z
    .object({ attempts: z.number().int().min(1), backoffMs: z.number().min(0) })
    .optional(),
  capture: z.record(CaptureZ).optional(),
});

/**
 * Base shape, before the cross-field invariants. Kept separate so the
 * type-level drift check compares structure without superRefine's brand.
 */
export const WatcherShapeZ = z.object({
  name: z.string(),
  detect: AssertionZ,
  classify: z.enum(["business_outcome", "recoverable", "hard_failure"]),
  outcomeCode: z.string().optional(),
  recovery: z
    .object({
      action: ActionZ,
      target: TargetZ.optional(),
      maxAttempts: z.number(),
      onExhausted: z.enum(["fail", "escalate"]),
    })
    .optional(),
  escalate: z.boolean().optional(),
});

/**
 * INVARIANTS (schema brief):
 *   classify === "business_outcome" REQUIRES outcomeCode
 *   classify === "recoverable"      REQUIRES recovery with a FINITE maxAttempts
 * "Finite" is enforced literally: a non-integer, <1, or Infinity maxAttempts is
 * rejected. An unbounded retry is the failure mode this invariant exists to stop.
 */
export const WatcherZ = WatcherShapeZ.superRefine((w, ctx) => {
  if (w.classify === "business_outcome" && (w.outcomeCode === undefined || w.outcomeCode === "")) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["outcomeCode"],
      message: 'classify "business_outcome" requires outcomeCode',
    });
  }
  if (w.classify === "recoverable") {
    if (w.recovery === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["recovery"],
        message: 'classify "recoverable" requires recovery',
      });
    } else if (!Number.isInteger(w.recovery.maxAttempts) || w.recovery.maxAttempts < 1) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["recovery", "maxAttempts"],
        message: "recovery.maxAttempts must be a finite integer >= 1",
      });
    }
  }
});

export const ProvenanceZ = z.object({
  discoveredAt: z.string(),
  runId: z.string(),
  model: z.string(),
  compilerVersion: z.string(),
  humanEdited: z.boolean(),
});

export const CapabilityZ = z.object({
  schema: z.literal("capability/v1"),
  id: z.string(),
  version: z.number(),
  title: z.string(),
  description: z.string(),
  app: AppIdentityZ,
  contract: ContractZ,
  steps: z.array(StepZ),
  checkpoint: z.array(AssertionZ),
  watchers: z.array(WatcherZ),
  provenance: ProvenanceZ,
  approval: z.enum(["draft", "approved"]),
});

export const PatchZ = z.discriminatedUnion("op", [
  z.object({
    op: z.literal("replace_signal"),
    stepIndex: z.number(),
    signalId: z.string().min(1),
    with: SignalZ,
  }),
  z.object({ op: z.literal("replace_path"), stepIndex: z.number(), path: z.string() }),
  z.object({ op: z.literal("add_watcher"), watcher: WatcherZ }),
  z.object({ op: z.literal("disable_step"), stepIndex: z.number(), reason: z.string() }),
]);

export const CapabilityOverlayZ = z.object({
  schema: z.literal("overlay/v1"),
  baseId: z.string(),
  baseVersion: z.number(),
  variant: z.string(),
  patches: z.array(PatchZ),
});

export const AppProfileZ = z.object({
  schema: z.literal("app-profile/v1"),
  product: z.string(),
  versionObserved: z.string(),
  watchers: z.array(WatcherZ),
  outcomes: z.array(OutcomeSpecZ),
});

export const EvidenceRefZ = z.object({ runId: z.string(), path: z.string() });

export const ReplayResultZ = z.discriminatedUnion("status", [
  z.object({
    status: z.literal("success"),
    outputs: z.record(z.string(), z.unknown()),
    evidence: EvidenceRefZ,
  }),
  z.object({
    status: z.literal("outcome"),
    code: z.string(),
    detail: z.string(),
    evidence: EvidenceRefZ,
  }),
  z.object({
    status: z.literal("escalated"),
    interventionId: z.string(),
    step: z.number(),
    reason: z.string(),
    evidence: EvidenceRefZ,
  }),
  z.object({
    status: z.literal("failure"),
    step: z.number(),
    expected: z.string(),
    observed: z.string(),
    evidence: EvidenceRefZ,
  }),
]);

/* ------------------------------------------------------------------ */
/* Drift guard — compile-time. `npm run typecheck` fails if these break. */
/* ------------------------------------------------------------------ */

/** `[A] extends [B]` (tuple-wrapped) prevents distribution over unions, which
 *  would otherwise let a broken union member hide behind a passing one. */
type Assignable<A, B> = [A] extends [B] ? true : false;
type Mutual<A, B> = Assignable<A, B> extends true
  ? Assignable<B, A> extends true
    ? true
    : false
  : false;

/** Assigning `true` to a `false` type is a compile error — that is the test. */
const assertMutual = <A, B>(_ok: Mutual<A, B>): void => void 0;

assertMutual<z.infer<typeof RiskClassZ>, RiskClass>(true);
assertMutual<z.infer<typeof ParamSpecZ>, ParamSpec>(true);
assertMutual<z.infer<typeof OutcomeSpecZ>, OutcomeSpec>(true);
assertMutual<z.infer<typeof AppIdentityZ>, AppIdentity>(true);
assertMutual<z.infer<typeof ContractZ>, Contract>(true);
assertMutual<z.infer<typeof ValueRefZ>, ValueRef>(true);
assertMutual<z.infer<typeof ActionZ>, Action>(true);
assertMutual<z.infer<typeof NumberLocaleZ>, NumberLocale>(true);
assertMutual<z.infer<typeof SignalStabilityZ>, SignalStability>(true);
assertMutual<z.infer<typeof SignalBaseZ>, SignalBase>(true);
assertMutual<z.infer<typeof SignalValueZ>, SignalValue>(true);
assertMutual<z.infer<typeof SignalZ>, Signal>(true);
assertMutual<z.infer<typeof SignalFamilyZ>, SignalFamily>(true);
assertMutual<z.infer<typeof TargetZ>, Target>(true);
assertMutual<z.infer<typeof AssertionZ>, Assertion>(true);
assertMutual<z.infer<typeof StepZ>, Step>(true);
assertMutual<z.infer<typeof WatcherShapeZ>, Watcher>(true);
assertMutual<z.infer<typeof WatcherZ>, Watcher>(true);
assertMutual<z.infer<typeof ProvenanceZ>, Provenance>(true);
assertMutual<z.infer<typeof CapabilityZ>, Capability>(true);
assertMutual<z.infer<typeof PatchZ>, Patch>(true);
assertMutual<z.infer<typeof CapabilityOverlayZ>, CapabilityOverlay>(true);
assertMutual<z.infer<typeof AppProfileZ>, AppProfile>(true);
assertMutual<z.infer<typeof EvidenceRefZ>, EvidenceRef>(true);
assertMutual<z.infer<typeof ReplayResultZ>, ReplayResult>(true);

/* ------------------------------------------------------------------ */
/* Boundary parse helpers                                              */
/* ------------------------------------------------------------------ */

export function parseCapability(input: unknown): Capability {
  return CapabilityZ.parse(input) as Capability;
}

export function parseOverlay(input: unknown): CapabilityOverlay {
  return CapabilityOverlayZ.parse(input) as CapabilityOverlay;
}

export type ParseOutcome<T> =
  | { ok: true; value: T }
  | { ok: false; issues: { path: string; message: string }[] };

function toOutcome<T>(r: z.SafeParseReturnType<unknown, T>): ParseOutcome<T> {
  if (r.success) return { ok: true, value: r.data };
  return {
    ok: false,
    issues: r.error.issues.map((i) => ({ path: i.path.join("."), message: i.message })),
  };
}

export function safeParseCapability(input: unknown): ParseOutcome<Capability> {
  return toOutcome(CapabilityZ.safeParse(input) as z.SafeParseReturnType<unknown, Capability>);
}

export function safeParseAppProfile(input: unknown): ParseOutcome<AppProfile> {
  return toOutcome(AppProfileZ.safeParse(input) as z.SafeParseReturnType<unknown, AppProfile>);
}

export function safeParseOverlay(input: unknown): ParseOutcome<CapabilityOverlay> {
  return toOutcome(
    CapabilityOverlayZ.safeParse(input) as z.SafeParseReturnType<unknown, CapabilityOverlay>,
  );
}
