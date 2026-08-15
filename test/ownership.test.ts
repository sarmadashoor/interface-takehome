import { describe, it, expect } from "vitest";
import {
  IllegalOwnershipTransition,
  OwnershipMachine,
  automationMayAct,
  canTransition,
  checkAutomationMayAct,
  nextState,
  type OwnershipState,
} from "../src/domain/ownership";

const ALL: OwnershipState[] = ["AUTOMATION", "HUMAN_ACTIVE", "HUMAN_IDLE", "PENDING_HANDBACK"];

describe("automation may act in exactly one state", () => {
  it("permits AUTOMATION only", () => {
    expect(automationMayAct("AUTOMATION")).toBe(true);
    for (const s of ALL.filter((s) => s !== "AUTOMATION")) {
      expect(automationMayAct(s)).toBe(false);
    }
  });

  it("refuses in every HUMAN_* state with a reason", () => {
    for (const s of ["HUMAN_ACTIVE", "HUMAN_IDLE", "PENDING_HANDBACK"] as const) {
      const refusal = checkAutomationMayAct(s);
      expect(refusal).toBeDefined();
      expect(refusal!.refused).toBe(true);
      expect(refusal!.state).toBe(s);
      expect(refusal!.reason.length).toBeGreaterThan(0);
    }
    expect(checkAutomationMayAct("AUTOMATION")).toBeUndefined();
  });
});

describe("idle is not done", () => {
  it("has NO transition from HUMAN_IDLE to AUTOMATION", () => {
    // The load-bearing omission. A human reading a screen is idle, not done.
    expect(canTransition("HUMAN_IDLE", "ACCEPT_HANDBACK")).toBe(false);
    expect(() => nextState("HUMAN_IDLE", { type: "ACCEPT_HANDBACK" })).toThrow(
      IllegalOwnershipTransition,
    );
  });

  it("refuses automation while HUMAN_IDLE", () => {
    expect(automationMayAct("HUMAN_IDLE")).toBe(false);
    expect(checkAutomationMayAct("HUMAN_IDLE")!.reason).toMatch(/idle is not done/i);
  });

  it("the ONLY route back to AUTOMATION is an explicit signal then acceptance", () => {
    const m = new OwnershipMachine();
    m.apply({ type: "CEDE_TO_HUMAN", reason: "needs a human" });
    expect(m.state).toBe("HUMAN_ACTIVE");

    m.apply({ type: "HUMAN_WENT_IDLE" });
    expect(m.state).toBe("HUMAN_IDLE");
    expect(automationMayAct(m.state)).toBe(false);

    m.apply({ type: "HUMAN_SIGNALLED_DONE" });
    expect(m.state).toBe("PENDING_HANDBACK");
    // Still not allowed: signalled is not the same as accepted.
    expect(automationMayAct(m.state)).toBe(false);

    m.apply({ type: "ACCEPT_HANDBACK" });
    expect(m.state).toBe("AUTOMATION");
    expect(automationMayAct(m.state)).toBe(true);
  });
});

describe("transition table", () => {
  it("idle then active again is legal and stays with the human", () => {
    const m = new OwnershipMachine("HUMAN_IDLE");
    m.apply({ type: "HUMAN_RESUMED_ACTIVITY" });
    expect(m.state).toBe("HUMAN_ACTIVE");
  });

  it("a human who resumes during PENDING_HANDBACK keeps control", () => {
    const m = new OwnershipMachine("PENDING_HANDBACK");
    m.apply({ type: "HUMAN_RESUMED_ACTIVITY" });
    expect(m.state).toBe("HUMAN_ACTIVE");
  });

  it("automation cannot cede twice", () => {
    const m = new OwnershipMachine();
    m.apply({ type: "CEDE_TO_HUMAN", reason: "r" });
    expect(() => m.apply({ type: "CEDE_TO_HUMAN", reason: "r" })).toThrow(
      IllegalOwnershipTransition,
    );
  });

  it("records history for audit", () => {
    const m = new OwnershipMachine();
    m.apply({ type: "CEDE_TO_HUMAN", reason: "r" });
    m.apply({ type: "HUMAN_SIGNALLED_DONE" });
    m.apply({ type: "ACCEPT_HANDBACK" });
    expect(m.history.map((h) => h.to)).toEqual(["HUMAN_ACTIVE", "PENDING_HANDBACK", "AUTOMATION"]);
  });
});
