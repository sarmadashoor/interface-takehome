import { describe, it, expect } from "vitest";
import { ScriptedPlanner, type ScriptStep } from "../src/adapters/planner/ScriptedPlanner";
import type { PlannerGoal } from "../src/domain/ports.discovery";
import { el, obs, sv } from "./fakes/FakeSurface";

/**
 * ScriptedPlanner had no test at all, and it is what the entire no-API-key path
 * runs on: README step 3, the answer to "how do I run this without paying for
 * anything", and the policy probe that produces `evidence/policy-refusals.json`.
 * It was exercised only by running `tools/discover.ts` against a live
 * application, which is the slowest and least specific way to find out that a
 * predicate stopped matching.
 */
const goal: PlannerGoal = { capabilityId: "c", description: "d", inputs: {} };

const listPage = () =>
  obs("http://localhost:8080/societe/list.php", [
    el("filter", [sv({ family: "dom_name", value: "search_nom" })]),
    el("search", [sv({ family: "dom_name", value: "button_search_x" })], "Search"),
    el("row", [sv({ family: "structural_path", path: "tbody > tr:nth-of-type(3) > td > a" })], "aaa"),
  ]);

const cardPage = () =>
  obs("http://localhost:8080/societe/card.php?socid=32", [
    // The label matches BOTH the row and the value cell; the row's text is
    // "<label> <value>", the cell's is just the value.
    el("code-row", [sv({ family: "label_proximity", labelText: "Customer Code" })], "Customer Code CU2212-00025"),
    el("code-cell", [sv({ family: "label_proximity", labelText: "Customer Code" })], "CU2212-00025"),
  ]);

describe("ScriptedPlanner — a deterministic Planner behind the same port", () => {
  it("identifies itself as scripted, which is what Provenance.model records", async () => {
    const p = new ScriptedPlanner("get_customer_summary", []);
    expect(p.id).toBe("scripted:get_customer_summary");
  });

  it("proposes steps in order and resolves each against the LIVE observation", async () => {
    const steps: ScriptStep[] = [
      { rationale: "open the list", action: { kind: "navigate", path: "/societe/list.php" } },
      { rationale: "type the name", action: { kind: "fill", value: { from: "input", name: "customerRef" } }, find: { domName: "search_nom" } },
      { rationale: "submit", action: { kind: "click" }, find: { domName: "button_search_x" } },
    ];
    const p = new ScriptedPlanner("g", steps, { customerRef: "aaa" });

    const a = await p.propose(goal, listPage(), []);
    expect(a.action.kind).toBe("navigate");
    expect(a.handle).toBeUndefined();

    const b = await p.propose(goal, listPage(), []);
    expect(b.handle).toBe("filter"); // resolved by predicate, not recorded

    const c = await p.propose(goal, listPage(), []);
    expect(c.handle).toBe("search");
  });

  /**
   * The design claim in the module header: it is NOT a recording of a known-good
   * handle sequence. Handles are regenerated per observation, so the same script
   * must follow the element when its handle changes.
   */
  it("follows the element when handles are regenerated between observations", async () => {
    const steps: ScriptStep[] = [{ rationale: "submit", action: { kind: "click" }, find: { domName: "button_search_x" } }];
    const renamed = obs("http://localhost:8080/societe/list.php", [
      el("totally-different-handle", [sv({ family: "dom_name", value: "button_search_x" })], "Search"),
    ]);
    const p = new ScriptedPlanner("g", steps);
    expect((await p.propose(goal, renamed, [])).handle).toBe("totally-different-handle");
  });

  it("interpolates $param from the goal's values, never from the script", async () => {
    const steps: ScriptStep[] = [
      { rationale: "open the row", action: { kind: "click" }, find: { textContains: "$customerRef", pathContains: "> a" } },
    ];
    const p = new ScriptedPlanner("g", steps, { customerRef: "aaa" });
    expect((await p.propose(goal, listPage(), [])).handle).toBe("row");
  });

  it("prefers the value cell over the enclosing row for a label match", async () => {
    const steps: ScriptStep[] = [
      { rationale: "read the code", action: { kind: "extract", into: "customerCode", coerce: "string" }, find: { labelEquals: "Customer Code" } },
    ];
    const p = new ScriptedPlanner("g", steps);
    // The row is rejected outright (its text starts with the label); the cell wins.
    expect((await p.propose(goal, cardPage(), [])).handle).toBe("code-cell");
  });

  it("THROWS rather than proposing a wrong element when a predicate does not match", async () => {
    const steps: ScriptStep[] = [{ rationale: "click", action: { kind: "click" }, find: { domName: "not_on_this_page" } }];
    const p = new ScriptedPlanner("g", steps);
    // Same failure shape a model produces when it names an element that is not
    // there; the runner turns it into a dead end rather than dispatching.
    await expect(p.propose(goal, listPage(), [])).rejects.toThrow(/could not resolve/);
  });

  it("reports done ONLY when every step ran", async () => {
    const steps: ScriptStep[] = [{ rationale: "open", action: { kind: "navigate", path: "/x" } }];
    const p = new ScriptedPlanner("g", steps);
    await p.propose(goal, listPage(), []);
    const done = await p.propose(goal, listPage(), []);
    expect(done.done).toBe(true);
  });

  describe("whenUrlContains gating", () => {
    it("skips a step gated on a page the flow is not on", async () => {
      const steps: ScriptStep[] = [
        { rationale: "card-only", action: { kind: "extract", into: "x", coerce: "string" }, find: { labelEquals: "Customer Code" }, whenUrlContains: "societe/card.php" },
        { rationale: "list-only", action: { kind: "click" }, find: { domName: "button_search_x" }, whenUrlContains: "societe/list.php" },
      ];
      const p = new ScriptedPlanner("g", steps);
      // On the LIST page the first step is skipped and the second proposed.
      expect((await p.propose(goal, listPage(), [])).handle).toBe("search");
    });

    /**
     * THE MOST IMPORTANT ARM IN THIS FILE. A script that ends with steps skipped
     * means the flow never reached the pages they were gated on — so the goal
     * was NOT achieved. Reporting `done: true` here would compile an artifact
     * from a run that silently did less than it was asked to, which the module
     * header calls the single most misleading thing this planner could do.
     */
    it("refuses to report the goal met when steps were skipped", async () => {
      const steps: ScriptStep[] = [
        { rationale: "never reached", action: { kind: "extract", into: "x", coerce: "string" }, whenUrlContains: "compta/facture" },
      ];
      const p = new ScriptedPlanner("g", steps);
      await expect(p.propose(goal, listPage(), [])).rejects.toThrow(/skipped/);
    });
  });
});
