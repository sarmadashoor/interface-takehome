/**
 * Test doubles. No browser, no network, no API key.
 *
 * These are the ONLY implementations of the ports in the repo — the domain
 * ships types only, as briefed.
 */
import type { OwnershipState } from "../../src/domain/ownership";
import type {
  ActionResult,
  Evidence,
  EvidenceBlob,
  EvidenceEvent,
  HumanAction,
  InterventionContext,
  ObservedElement,
  Observation,
  Operator,
  Surface,
  SurfaceAction,
  SurfaceProfile,
  WaitCondition,
} from "../../src/domain/ports";
import { NEUTRAL_FAMILY_WEIGHTS } from "../../src/domain/resolver";
import type { EvidenceRef, Signal, SignalValue } from "../../src/domain/schema";

/* ---------- tiny builders ---------- */

/**
 * `sv` builds a SignalValue — what a surface PERCEIVES. Note it has nowhere to
 * put an id, a confidence or a stability, which is the point of the v1.1 split:
 * no adapter, real or fake, can mint a synthetic id any more.
 */
export function sv(partial: Partial<SignalValue> & Pick<SignalValue, "family">): SignalValue {
  switch (partial.family) {
    case "dom_id":
      return { family: "dom_id", value: (partial as { value?: string }).value ?? "x" };
    case "dom_name":
      return { family: "dom_name", value: (partial as { value?: string }).value ?? "x" };
    case "ax_role_name":
      return {
        family: "ax_role_name",
        role: (partial as { role?: string }).role ?? "button",
        name: (partial as { name?: string }).name ?? "n",
      };
    case "label_proximity":
      return { family: "label_proximity", labelText: (partial as { labelText?: string }).labelText ?? "L" };
    case "structural_path":
      return { family: "structural_path", path: (partial as { path?: string }).path ?? "body > div" };
    case "coordinates":
      return { family: "coordinates", x: (partial as { x?: number }).x ?? 0, y: (partial as { y?: number }).y ?? 0 };
  }
}

/** `sig` builds a Signal — what an artifact STORES. Ids are explicit. */
let n = 0;
export function sig(partial: Partial<Signal> & Pick<Signal, "family">): Signal {
  const base = {
    id: (partial as { id?: string }).id ?? `c${++n}`,
    confidence: 0.9,
    stability: "stable" as const,
    note: "test",
  };
  switch (partial.family) {
    case "dom_id":
      return { ...base, ...(partial as object), family: "dom_id", value: (partial as { value?: string }).value ?? "x" } as Signal;
    case "dom_name":
      return { ...base, ...(partial as object), family: "dom_name", value: (partial as { value?: string }).value ?? "x" } as Signal;
    case "ax_role_name":
      return {
        ...base,
        ...(partial as object),
        family: "ax_role_name",
        role: (partial as { role?: string }).role ?? "button",
        name: (partial as { name?: string }).name ?? "n",
      } as Signal;
    case "label_proximity":
      return { ...base, ...(partial as object), family: "label_proximity", labelText: (partial as { labelText?: string }).labelText ?? "L" } as Signal;
    case "structural_path":
      return { ...base, ...(partial as object), family: "structural_path", path: (partial as { path?: string }).path ?? "body > div" } as Signal;
    case "coordinates":
      return { ...base, ...(partial as object), family: "coordinates", x: (partial as { x?: number }).x ?? 0, y: (partial as { y?: number }).y ?? 0 } as Signal;
  }
}

export function el(handle: string, signals: SignalValue[], text?: string): ObservedElement {
  return text === undefined ? { handle, signals } : { handle, signals, text };
}

export function obs(
  url: string,
  elements: ObservedElement[] = [],
  title = "t",
): Observation {
  return { url, title, elements, capturedAt: "2026-08-14T18:00:00.000Z" };
}

/* ---------- Surface ---------- */

export class FakeSurface implements Surface {
  /** Neutral profile: unit tests exercise the resolver's own policy, not an
   *  adapter's weighting. PlaywrightSurface supplies real weights. */
  readonly profile: SurfaceProfile = {
    adapter: "fake",
    origin: "http://fake.local",
    familyWeights: NEUTRAL_FAMILY_WEIGHTS,
    unobtainable: [],
  };

  /** Queue of observations; the LAST one repeats once exhausted. */
  private script: Observation[];
  /** handle -> value returned by a `read` action. */
  readonly reads: Record<string, string>;

  readonly acted: SurfaceAction[] = [];
  readonly perceiveCalls: string[] = [];
  /** Force act() to fail, once, for the given action kind. */
  failOn?: { kind: SurfaceAction["kind"]; reason: string; retryable: boolean };

  constructor(script: Observation[], reads: Record<string, string> = {}) {
    this.script = [...script];
    this.reads = reads;
  }

  /** Swap the remaining script — lets a test change the world mid-run. */
  setScript(next: Observation[]): void {
    this.script = [...next];
  }

  async perceive(): Promise<Observation> {
    const next = this.script.length > 1 ? this.script.shift()! : this.script[0]!;
    this.perceiveCalls.push(next.url);
    return next;
  }

  async act(action: SurfaceAction): Promise<ActionResult> {
    this.acted.push(action);
    if (this.failOn && this.failOn.kind === action.kind) {
      const f = this.failOn;
      this.failOn = undefined;
      return { ok: false, reason: f.reason, retryable: f.retryable };
    }
    if (action.kind === "read") {
      const v = this.reads[action.handle];
      return v === undefined ? { ok: true } : { ok: true, value: v };
    }
    return { ok: true };
  }

  async waitFor(_condition: WaitCondition): Promise<ActionResult> {
    return { ok: true };
  }
}

/* ---------- Evidence ---------- */

export class FakeEvidence implements Evidence {
  readonly events: { runId: string; event: EvidenceEvent }[] = [];
  readonly blobs: { runId: string; blob: EvidenceBlob }[] = [];

  async record(runId: string, event: EvidenceEvent): Promise<void> {
    this.events.push({ runId, event });
  }

  async capture(runId: string, blob: EvidenceBlob): Promise<EvidenceRef> {
    this.blobs.push({ runId, blob });
    return { runId, path: `runs/${runId}/blob-${this.blobs.length}` };
  }

  /** Records the REQUEST rather than fabricating bytes: a fake has no page to
   *  screenshot, and pretending otherwise would make the test assert nothing.
   *  What matters here is that the domain asked at the right moment. */
  readonly diagnostics: { runId: string; reason: string }[] = [];

  async captureDiagnostics(runId: string, reason: string): Promise<EvidenceRef[]> {
    this.diagnostics.push({ runId, reason });
    return [{ runId, path: `runs/${runId}/diagnostics-${this.diagnostics.length}` }];
  }

  /** Every field key that ever reached evidence, for redaction assertions. */
  allFieldKeys(): string[] {
    return this.events.flatMap((e) => Object.keys(e.event.fields));
  }

  /** Every field value that ever reached evidence, flattened to strings. */
  allFieldValues(): string[] {
    return this.events.flatMap((e) => Object.values(e.event.fields).map((v) => String(v)));
  }

  kinds(): string[] {
    return this.events.map((e) => e.event.kind);
  }
}

/* ---------- Operator ---------- */

export class FakeOperator implements Operator {
  readonly interventions: InterventionContext[] = [];
  readonly humanActions: { interventionId: string; actions: HumanAction[] }[] = [];
  private n = 0;

  /**
   * What this fake operator does when asked to take over.
   *
   * `"none"` is the DEFAULT and models the common case: an installation with no
   * operator available. `awaitHandback` throwing is how "nobody took over" is
   * expressed, and the executor turns it into a terminal `escalated` result.
   */
  constructor(
    private readonly behaviour: "none" | "takes-over" = "none",
    /** Drives ownership, because the adapter owns the machine, not the domain. */
    readonly ownership: { state: OwnershipState } = { state: "AUTOMATION" },
    /** Human actions the fake reports having observed during the window. */
    private readonly observed: HumanAction[] = [],
  ) {}

  async raiseIntervention(ctx: InterventionContext): Promise<{ interventionId: string }> {
    this.interventions.push(ctx);
    this.n += 1;
    if (this.behaviour === "takes-over") this.ownership.state = "HUMAN_ACTIVE";
    return { interventionId: `intervention-${this.n}` };
  }

  async awaitHandback(interventionId: string): Promise<{ acceptedAt: string; humanActions: HumanAction[] }> {
    if (this.behaviour === "none") {
      throw new Error(`no operator available for ${interventionId}`);
    }
    this.ownership.state = "AUTOMATION";
    return { acceptedAt: "2026-08-14T18:00:00.000Z", humanActions: [...this.observed] };
  }

  async recordHumanActions(interventionId: string, actions: HumanAction[]): Promise<void> {
    this.humanActions.push({ interventionId, actions });
  }
}

/* ---------- deterministic clock / ids ---------- */

export const fixedNow = (): string => "2026-08-14T18:00:00.000Z";
export const seqId = (): ((prefix: string) => string) => {
  let n = 0;
  return (prefix: string) => `${prefix}-${++n}`;
};
