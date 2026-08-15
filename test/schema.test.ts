import { describe, it, expect } from "vitest";
import {
  CapabilityZ,
  WatcherZ,
  safeParseCapability,
  safeParseOverlay,
} from "../src/domain/schema.zod";
import getCustomerSummary from "../fixtures/legacy-hand-authored/dolibarr.get_customer_summary.v1.json";
import createDraftInvoice from "../fixtures/legacy-hand-authored/dolibarr.create_draft_invoice.v1.json";
import overlayV21 from "../fixtures/legacy-hand-authored/dolibarr.get_customer_summary.v21.overlay.json";

describe("fixtures validate against the zod mirror", () => {
  it("accepts dolibarr.get_customer_summary v1", () => {
    const r = safeParseCapability(getCustomerSummary);
    expect(r.ok ? null : r.issues).toBeNull();
  });

  it("accepts dolibarr.create_draft_invoice v1", () => {
    const r = safeParseCapability(createDraftInvoice);
    expect(r.ok ? null : r.issues).toBeNull();
  });

  it("accepts the v21 overlay", () => {
    const r = safeParseOverlay(overlayV21);
    expect(r.ok ? null : r.issues).toBeNull();
  });

  it("create_draft_invoice checkpoint asserts all three conditions", () => {
    const r = safeParseCapability(createDraftInvoice);
    if (!r.ok) throw new Error("fixture invalid");
    const kinds = r.value.checkpoint.map((c) => c.kind);
    expect(kinds).toContain("path_matches");
    expect(kinds).toContain("text_matches");
    // v1.1: count_EQUALS — the capability creates exactly one line.
    expect(kinds).toContain("count_equals");
    expect(r.value.checkpoint).toHaveLength(3);
  });

  it("both fixtures carry all four required watchers", () => {
    for (const fixture of [getCustomerSummary, createDraftInvoice]) {
      const r = safeParseCapability(fixture);
      if (!r.ok) throw new Error("fixture invalid");
      const byClass = r.value.watchers.map((w) => w.classify);
      expect(byClass.filter((c) => c === "business_outcome")).toHaveLength(2);
      expect(byClass).toContain("recoverable");
      expect(byClass).toContain("hard_failure");
      // PERMISSION_DENIED is a business outcome, not a bug: the caller
      // escalates to a supervisor.
      const codes = r.value.watchers.map((w) => w.outcomeCode).filter(Boolean);
      expect(codes).toContain("NOT_FOUND");
      expect(codes).toContain("PERMISSION_DENIED");
      // session expiry escalates
      const session = r.value.watchers.find((w) => w.classify === "hard_failure");
      expect(session?.escalate).toBe(true);
    }
  });
});

/** Deep clone without structuredClone (not in the ES2022 lib, and the domain
 *  must not pull in DOM/node typings just for a test helper). Fixtures are
 *  plain JSON, so this is exact. */
const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

describe("zod rejects malformed artifacts", () => {
  const base = () => clone(getCustomerSummary) as Record<string, unknown>;

  it("rejects a wrong schema literal", () => {
    const bad = { ...base(), schema: "capability/v2" };
    expect(safeParseCapability(bad).ok).toBe(false);
  });

  it("rejects inputs supplied as an ARRAY instead of a keyed record", () => {
    const bad = base();
    (bad["contract"] as Record<string, unknown>)["inputs"] = [
      { name: "customerRef", type: "string", required: true, description: "d", sensitivity: "internal" },
    ];
    expect(safeParseCapability(bad).ok).toBe(false);
  });

  it("rejects a step missing its required postcondition", () => {
    const bad = base();
    const steps = bad["steps"] as Record<string, unknown>[];
    delete steps[0]!["postcondition"];
    const r = safeParseCapability(bad);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.issues.some((i) => i.path.includes("postcondition"))).toBe(true);
  });

  it("rejects an unknown action kind", () => {
    const bad = base();
    (bad["steps"] as Record<string, unknown>[])[0]!["action"] = { kind: "teleport" };
    expect(safeParseCapability(bad).ok).toBe(false);
  });

  it("rejects an unknown signal family", () => {
    const bad = base();
    const step = (bad["steps"] as Record<string, unknown>[])[1]!;
    (step["target"] as Record<string, unknown>)["candidates"] = [
      { family: "vibes", confidence: 1, stability: "stable", note: "n" },
    ];
    expect(safeParseCapability(bad).ok).toBe(false);
  });

  it("rejects a signal missing its required id", () => {
    const bad = base();
    const step = (bad["steps"] as Record<string, unknown>[])[1]!;
    const cands = (step["target"] as Record<string, unknown>)["candidates"] as Record<string, unknown>[];
    delete cands[0]!["id"];
    expect(safeParseCapability(bad).ok).toBe(false);
  });

  it("rejects confidence outside 0..1 — unbounded values defeat every minConfidence", () => {
    for (const bogus of [1.5, -0.1, 5]) {
      const bad = base();
      const step = (bad["steps"] as Record<string, unknown>[])[1]!;
      const cands = (step["target"] as Record<string, unknown>)["candidates"] as Record<string, unknown>[];
      cands[0]!["confidence"] = bogus;
      expect(safeParseCapability(bad).ok).toBe(false);
    }
  });

  it("rejects a step missing its required idempotent flag", () => {
    const bad = base();
    delete (bad["steps"] as Record<string, unknown>[])[0]!["idempotent"];
    expect(safeParseCapability(bad).ok).toBe(false);
  });

  it('rejects the removed onFail "retry" arm — retry lives in exactly one place now', () => {
    const bad = base();
    (bad["steps"] as Record<string, unknown>[])[0]!["onFail"] = "retry";
    expect(safeParseCapability(bad).ok).toBe(false);
  });

  it("rejects a recoverable watcher missing onExhausted", () => {
    const bad = base();
    const w = (bad["watchers"] as Record<string, unknown>[]).find(
      (x) => x["classify"] === "recoverable",
    )!;
    delete (w["recovery"] as Record<string, unknown>)["onExhausted"];
    expect(safeParseCapability(bad).ok).toBe(false);
  });

  it("rejects an unknown extract locale", () => {
    const bad = base();
    const step = (bad["steps"] as Record<string, unknown>[])[7]!;
    (step["action"] as Record<string, unknown>)["locale"] = "en_GB";
    expect(safeParseCapability(bad).ok).toBe(false);
  });

  it("rejects an unknown sensitivity", () => {
    const bad = base();
    const inputs = (bad["contract"] as Record<string, Record<string, Record<string, unknown>>>)["inputs"]!;
    inputs["customerRef"]!["sensitivity"] = "secret";
    expect(safeParseCapability(bad).ok).toBe(false);
  });
});

describe("cross-field watcher invariants", () => {
  const detect = { kind: "path_matches" as const, pattern: "x" };

  it("business_outcome REQUIRES outcomeCode", () => {
    expect(WatcherZ.safeParse({ name: "w", detect, classify: "business_outcome" }).success).toBe(false);
    expect(
      WatcherZ.safeParse({ name: "w", detect, classify: "business_outcome", outcomeCode: "NOT_FOUND" }).success,
    ).toBe(true);
  });

  it("an empty outcomeCode does not satisfy business_outcome", () => {
    expect(
      WatcherZ.safeParse({ name: "w", detect, classify: "business_outcome", outcomeCode: "" }).success,
    ).toBe(false);
  });

  it("recoverable REQUIRES recovery", () => {
    expect(WatcherZ.safeParse({ name: "w", detect, classify: "recoverable" }).success).toBe(false);
  });

  it("v1.1: recovery REQUIRES onExhausted so an exhausted budget has a defined arm", () => {
    expect(
      WatcherZ.safeParse({
        name: "w",
        detect,
        classify: "recoverable",
        recovery: { action: { kind: "waitFor" }, maxAttempts: 3 },
      }).success,
    ).toBe(false);
    for (const onExhausted of ["fail", "escalate"]) {
      expect(
        WatcherZ.safeParse({
          name: "w",
          detect,
          classify: "recoverable",
          recovery: { action: { kind: "waitFor" }, maxAttempts: 3, onExhausted },
        }).success,
      ).toBe(true);
    }
  });

  it("recoverable REQUIRES a finite maxAttempts >= 1", () => {
    const withAttempts = (maxAttempts: number) =>
      WatcherZ.safeParse({
        name: "w",
        detect,
        classify: "recoverable",
        recovery: { action: { kind: "waitFor" }, maxAttempts, onExhausted: "fail" },
      }).success;

    expect(withAttempts(3)).toBe(true);
    expect(withAttempts(1)).toBe(true);
    expect(withAttempts(0)).toBe(false);
    expect(withAttempts(-1)).toBe(false);
    expect(withAttempts(2.5)).toBe(false);
    // The failure mode the invariant exists to stop.
    expect(withAttempts(Number.POSITIVE_INFINITY)).toBe(false);
  });

  it("hard_failure needs neither outcomeCode nor recovery", () => {
    expect(
      WatcherZ.safeParse({ name: "w", detect, classify: "hard_failure", escalate: true }).success,
    ).toBe(true);
  });
});

describe("create_draft_invoice guards the double-submit at BOTH doors", () => {
  it("uses count_equals, not count_at_least, in its checkpoint", () => {
    const r = safeParseCapability(createDraftInvoice);
    if (!r.ok) throw new Error("fixture invalid");
    const counting = r.value.checkpoint.filter((c) => c.kind.startsWith("count_"));
    expect(counting).toHaveLength(1);
    expect(counting[0]!.kind).toBe("count_equals");
  });

  it("marks the submit and add-line steps non-idempotent", () => {
    const r = safeParseCapability(createDraftInvoice);
    if (!r.ok) throw new Error("fixture invalid");
    const nonIdem = r.value.steps.filter((s) => !s.idempotent).map((s) => s.index);
    expect(nonIdem).toEqual([2, 5]);
  });
});

describe("additive-only evolution", () => {
  it("tolerates unknown fields on a capability (readers must not break)", () => {
    const withExtra = { ...clone(getCustomerSummary), somethingNewInV2: 42 };
    expect(CapabilityZ.safeParse(withExtra).success).toBe(true);
  });
});
