/**
 * The adapter/resolver seam.
 *
 * This test imports the ADAPTER's declared weights and the DOMAIN's resolver and
 * checks they compose. It does not import playwright — the weights are plain
 * data, which is the point: an adapter declares what its families are worth, and
 * the resolver applies a policy that knows nothing about where they came from.
 */
import { describe, it, expect } from "vitest";
import { DOLIBARR_FAMILY_WEIGHTS } from "../src/adapters/playwright/weights";
import {
  NEUTRAL_FAMILY_WEIGHTS,
  effectiveConfidence,
  resolveTarget,
} from "../src/domain/resolver";
import type { Target } from "../src/domain/schema";
import { el, obs, sig, sv } from "./fakes/FakeSurface";

describe("adapter-declared weights, resolver-applied policy", () => {
  it("ranks the families the way spike-ax measured", () => {
    const w = DOLIBARR_FAMILY_WEIGHTS;
    // Server-rendered identifiers beat everything: 0 of ~400 interactive
    // elements had a generated id or name.
    expect(w.dom_id).toBeGreaterThan(w.label_proximity);
    expect(w.dom_name).toBeGreaterThan(w.label_proximity);
    // On THIS app the sibling-<td> label beats the accessibility tree, because
    // 16 of 23 form inputs have no accessible name at all.
    expect(w.label_proximity).toBeGreaterThan(w.ax_role_name);
    // Coordinates last.
    expect(w.coordinates).toBeLessThan(w.ax_role_name);
    for (const v of Object.values(w)) {
      expect(v).toBeGreaterThan(0);
      expect(v).toBeLessThanOrEqual(1);
    }
  });

  it("a weaker-confidence dom_id beats a stronger-confidence ax name under these weights", () => {
    const domId = sig({ family: "dom_id", value: "socid", confidence: 0.7, stability: "stable" });
    const axName = sig({
      family: "ax_role_name",
      role: "combobox",
      name: "Select a third party",
      confidence: 0.95,
      stability: "stable",
    });

    // Neutral weights: the higher stored confidence wins.
    expect(effectiveConfidence(axName)).toBeGreaterThan(effectiveConfidence(domId));

    // The adapter's measured weights invert it, which is the whole point.
    expect(effectiveConfidence(domId, DOLIBARR_FAMILY_WEIGHTS)).toBeGreaterThan(
      effectiveConfidence(axName, DOLIBARR_FAMILY_WEIGHTS),
    );
  });

  it("weights change the ELEMENT chosen, not just the number", () => {
    const target: Target = {
      description: "the customer select",
      candidates: [
        sig({ id: "a", family: "dom_id", value: "socid", confidence: 0.7, stability: "stable" }),
        sig({
          id: "b",
          family: "ax_role_name",
          role: "combobox",
          name: "Select a third party",
          confidence: 0.95,
          stability: "stable",
        }),
      ],
      resolution: "highest_score",
      minConfidence: 0.3,
    };
    const observation = obs("/card", [
      el("real-select", [sv({ family: "dom_id", value: "socid" })]),
      el("select2-shim", [sv({ family: "ax_role_name", role: "combobox", name: "Select a third party" })]),
    ]);

    const neutral = resolveTarget(target, observation, NEUTRAL_FAMILY_WEIGHTS);
    const dolibarr = resolveTarget(target, observation, DOLIBARR_FAMILY_WEIGHTS);

    expect(neutral.ok && neutral.element.handle).toBe("select2-shim");
    expect(dolibarr.ok && dolibarr.element.handle).toBe("real-select");
  });

  it("stability downweighting still applies on top of family weight", () => {
    // A value_derived ax name — the select2 case — is hit twice: once by the
    // family weight, once by stability. Neither alone would be enough.
    const valueDerived = sig({
      family: "ax_role_name",
      role: "combobox",
      name: "crabe",
      confidence: 1,
      stability: "value_derived",
    });
    const score = effectiveConfidence(valueDerived, DOLIBARR_FAMILY_WEIGHTS);
    expect(score).toBeCloseTo(1 * 0.3 * DOLIBARR_FAMILY_WEIGHTS.ax_role_name, 6);
    expect(score).toBeLessThan(0.2);
  });
});
