/**
 * THE chokepoint. One function, asserted before any action reaches a Surface —
 * by replay (`replay/executor.ts`) and by discovery (`discovery/runner.ts`)
 * alike.
 *
 * Discovery is not exempt. A discovery run is still automation driving a live
 * ERP: it can create records, it can act while a human holds the session, and
 * the fact that a model proposed the action rather than an artifact changes
 * none of that. Having two guards would mean having one guard, eventually.
 *
 * spike-handoff §5 is why this exists at all: nothing in the browser or in
 * Playwright prevents automation acting mid-handoff, and `isTrusted` does not
 * distinguish automation from a human. The guard is ours or it does not exist.
 */
import type { RiskClass } from "./schema";
import type { OwnershipState } from "./ownership";
import { checkAutomationMayAct } from "./ownership";
import { riskAllowsUnattended, type RunMode } from "./policy";

export interface DispatchContext {
  ownership: OwnershipState;
  risk: RiskClass;
  approval: "draft" | "approved";
  mode: RunMode;
}

export interface DispatchRefusal {
  refused: true;
  kind: "ownership" | "policy";
  reason: string;
  ownershipState: OwnershipState;
}

/**
 * Returns a refusal, or undefined when the action may proceed.
 *
 * Ownership is checked first: if a human holds the session, why the automation
 * wanted to act is irrelevant.
 */
export function checkDispatchAllowed(ctx: DispatchContext): DispatchRefusal | undefined {
  const ownership = checkAutomationMayAct(ctx.ownership);
  if (ownership) {
    return {
      refused: true,
      kind: "ownership",
      reason: `${ownership.reason} (state ${ctx.ownership})`,
      ownershipState: ctx.ownership,
    };
  }

  if (ctx.mode === "unattended" && !riskAllowsUnattended(ctx.risk, ctx.approval)) {
    const reason =
      ctx.risk === "irreversible"
        ? 'risk "irreversible" always requires human confirmation; approval state is irrelevant'
        : `risk "${ctx.risk}" requires approval === "approved" for unattended operation (is "${ctx.approval}")`;
    return { refused: true, kind: "policy", reason, ownershipState: ctx.ownership };
  }

  return undefined;
}
