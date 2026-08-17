import { describe, it, expect } from "vitest";
import type { Capability } from "../src/domain/schema";
import { checkCapabilityIntegrity, checkOverlayIntegrity, errorsOnly } from "../src/domain/integrity";
import { safeParseCapability, safeParseOverlay } from "../src/domain/schema.zod";
import getCustomerSummary from "../fixtures/legacy-hand-authored/dolibarr.get_customer_summary.v1.json";
import createDraftInvoice from "../fixtures/legacy-hand-authored/dolibarr.create_draft_invoice.v1.json";
import overlayV21 from "../fixtures/legacy-hand-authored/dolibarr.get_customer_summary.v21.overlay.json";

const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

function load(fixture: unknown): Capability {
  const r = safeParseCapability(fixture);
  if (!r.ok) throw new Error(`fixture invalid: ${JSON.stringify(r.issues)}`);
  return r.value;
}

describe("shipped fixtures are internally consistent", () => {
  it.each([
    ["get_customer_summary", getCustomerSummary],
    ["create_draft_invoice", createDraftInvoice],
  ])("%s has no integrity ERRORS", (_name, fixture) => {
    expect(errorsOnly(checkCapabilityIntegrity(load(fixture)))).toEqual([]);
  });

  it("the v21 overlay applies cleanly to its base", () => {
    const overlay = safeParseOverlay(overlayV21);
    if (!overlay.ok) throw new Error("overlay invalid");
    expect(errorsOnly(checkOverlayIntegrity(overlay.value, load(getCustomerSummary)))).toEqual([]);
  });
});

describe("outcome codes must be declared", () => {
  it("flags a watcher emitting an undeclared code", () => {
    const bad = clone(getCustomerSummary) as Record<string, unknown>;
    (bad["watchers"] as Record<string, unknown>[])[0]!["outcomeCode"] = "SURPRISE";
    const findings = checkCapabilityIntegrity(load(bad));
    expect(findings.some((f) => f.code === "UNDECLARED_OUTCOME")).toBe(true);
  });

  it("warns about a declared outcome no watcher can produce", () => {
    const bad = clone(getCustomerSummary) as Record<string, unknown>;
    (bad["contract"] as Record<string, unknown[]>)["outcomes"]!.push({ code: "NEVER", description: "d" });
    const findings = checkCapabilityIntegrity(load(bad));
    expect(findings.some((f) => f.code === "UNREACHABLE_OUTCOME")).toBe(true);
  });
});

describe("v1.1: confidence is bounded in BOTH places", () => {
  const withConfidence = (c: number) => {
    const bad = clone(getCustomerSummary) as Record<string, unknown>;
    const step = (bad["steps"] as Record<string, unknown>[])[1]!;
    ((step["target"] as Record<string, unknown>)["candidates"] as Record<string, unknown>[])[0]!["confidence"] = c;
    return bad;
  };

  it("zod now REJECTS it at the boundary (v1 accepted it)", () => {
    expect(safeParseCapability(withConfidence(5)).ok).toBe(false);
  });

  it("integrity still catches it, for artifacts built in memory that bypass zod", () => {
    // Defence in depth: the executor takes a Capability, not an unknown, so an
    // in-process caller can hand it an out-of-range confidence without ever
    // passing through the parser.
    const built = { ...load(getCustomerSummary) };
    built.steps = clone(built.steps);
    built.steps[1]!.target!.candidates[0]!.confidence = 5;
    expect(checkCapabilityIntegrity(built).some((f) => f.code === "CONFIDENCE_OUT_OF_RANGE")).toBe(true);
  });
});

describe("v1.1: signal ids must be unique within a target", () => {
  it("flags a duplicate id, which would make replace_signal unresolvable", () => {
    const built = { ...load(getCustomerSummary) };
    built.steps = clone(built.steps);
    const cands = built.steps[1]!.target!.candidates;
    cands[1]!.id = cands[0]!.id;
    expect(checkCapabilityIntegrity(built).some((f) => f.code === "DUPLICATE_SIGNAL_ID")).toBe(true);
  });
});

describe("v1.1: retry is invalid on a non-idempotent step", () => {
  it("flags the worst bug latent in the v1 shape", () => {
    const built = { ...load(createDraftInvoice) };
    built.steps = clone(built.steps);
    // step 2 is the Create-draft submit: re-running it creates a SECOND invoice.
    const submit = built.steps.find((s) => s.index === 2)!;
    expect(submit.idempotent).toBe(false);
    submit.retry = { attempts: 3, backoffMs: 100 };
    const findings = checkCapabilityIntegrity(built);
    expect(findings.some((f) => f.code === "RETRY_ON_NON_IDEMPOTENT_STEP")).toBe(true);
  });

  it("permits retry on an idempotent step", () => {
    const built = { ...load(createDraftInvoice) };
    built.steps = clone(built.steps);
    const nav = built.steps.find((s) => s.index === 0)!;
    expect(nav.idempotent).toBe(true);
    expect(checkCapabilityIntegrity(built).some((f) => f.code === "RETRY_ON_NON_IDEMPOTENT_STEP")).toBe(false);
  });
});

describe("wiring between contract and steps", () => {
  it("flags a fill referencing an undeclared input", () => {
    const bad = clone(getCustomerSummary) as Record<string, unknown>;
    const step = (bad["steps"] as Record<string, unknown>[])[1]!;
    step["action"] = { kind: "fill", value: { from: "input", name: "nonexistent" } };
    expect(checkCapabilityIntegrity(load(bad)).some((f) => f.code === "UNKNOWN_INPUT_REF")).toBe(true);
  });

  it("flags an extract into an undeclared output", () => {
    const bad = clone(getCustomerSummary) as Record<string, unknown>;
    const step = (bad["steps"] as Record<string, unknown>[])[4]!;
    (step["action"] as Record<string, unknown>)["into"] = "notAnOutput";
    expect(checkCapabilityIntegrity(load(bad)).some((f) => f.code === "UNKNOWN_OUTPUT_REF")).toBe(true);
  });

  it("flags duplicate step indices, since steps is an array AND carries index", () => {
    const bad = clone(getCustomerSummary) as Record<string, unknown>;
    (bad["steps"] as Record<string, unknown>[])[1]!["index"] = 0;
    expect(checkCapabilityIntegrity(load(bad)).some((f) => f.code === "DUPLICATE_STEP_INDEX")).toBe(true);
  });
});

describe("overlay patch gaps the schema cannot express", () => {
  it("v1.1 KILLED the family-ambiguity gap: patches address a unique signal id", () => {
    // In v1, create_draft_invoice step 1 (dom_id + dom_name + ax_role_name) could
    // not be patched unambiguously by family. Keyed by id, it now can.
    const overlay = {
      schema: "overlay/v1",
      baseId: "dolibarr.create_draft_invoice",
      baseVersion: 1,
      variant: "v",
      patches: [
        {
          op: "replace_signal",
          stepIndex: 1,
          signalId: "dom_name_1",
          with: { id: "dom_name_1", family: "dom_name", value: "socid_v21", confidence: 0.9, stability: "stable", note: "n" },
        },
      ],
    };
    const parsed = safeParseOverlay(overlay);
    if (!parsed.ok) throw new Error("overlay invalid");
    expect(errorsOnly(checkOverlayIntegrity(parsed.value, load(createDraftInvoice)))).toEqual([]);
  });

  it("flags a signalId that does not exist on the step", () => {
    const overlay = {
      schema: "overlay/v1",
      baseId: "dolibarr.create_draft_invoice",
      baseVersion: 1,
      variant: "v",
      patches: [
        {
          op: "replace_signal",
          stepIndex: 1,
          signalId: "no_such_signal",
          with: { id: "no_such_signal", family: "dom_id", value: "z", confidence: 0.9, stability: "stable", note: "n" },
        },
      ],
    };
    const parsed = safeParseOverlay(overlay);
    if (!parsed.ok) throw new Error("overlay invalid");
    expect(
      checkOverlayIntegrity(parsed.value, load(createDraftInvoice)).some((f) => f.code === "PATCH_NO_MATCHING_SIGNAL"),
    ).toBe(true);
  });

  it("warns when a patch renames the signal it replaces", () => {
    const overlay = {
      schema: "overlay/v1",
      baseId: "dolibarr.create_draft_invoice",
      baseVersion: 1,
      variant: "v",
      patches: [
        {
          op: "replace_signal",
          stepIndex: 1,
          signalId: "dom_name_1",
          with: { id: "renamed", family: "dom_name", value: "z", confidence: 0.9, stability: "stable", note: "n" },
        },
      ],
    };
    const parsed = safeParseOverlay(overlay);
    if (!parsed.ok) throw new Error("overlay invalid");
    expect(
      checkOverlayIntegrity(parsed.value, load(createDraftInvoice)).some((f) => f.code === "PATCH_RENAMES_SIGNAL"),
    ).toBe(true);
  });

  it("flags replace_path pointed at a non-navigate step", () => {
    const overlay = {
      schema: "overlay/v1",
      baseId: "dolibarr.get_customer_summary",
      baseVersion: 1,
      variant: "v",
      patches: [{ op: "replace_path", stepIndex: 2, path: "/x" }],
    };
    const parsed = safeParseOverlay(overlay);
    if (!parsed.ok) throw new Error("overlay invalid");
    const findings = checkOverlayIntegrity(parsed.value, load(getCustomerSummary));
    expect(findings.some((f) => f.code === "PATCH_PATH_ON_NON_NAVIGATE")).toBe(true);
  });

  it("flags an overlay pinned to a version the base no longer is", () => {
    const parsed = safeParseOverlay(overlayV21);
    if (!parsed.ok) throw new Error("overlay invalid");
    const base = { ...load(getCustomerSummary), version: 2 };
    const findings = checkOverlayIntegrity(parsed.value, base);
    expect(findings.some((f) => f.code === "OVERLAY_VERSION_MISMATCH")).toBe(true);
  });

  it("flags a patch aimed at a step that does not exist", () => {
    const overlay = {
      schema: "overlay/v1",
      baseId: "dolibarr.get_customer_summary",
      baseVersion: 1,
      variant: "v",
      patches: [{ op: "disable_step", stepIndex: 99, reason: "r" }],
    };
    const parsed = safeParseOverlay(overlay);
    if (!parsed.ok) throw new Error("overlay invalid");
    expect(
      checkOverlayIntegrity(parsed.value, load(getCustomerSummary)).some((f) => f.code === "PATCH_UNKNOWN_STEP"),
    ).toBe(true);
  });
});

/**
 * Rules added after the second code audit. Each closes a way an artifact could
 * pass zod, pass integrity, and then either succeed vacuously or crash the
 * executor — the two outcomes a checker exists to prevent.
 */
describe("an empty checkpoint cannot pass vacuously", () => {
  const codes = (c: Capability) => checkCapabilityIntegrity(c).map((f) => f.code);

  it("rejects checkpoint: [] as an ERROR", () => {
    const c = { ...load(getCustomerSummary), checkpoint: [] };
    expect(codes(c)).toContain("EMPTY_CHECKPOINT");
    expect(errorsOnly(checkCapabilityIntegrity(c)).map((f) => f.code)).toContain("EMPTY_CHECKPOINT");
  });

  it("is quiet when the checkpoint asserts something", () => {
    expect(codes(load(getCustomerSummary))).not.toContain("EMPTY_CHECKPOINT");
  });

  it("warns on a step whose postcondition asserts nothing", () => {
    const base = load(getCustomerSummary);
    const c = { ...base, steps: base.steps.map((s, i) => (i === 0 ? { ...s, postcondition: [] } : s)) };
    expect(codes(c)).toContain("EMPTY_POSTCONDITION");
  });
});

describe("an assertion pattern that would throw at replay time", () => {
  const codes = (c: Capability) => checkCapabilityIntegrity(c).map((f) => f.code);

  it("rejects an uncompilable text_matches pattern in a checkpoint", () => {
    const base = load(getCustomerSummary);
    const c: Capability = {
      ...base,
      checkpoint: [
        ...base.checkpoint,
        { kind: "text_matches", target: base.steps.find((s) => s.target)!.target!, pattern: "([" },
      ],
    };
    expect(codes(c)).toContain("INVALID_ASSERTION_PATTERN");
  });

  it("rejects one in a watcher detector, where the app profile puts them", () => {
    const base = load(getCustomerSummary);
    const w = base.watchers.find((x) => x.detect.kind === "text_matches");
    if (w === undefined) return; // fixture has none; nothing to assert
    const c: Capability = {
      ...base,
      watchers: base.watchers.map((x) => (x === w ? { ...x, detect: { ...x.detect, pattern: "(" } as typeof x.detect } : x)),
    };
    expect(codes(c)).toContain("INVALID_ASSERTION_PATTERN");
  });

  it("is quiet on the shipped fixtures", () => {
    expect(codes(load(getCustomerSummary))).not.toContain("INVALID_ASSERTION_PATTERN");
    expect(codes(load(createDraftInvoice))).not.toContain("INVALID_ASSERTION_PATTERN");
  });
});

describe("a risk:read capability that clicks a commit control", () => {
  it("warns, because risk:read makes every step retryable without further checks", () => {
    const base = load(createDraftInvoice); // has a submit control
    const c: Capability = { ...base, contract: { ...base.contract, risk: "read" } };
    const codes = checkCapabilityIntegrity(c).map((f) => f.code);
    expect(codes).toContain("READ_CAPABILITY_COMMIT_CONTROL");
  });

  it("does not fire on a genuine read capability", () => {
    const codes = checkCapabilityIntegrity(load(getCustomerSummary)).map((f) => f.code);
    expect(codes).not.toContain("READ_CAPABILITY_COMMIT_CONTROL");
  });
});
