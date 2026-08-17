/**
 * Capability artifact schema — v1.1
 * Rules: additive-only evolution (readers tolerate unknown fields, a
 * field's meaning is never repurposed); every union discriminated; no
 * I/O imports.
 *
 * v1.1 changes (see NOTES.md "Schema v1.1"):
 *   + SignalBase.id            required; patches address signals by id
 *   + Step.idempotent          required; gates step.retry
 *   + recovery.onExhausted     required; "retry 3x then get a human"
 *   + Action.extract.locale    optional; removes the separator guess
 *   - Step.onFail "retry"      REMOVED; step.retry alone drives retry
 *   ~ Patch.replace_signal     keys on signalId, no longer on family
 *
 * ADDITIVE-ONLY APPLIES TO RELEASED VERSIONS. v1 has never been released —
 * zero artifacts exist outside this repo's own fixtures — so v1.1's required
 * additions and the onFail narrowing did not break it. THE SCHEMA FREEZES AT
 * THE FIRST REAL DISCOVERY RUN; from that point additive-only holds without
 * exception. The `schema` literal stays "capability/v1" deliberately: it names
 * the released line, and nothing has been released yet.
 *
 * v1.1 also: split SignalValue (perceived) from Signal (stored), and added the
 * count_equals assertion.
 */

export interface Capability {
  schema: "capability/v1";
  id: string;              // stable callable name, "dolibarr.get_customer_summary"
  version: number;         // artifact revision; artifacts are immutable
  title: string;
  description: string;     // written for the CALLING AGENT, not a human

  app: AppIdentity;
  contract: Contract;

  steps: Step[];
  checkpoint: Assertion[];   // final success condition
  watchers: Watcher[];       // conditions possible at ANY step

  provenance: Provenance;
  approval: "draft" | "approved";   // gates unattended replay
}

export interface AppIdentity {
  product: string;          // vendor product shared across tenants
  variant?: string;         // absent = base artifact
  /** The app version this artifact was RECORDED against — provenance, and the
   *  first thing to check by hand when a replay starts failing. It is written
   *  by the compiler and read by nothing: version-based drift detection is NOT
   *  built. The comment here used to claim it was, which is worse than the gap
   *  it described. Drift is currently detected only at resolve time, as
   *  `no_candidates_matched`. */
  versionObserved: string;
  entryPath: string;        // relative; base URL is config, never baked in
}

export interface Contract {
  inputs: Record<string, ParamSpec>;    // KEYED RECORD, not an array
  outputs: Record<string, ParamSpec>;   // KEYED RECORD, not an array
  outcomes: OutcomeSpec[];  // business outcomes the caller must handle
  risk: RiskClass;
}

/** read → unattended. reversible_write → unattended if approved.
 *  irreversible → ALWAYS requires human confirmation, never unattended. */
export type RiskClass = "read" | "reversible_write" | "irreversible";

export interface ParamSpec {
  type: "string" | "number" | "integer" | "boolean";
  required: boolean;
  description: string;
  /** Drives redaction at CAPTURE time, not write time.
   *  "restricted" never reaches evidence, logs, or artifacts. */
  sensitivity: "public" | "internal" | "restricted";
  pattern?: string;
  minimum?: number;
  maximum?: number;
}

export interface OutcomeSpec {
  code: string;             // "NOT_FOUND", "PERMISSION_DENIED"
  description: string;
}

export interface Step {
  index: number;
  intent: string;                 // for review; unused at execution
  action: Action;
  target?: Target;                // hangs off the step, NOT a step kind
  precondition?: Assertion[];
  postcondition: Assertion[];     // REQUIRED — every step is checkpointed
  /** Is re-running this step safe? `retry` is INVALID unless this is true.
   *  Re-dispatching a submit on a reversible_write double-creates the record,
   *  which was the worst bug latent in the v1 shape. */
  idempotent: boolean;
  onFail: "fail" | "escalate";
  /** TRANSIENT-driven retry: the step was fine, the world blipped.
   *  Requires idempotent === true. The other (and only other) retry mechanism
   *  is Watcher.recovery, which is CONDITION-driven: a named condition was
   *  detected and has a specific remedy. Nothing else in the schema retries. */
  retry?: { attempts: number; backoffMs: number };
  /**
   * v1.2, ADDITIVE. Values this step PRODUCES, captured after it acts.
   *
   * Exists because a discovered flow can create a record and then need to come
   * back to it. A live run compiled `navigate /compta/facture/card.php?facid=471`
   * — the literal id of the invoice that run happened to create. Replayed, that
   * creates a new invoice and then navigates to someone else's. The id is not a
   * constant; it is a RESULT, and the artifact had no way to say so.
   *
   * Keyed by capture name. `Action.navigate.path` may then reference it as
   * `{name}` (see Action).
   */
  capture?: Record<string, Capture>;
}

/**
 * How a produced value is read back out of the surface after a step acts.
 *
 * Only `url_param` today, deliberately: it is the case that actually occurred,
 * it is unambiguous, and every alternative (read it from an element, parse it
 * out of rendered text) reintroduces the targeting problem this schema exists
 * to solve. A URL parameter after a commit is the application telling you the
 * identity of what it just made.
 */
export type Capture = { from: "url_param"; param: string };

export type Action =
  /**
   * `path` may contain `{name}` placeholders, resolved at replay time against
   * the run's captured values (Step.capture) and then the declared inputs, in
   * that order. An unresolved placeholder is a FAILURE, never a literal — a
   * navigate to a URL containing a stray brace is a silently wrong page.
   */
  | { kind: "navigate"; path: string }
  | { kind: "click" }
  | { kind: "fill"; value: ValueRef }
  | { kind: "select"; value: ValueRef }
  | {
      kind: "extract";
      into: string;
      coerce: "string" | "number" | "integer";
      /** Separator convention for numeric coercion. When absent the extractor
       *  infers, and REFUSES where inference is genuinely ambiguous ("1.234" is
       *  1234 under grouping and 1.234 under a decimal point). Refusing beats
       *  guessing — same house style as Target.minConfidence. */
      locale?: NumberLocale;
    }
  | { kind: "waitFor" };

/** Literals are scanned at compile time; no credential-shaped values persist. */
export type ValueRef =
  | { from: "input"; name: string }
  | { from: "literal"; value: string | number };

/** Deliberately NOT a BCP-47 tag: resolving one needs a locale database, which
 *  the domain may not import. These are the two separator conventions that
 *  actually disambiguate an ERP-rendered number. */
export type NumberLocale =
  | "dot_decimal"     // 1,234.50  — "." decimal, "," or space grouping
  | "comma_decimal";  // 1 234,50  — "," decimal, "." or space grouping

export interface Target {
  description: string;      // "the Ref field in the customer search panel"
  candidates: Signal[];     // ordered by compile-time score
  resolution: "highest_score" | "require_consensus";
  minConfidence: number;    // PER-TARGET; below this the resolver REFUSES
}

/** Machine-readable, not prose:
 *  value_derived → invalidates itself the moment the field is filled
 *  positional    → breaks on any layout change
 *  Resolver downweights both regardless of which adapter produced them. */
export type SignalStability = "stable" | "value_derived" | "positional";

/**
 * What a Surface PERCEIVES. Family plus its payload — nothing else.
 *
 * An adapter reports what it can see and has no basis for an id (there is
 * nothing to address), a confidence (it is not judging), a stability (that is a
 * property of the artifact's choice, not of the observation) or a note. Keeping
 * those OFF this type is what stops adapters minting synthetic ids.
 */
export type SignalValue =
  | { family: "dom_id"; value: string }
  | { family: "dom_name"; value: string }
  | { family: "ax_role_name"; role: string; name: string }
  | { family: "label_proximity"; labelText: string }
  | { family: "structural_path"; path: string }
  | { family: "coordinates"; x: number; y: number };

export type SignalFamily = SignalValue["family"];

/** The judgement a compiler adds on top of an observation. */
export interface SignalBase {
  /** Stable handle for this candidate, UNIQUE WITHIN ITS TARGET. Overlay
   *  patches address signals by this id: family alone cannot name one of two
   *  dom_id candidates, and holding several candidates of one family is both
   *  common and desirable. */
  id: string;
  /** 0..1 INCLUSIVE. TypeScript cannot express the bound; it is enforced in
   *  the zod mirror and in integrity.ts. An out-of-range value would sail past
   *  every minConfidence and silently defeat the refusal mechanism. */
  confidence: number;
  stability: SignalStability;
  note: string;             // compiler's reasoning — makes it reviewable
}

/** What an artifact STORES: an observation plus the compiler's judgement. */
export type Signal = SignalBase & SignalValue;

/** Assertion reuses Target DELIBERATELY. Checkpoints must locate elements
 *  too, and sharing the scored-candidate machinery means verification gets
 *  the same robustness treatment as action. Not an oversight. */
export type Assertion =
  | { kind: "path_matches"; pattern: string }
  | { kind: "element_present"; target: Target }
  | { kind: "element_absent"; target: Target }
  | { kind: "text_matches"; target: Target; pattern: string }
  | { kind: "count_at_least"; target: Target; n: number }
  /** EXACT count. Motivated by a real hole: count_at_least(1) is satisfied by
   *  two lines as happily as by one, so a duplicated submit would have sailed
   *  past the checkpoint that exists to catch it. Guarding the schema against
   *  the retry (Step.idempotent) closed one door; this closes the other. */
  | { kind: "count_equals"; target: Target; n: number };

/** Evaluated after EVERY action, before postconditions — this is how
 *  replay responds deliberately instead of blindly proceeding. */
export interface Watcher {
  name: string;
  detect: Assertion;
  classify: "business_outcome" | "recoverable" | "hard_failure";
  outcomeCode?: string;     // REQUIRED when classify === "business_outcome"
  /** REQUIRED when classify === "recoverable"; bounded.
   *  onExhausted decides the arm when the budget runs out: a transient 5xx that
   *  will not clear is usually a human's problem, not a silent failure. */
  recovery?: {
    action: Action;
    target?: Target;
    maxAttempts: number;
    onExhausted: "fail" | "escalate";
  };
  escalate?: boolean;       // hard failure may route to a human
}

export interface Provenance {
  discoveredAt: string;
  runId: string;
  model: string;
  compilerVersion: string;
  humanEdited: boolean;
}

/** Multi-tenant: overlays PATCH, never fork. */
export interface CapabilityOverlay {
  schema: "overlay/v1";
  baseId: string;
  baseVersion: number;
  variant: string;
  patches: Patch[];
}

export type Patch =
  | { op: "replace_signal"; stepIndex: number; signalId: string; with: Signal }
  | { op: "replace_path"; stepIndex: number; path: string }
  | { op: "add_watcher"; watcher: Watcher }
  | { op: "disable_step"; stepIndex: number; reason: string };

export interface EvidenceRef { runId: string; path: string }

/** FOUR arms deliberately. "escalated" is separate from "failure" because
 *  the caller's next move differs entirely: wait for a human, vs surface
 *  a bug. */
export type ReplayResult =
  | { status: "success"; outputs: Record<string, unknown>; evidence: EvidenceRef }
  | { status: "outcome"; code: string; detail: string; evidence: EvidenceRef }
  | { status: "escalated"; interventionId: string; step: number;
      reason: string; evidence: EvidenceRef }
  | { status: "failure"; step: number; expected: string;
      observed: string; evidence: EvidenceRef };
