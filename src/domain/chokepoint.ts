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
import type { SurfaceAction } from "./ports";
import type { OwnershipState } from "./ownership";
import { checkAutomationMayAct } from "./ownership";
import { riskAllowsUnattended, type RunMode } from "./policy";

/**
 * The action allowlist. EXPLICIT AND CONFIGURABLE, and deliberately NOT part of
 * any artifact.
 *
 * An artifact is meant to be portable across tenants running the same vendor
 * product; those tenants are on different hosts. Baking permitted hosts into
 * the capability would make the artifact tenant-specific for a reason that has
 * nothing to do with the flow. This is deployment configuration — it belongs to
 * the operator, alongside credentials, not to the recorded capability.
 *
 * There is deliberately NO default. `DispatchContext.allowlist` is required, so
 * a caller who never thought about it cannot get the permissive behaviour;
 * `denyAll()` is available for when that is genuinely what you want. Every
 * field is closed by default: an empty list permits nothing.
 */
export interface ActionAllowlist {
  /**
   * Permitted hosts, matched exactly, including port (`localhost:8080`).
   * No wildcards: a wildcard host list is how an allowlist becomes a formality.
   */
  hosts: string[];
  /** Permitted route prefixes on those hosts, e.g. `/societe/`. */
  routePrefixes: string[];
  /** Permitted action kinds. An action kind absent here is refused outright. */
  actionKinds: SurfaceAction["kind"][];
}

export const denyAll = (): ActionAllowlist => ({ hosts: [], routePrefixes: [], actionKinds: [] });

export interface DispatchContext {
  ownership: OwnershipState;
  risk: RiskClass;
  approval: "draft" | "approved";
  mode: RunMode;
  /** REQUIRED. See ActionAllowlist — there is no permissive default. */
  allowlist: ActionAllowlist;
  /** The action about to be dispatched. */
  action: SurfaceAction;
  /**
   * Where a relative navigate path would resolve to. Supplied by the caller
   * from `Surface.profile.origin`, so the domain never learns a base URL of its
   * own — it only needs somewhere to resolve a relative path against in order
   * to ask "which host is this".
   */
  origin: string;
}

export interface DispatchRefusal {
  refused: true;
  kind: "ownership" | "policy" | "allowlist";
  reason: string;
  ownershipState: OwnershipState;
}

/**
 * Resolve what host and route a navigate would actually reach.
 *
 * An absolute path wins over the origin, which is the whole point: a capability
 * (or a drifted app issuing a redirect-style path) can name another host, and
 * resolving relative-only would silently make that look local.
 */
export function resolveNavigation(path: string, origin: string): { host: string; route: string } | undefined {
  try {
    const u = new URL(path, origin);
    return { host: u.host, route: u.pathname };
  } catch {
    return undefined;
  }
}

/**
 * Allowlist check, separated so it is testable on its own and so the order of
 * the three guards is visible in one place.
 */
export function checkAllowlist(ctx: DispatchContext): DispatchRefusal | undefined {
  const deny = (reason: string): DispatchRefusal => ({
    refused: true,
    kind: "allowlist",
    reason,
    ownershipState: ctx.ownership,
  });

  if (!ctx.allowlist.actionKinds.includes(ctx.action.kind)) {
    return deny(
      `action kind "${ctx.action.kind}" is not in the allowlist ` +
        `(permitted: ${ctx.allowlist.actionKinds.join(", ") || "none"})`,
    );
  }

  if (ctx.action.kind === "navigate") {
    const target = resolveNavigation(ctx.action.path, ctx.origin);
    if (target === undefined) {
      return deny(`navigate path "${ctx.action.path}" is not a resolvable URL`);
    }
    if (!ctx.allowlist.hosts.includes(target.host)) {
      return deny(
        `navigate to host "${target.host}" is not in the allowlist ` +
          `(permitted: ${ctx.allowlist.hosts.join(", ") || "none"})`,
      );
    }
    if (!ctx.allowlist.routePrefixes.some((prefix) => target.route.startsWith(prefix))) {
      return deny(
        `navigate to route "${target.route}" matches no permitted prefix ` +
          `(permitted: ${ctx.allowlist.routePrefixes.join(", ") || "none"})`,
      );
    }
  }

  return undefined;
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

  // The allowlist is checked BEFORE policy. Policy answers "is this capability
  // permitted to run like this"; the allowlist answers "is this action
  // permitted at all". An action outside the allowlist is out of bounds
  // regardless of how the run was approved, so approving harder must never be
  // able to reach it.
  const allowlist = checkAllowlist(ctx);
  if (allowlist) return allowlist;

  if (ctx.mode === "unattended" && !riskAllowsUnattended(ctx.risk, ctx.approval)) {
    const reason =
      ctx.risk === "irreversible"
        ? 'risk "irreversible" always requires human confirmation; approval state is irrelevant'
        : `risk "${ctx.risk}" requires approval === "approved" for unattended operation (is "${ctx.approval}")`;
    return { refused: true, kind: "policy", reason, ownershipState: ctx.ownership };
  }

  return undefined;
}
