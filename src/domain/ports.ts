/**
 * Ports — TYPES ONLY. No implementations live here or anywhere in src/domain
 * except test fakes. Adapters (Playwright, filesystem, HTTP) come later and
 * depend inward on these.
 *
 * NOTE: the authoritative schema defines the artifact but not Observation /
 * ActionResult, which are port-level concerns. I authored the minimal versions
 * below; see NOTES.md §"Types I had to author".
 */
import type { EvidenceRef, SignalFamily, SignalValue } from "./schema";

/* ------------------------------------------------------------------ */
/* Perception                                                          */
/* ------------------------------------------------------------------ */

/**
 * One element as perceived by the Surface.
 *
 * `signals` are SignalValues — family + payload, nothing else. An adapter has
 * no basis for an id, a confidence or a stability, so the type does not offer
 * anywhere to put one. The resolver matches a Target's stored Signals against
 * these by family + payload, so the vocabulary is shared without the judgement
 * leaking into perception.
 *
 * Adapters should emit EVERY family they can obtain for an element, not just
 * the strongest: the adapter reports, the resolver scores.
 *
 * `handle` is opaque and adapter-scoped. The domain never interprets it; it
 * only passes it back to the Surface. That keeps CSS/XPath/AX-node-id out of
 * the core.
 */
export interface ObservedElement {
  handle: string;
  signals: SignalValue[];
  /** Visible text, when the adapter can cheaply supply it. Used by text_matches. */
  text?: string;
}

/**
 * What the adapter did to the page to produce `elements`.
 *
 * REPORTED, NOT ENFORCED. The domain does not cap, filter or re-order; it
 * records what perception chose so a reviewer can see whether the observation a
 * decision was made from was complete. Optional because a Surface that returns
 * everything it sees has nothing to declare — an absent report means "no
 * summarisation happened", which is different from "summarisation happened and
 * I am not telling you".
 */
export interface PerceptionSummary {
  /** Elements matching the adapter's addressable selector, before filtering. */
  addressable: number;
  /** Dropped for living inside a navigation/header/footer/toolbar region. */
  excludedAsChrome: number;
  /** Offered to the caller, ranked. Not yet capped — capping is the consumer's. */
  kept: number;
  byTier?: Record<string, number>;
}

export interface Observation {
  url: string;
  title: string;
  elements: ObservedElement[];
  capturedAt: string;
  perception?: PerceptionSummary;
}

/* ------------------------------------------------------------------ */
/* Surface                                                             */
/* ------------------------------------------------------------------ */

/** What the executor asks the Surface to do, once a Target is resolved. */
export type SurfaceAction =
  | { kind: "navigate"; path: string }
  | { kind: "click"; handle: string }
  | { kind: "fill"; handle: string; value: string | number }
  | { kind: "select"; handle: string; value: string | number }
  | { kind: "read"; handle: string }
  | { kind: "waitFor"; handle?: string };

export type ActionResult =
  | { ok: true; /** populated for `read` */ value?: string }
  | { ok: false; reason: string; retryable: boolean };

export interface WaitCondition {
  timeoutMs: number;
  settle: "load" | "networkidle" | "element";
  handle?: string;
}

/**
 * Per-family multipliers DECLARED BY THE ADAPTER. This is the heterogeneity
 * seam: a Playwright/Dolibarr adapter ranks dom_id highest and ax_role_name
 * low; a desktop-automation adapter would invert that. The resolver applies
 * whatever it is given and knows nothing about either.
 */
export type FamilyWeights = Record<SignalFamily, number>;

export interface SurfaceProfile {
  /** Identifies the adapter in evidence. */
  adapter: string;
  /**
   * Where a relative path resolves to on this surface, e.g.
   * `http://localhost:8080`. The domain does not treat this as configuration it
   * may use — it is passed to the allowlist check so that "which host would
   * this navigate reach" is answerable without the domain learning a base URL.
   */
  origin: string;
  familyWeights: FamilyWeights;
  /** Families this adapter cannot obtain at all, for honest reporting. */
  unobtainable: SignalFamily[];
}

export interface Surface {
  readonly profile: SurfaceProfile;
  perceive(): Promise<Observation>;
  act(action: SurfaceAction): Promise<ActionResult>;
  waitFor(condition: WaitCondition): Promise<ActionResult>;
}

/* ------------------------------------------------------------------ */
/* Store                                                               */
/* ------------------------------------------------------------------ */

import type { Capability, CapabilityOverlay } from "./schema";

export interface Store {
  loadCapability(id: string, version: number): Promise<Capability | undefined>;
  saveCapability(capability: Capability): Promise<void>;
  loadOverlay(baseId: string, baseVersion: number, variant: string): Promise<CapabilityOverlay | undefined>;
  saveOverlay(overlay: CapabilityOverlay): Promise<void>;
}

/* ------------------------------------------------------------------ */
/* Operator — human-in-the-loop                                        */
/* ------------------------------------------------------------------ */

/**
 * Everything a human needs in order to act on an intervention, and nothing they
 * do not.
 *
 * The brief asks for which capability/goal, the current step, the current state,
 * and why it stopped. `currentUrl` is the fourth item and the one that is easy
 * to leave out: a human fixing a lapsed session has to know **where to come
 * back to**, because logging in lands them on the application's home page, not
 * where the run was. Without it the operator can fix the problem and still
 * strand the run.
 */
export interface InterventionContext {
  runId: string;
  capabilityId: string;
  /** The capability's own description — what the run was trying to achieve. */
  goal: string;
  step: number;
  reason: string;
  /** Where the session was when control was ceded. Redacted (path + param
   *  names, no values) — the human needs the screen, not the record id. */
  currentUrl: string;
  /**
   * Richer signal for the human: screenshot and DOM snapshot, captured BEFORE
   * control is ceded.
   *
   * The ordering is not incidental. spike-handoff §7: screenshots are
   * unredactable and a screenshot taken during a human-controlled window
   * captures whatever the human has typed. Capturing while automation still
   * holds the session is the only point at which the contents are ours.
   */
  evidence: EvidenceRef[];
  /** Already redacted by the time it reaches the port. */
  detail: Record<string, unknown>;
}

/**
 * A human action observed during a handoff window. FIELD IDENTIFIERS ONLY —
 * spike-handoff established that keystrokes are the value, so this type has
 * deliberately nowhere to put one.
 */
export interface HumanAction {
  at: string;
  kind: "click" | "input_began" | "change" | "submit" | "navigate";
  fieldName?: string;
  descriptor?: string;
  url?: string;
}

export interface Operator {
  raiseIntervention(ctx: InterventionContext): Promise<{ interventionId: string }>;
  /**
   * Resolves ONLY on an explicit human handback signal.
   *
   * MUST NEVER RESOLVE ON IDLENESS. spike-handoff §4 measured both signals and
   * they are complementary, not interchangeable: the sentinel says "I am done",
   * the activity clock says "nothing is happening". A human reading a long page
   * is idle and not done; a human who closes the laptop is done and never
   * signals. An idle timeout is a legitimate backstop and must be surfaced as a
   * timeout, never mistaken for consent to resume.
   *
   * Returns what the human did, so the executor can put it in the run's
   * evidence — descriptors and field names only, never values.
   */
  awaitHandback(interventionId: string): Promise<{ acceptedAt: string; humanActions: HumanAction[] }>;
  recordHumanActions(interventionId: string, actions: HumanAction[]): Promise<void>;
}

/* ------------------------------------------------------------------ */
/* Evidence                                                            */
/* ------------------------------------------------------------------ */

export type EvidenceEvent = {
  at: string;
  kind:
    | "step_started"
    | "action_dispatched"
    | "watcher_fired"
    | "postcondition_evaluated"
    | "checkpoint_evaluated"
    | "resolver_refused"
    | "resolver_resolved"
    | "window_suspect"
    | "ownership_refused"
    | "policy_refused"
    | "allowlist_refused"
    | "diagnostics_captured"
    | "capture_recorded"
    | "intervention_raised"
    | "control_ceded"
    | "human_actions_recorded"
    | "control_resumed"
    | "run_finished";
  step?: number;
  /** MUST have passed through redaction.ts before construction. */
  fields: Record<string, unknown>;
};

export interface EvidenceBlob {
  contentType: string;
  /** Opaque bytes. Screenshots are unredactable (spike-handoff §7) — the
   *  caller is responsible for not capturing during human-controlled windows. */
  bytes: Uint8Array;
}

export interface Evidence {
  record(runId: string, event: EvidenceEvent): Promise<void>;
  capture(runId: string, blob: EvidenceBlob): Promise<EvidenceRef>;
  /**
   * Capture whatever richer diagnostic signal this surface can produce —
   * screenshot, DOM snapshot, trace.
   *
   * Separate from `capture()` because of a layering problem that only became
   * obvious once something had to call it: `capture()` takes BYTES, and the
   * domain cannot produce bytes. It has no browser and no screen. So the domain
   * could never invoke the one method that existed for exactly this purpose,
   * and in practice never did — `Evidence.capture` had zero callers.
   *
   * The split puts the decision where the knowledge is. **The domain decides
   * WHEN** (on failure and on escalation, where a human will need to see the
   * page); **the adapter decides WHAT** it is able to capture.
   *
   * Returning an empty array is legitimate: an adapter with no richer signal to
   * offer says so, rather than the domain having to know which adapters can.
   */
  captureDiagnostics(runId: string, reason: string): Promise<EvidenceRef[]>;
}
