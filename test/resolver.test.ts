import { describe, it, expect } from "vitest";
import type { Target } from "../src/domain/schema";
import {
  STABILITY_WEIGHT,
  countAtOrAbove,
  effectiveConfidence,
  isDownweighted,
  resolveTarget,
} from "../src/domain/resolver";
import { el, obs, sig, sv } from "./fakes/FakeSurface";

const target = (over: Partial<Target> & Pick<Target, "candidates">): Target => ({
  description: "t",
  resolution: "highest_score",
  minConfidence: 0.7,
  ...over,
});

describe("stability downweighting", () => {
  it("downweights value_derived and positional regardless of family", () => {
    expect(isDownweighted("value_derived")).toBe(true);
    expect(isDownweighted("positional")).toBe(true);
    expect(isDownweighted("stable")).toBe(false);
    expect(STABILITY_WEIGHT.stable).toBeGreaterThan(STABILITY_WEIGHT.value_derived);
    expect(STABILITY_WEIGHT.stable).toBeGreaterThan(STABILITY_WEIGHT.positional);
  });

  it("applies the same penalty to a high-confidence ax_role_name as to coordinates", () => {
    // spike-ax: select2 names a combobox by its CURRENT VALUE, so a
    // high-confidence ax_role_name marked value_derived must not win.
    const ax = sig({ family: "ax_role_name", role: "combobox", name: "crabe", confidence: 0.95, stability: "value_derived" });
    const coords = sig({ family: "coordinates", x: 1, y: 1, confidence: 0.95, stability: "positional" });
    const stable = sig({ family: "dom_id", value: "socid", confidence: 0.8, stability: "stable" });

    expect(effectiveConfidence(ax)).toBeLessThan(effectiveConfidence(stable));
    expect(effectiveConfidence(coords)).toBeLessThan(effectiveConfidence(stable));
  });

  it("a stable dom_id beats a higher-confidence value_derived ax name on the same element", () => {
    const t = target({
      minConfidence: 0.5,
      candidates: [
        sig({ family: "ax_role_name", role: "combobox", name: "crabe", confidence: 0.99, stability: "value_derived" }),
        sig({ family: "dom_id", value: "model", confidence: 0.8, stability: "stable" }),
      ],
    });
    const observation = obs("/x", [
      el("h1", [sv({ family: "dom_id", value: "model" })]),
      el("h2", [sv({ family: "ax_role_name", role: "combobox", name: "crabe" })]),
    ]);
    const r = resolveTarget(t, observation);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.element.handle).toBe("h1");
  });
});

describe("minConfidence refusal", () => {
  it("REFUSES rather than picking the best of a bad set", () => {
    const t = target({
      minConfidence: 0.7,
      candidates: [sig({ family: "coordinates", x: 5, y: 5, confidence: 0.9, stability: "positional" })],
    });
    const observation = obs("/x", [el("h1", [sv({ family: "coordinates", x: 5, y: 5 })])]);

    const r = resolveTarget(t, observation);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.reason).toBe("below_min_confidence");
      // The element WAS found — refusal is a choice, not a miss.
      expect(r.considered).toBe(1);
      expect(r.bestScore).toBeCloseTo(0.9 * STABILITY_WEIGHT.positional, 6);
      expect(r.bestScore).toBeLessThan(r.minConfidence);
    }
  });

  it("minConfidence is PER-TARGET: the same observation resolves under a lower bar", () => {
    const candidates = [sig({ family: "coordinates", x: 5, y: 5, confidence: 0.9, stability: "positional" })];
    const observation = obs("/x", [el("h1", [sv({ family: "coordinates", x: 5, y: 5 })])]);

    expect(resolveTarget(target({ candidates, minConfidence: 0.7 }), observation).ok).toBe(false);
    expect(resolveTarget(target({ candidates, minConfidence: 0.1 }), observation).ok).toBe(true);
  });

  it("reports no_candidates_matched when nothing matches at all", () => {
    const t = target({ candidates: [sig({ family: "dom_id", value: "nope" })] });
    const r = resolveTarget(t, obs("/x", [el("h1", [sv({ family: "dom_id", value: "other" })])]));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toBe("no_candidates_matched");
  });
});

describe("resolution modes", () => {
  it("require_consensus needs two DISTINCT families on one element", () => {
    const candidates = [
      sig({ family: "dom_id", value: "a", confidence: 0.9 }),
      sig({ family: "label_proximity", labelText: "Name", confidence: 0.9 }),
    ];
    const t = target({ candidates, resolution: "require_consensus", minConfidence: 0.5 });

    const onlyOne = obs("/x", [el("h1", [sv({ family: "dom_id", value: "a" })])]);
    const r1 = resolveTarget(t, onlyOne);
    expect(r1.ok).toBe(false);
    if (!r1.ok) expect(r1.reason).toBe("no_consensus");

    const both = obs("/x", [
      el("h1", [sv({ family: "dom_id", value: "a" }), sv({ family: "label_proximity", labelText: "Name" })]),
    ]);
    const r2 = resolveTarget(t, both);
    expect(r2.ok).toBe(true);
    if (r2.ok) expect(r2.matchedFamilies).toHaveLength(2);
  });

  it("refuses an exact tie at the top rather than guessing", () => {
    const t = target({ candidates: [sig({ family: "dom_name", value: "dup", confidence: 0.9 })], minConfidence: 0.5 });
    const observation = obs("/x", [
      el("row1", [sv({ family: "dom_name", value: "dup" })]),
      el("row2", [sv({ family: "dom_name", value: "dup" })]),
    ]);
    const r = resolveTarget(t, observation);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toBe("ambiguous_tie");
  });
});

describe("countAtOrAbove", () => {
  it("counts only elements at or above the target threshold", () => {
    const t = target({ candidates: [sig({ family: "structural_path", path: "tr", confidence: 0.8, stability: "positional" })], minConfidence: 0.15 });
    const observation = obs("/x", [
      el("r1", [sv({ family: "structural_path", path: "tr" })]),
      el("r2", [sv({ family: "structural_path", path: "tr" })]),
      el("other", [sv({ family: "dom_id", value: "z" })]),
    ]);
    expect(countAtOrAbove(t, observation)).toBe(2);
    expect(countAtOrAbove({ ...t, minConfidence: 0.9 }, observation)).toBe(0);
  });
});
