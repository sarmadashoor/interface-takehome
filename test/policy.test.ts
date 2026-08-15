import { describe, it, expect } from "vitest";
import type { Capability, RiskClass } from "../src/domain/schema";
import { decideReplayPolicy, riskAllowsUnattended } from "../src/domain/policy";
import { safeParseCapability } from "../src/domain/schema.zod";
import getCustomerSummary from "../fixtures/legacy-hand-authored/dolibarr.get_customer_summary.v1.json";

function cap(risk: RiskClass, approval: Capability["approval"]): Capability {
  const parsed = safeParseCapability(getCustomerSummary);
  if (!parsed.ok) throw new Error("fixture invalid");
  return { ...parsed.value, contract: { ...parsed.value.contract, risk }, approval };
}

describe("irreversible can NEVER replay unattended", () => {
  it("is refused regardless of approval state", () => {
    for (const approval of ["draft", "approved"] as const) {
      const d = decideReplayPolicy(cap("irreversible", approval), "unattended");
      expect(d.allowed).toBe(false);
      if (!d.allowed) expect(d.requires).toBe("human_confirmation");
    }
    expect(riskAllowsUnattended("irreversible", "approved")).toBe(false);
    expect(riskAllowsUnattended("irreversible", "draft")).toBe(false);
  });

  it("says so explicitly, so approval is not mistaken for a workaround", () => {
    const d = decideReplayPolicy(cap("irreversible", "approved"), "unattended");
    if (!d.allowed) expect(d.reason).toMatch(/approval state is irrelevant/i);
  });

  it("is still allowed ATTENDED", () => {
    expect(decideReplayPolicy(cap("irreversible", "approved"), "attended").allowed).toBe(true);
  });
});

describe("read and reversible_write", () => {
  it("read runs unattended even as a draft", () => {
    expect(decideReplayPolicy(cap("read", "draft"), "unattended").allowed).toBe(true);
  });

  it("reversible_write runs unattended only when approved", () => {
    expect(decideReplayPolicy(cap("reversible_write", "approved"), "unattended").allowed).toBe(true);

    const d = decideReplayPolicy(cap("reversible_write", "draft"), "unattended");
    expect(d.allowed).toBe(false);
    if (!d.allowed) expect(d.requires).toBe("approval");
  });

  it("a draft reversible_write is still fine attended", () => {
    expect(decideReplayPolicy(cap("reversible_write", "draft"), "attended").allowed).toBe(true);
  });
});
