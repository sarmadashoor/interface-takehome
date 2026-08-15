/**
 * Replay policy — who is allowed to run this artifact, unattended or not.
 *
 * The one absolute: risk === "irreversible" can NEVER replay unattended,
 * REGARDLESS of approval state. Approval and risk are independent axes and
 * approval does not buy its way past risk. An approved irreversible capability
 * is still an irreversible capability.
 */
import type { Capability, RiskClass } from "./schema";

export type RunMode = "unattended" | "attended";

export type PolicyDecision =
  | { allowed: true; mode: RunMode }
  | { allowed: false; reason: string; requires: "human_confirmation" | "approval" };

export function riskAllowsUnattended(risk: RiskClass, approval: Capability["approval"]): boolean {
  switch (risk) {
    case "read":
      return true;
    case "reversible_write":
      return approval === "approved";
    case "irreversible":
      // Deliberately not reachable by any approval value.
      return false;
  }
}

export function decideReplayPolicy(capability: Capability, requested: RunMode): PolicyDecision {
  const { risk } = capability.contract;

  if (risk === "irreversible" && requested === "unattended") {
    return {
      allowed: false,
      reason:
        'risk "irreversible" always requires human confirmation; approval state is irrelevant',
      requires: "human_confirmation",
    };
  }

  if (requested === "unattended" && !riskAllowsUnattended(risk, capability.approval)) {
    return {
      allowed: false,
      reason: `risk "${risk}" requires approval === "approved" for unattended replay (is "${capability.approval}")`,
      requires: "approval",
    };
  }

  return { allowed: true, mode: requested };
}
