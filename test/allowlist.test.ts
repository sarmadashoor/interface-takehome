/**
 * The action allowlist, and the dataflow that makes a navigate replayable.
 *
 * Both are about the same failure: an action that looks fine in the artifact and
 * is wrong at execution time — one because it leaves the permitted surface, the
 * other because it points at a record from a different run.
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import {
  checkAllowlist,
  checkDispatchAllowed,
  denyAll,
  resolveNavigation,
  type ActionAllowlist,
  type DispatchContext,
  validateAllowlist,
} from "../src/domain/chokepoint";
import {
  compileFlow,
  MIN_CONFIDENCE_FLOOR,
  MIN_CONFIDENCE_RATIO,
} from "../src/domain/compile/compileFlow";
import { resolveTarget, STABILITY_WEIGHT } from "../src/domain/resolver";
import { DOLIBARR_FAMILY_WEIGHTS } from "../src/adapters/playwright/weights";
import { executeReplay } from "../src/domain/replay/executor";
import { safeParseAppProfile, safeParseCapability } from "../src/domain/schema.zod";
import { checkCapabilityIntegrity, errorsOnly } from "../src/domain/integrity";
import { FakeEvidence, FakeOperator, FakeSurface, el, obs, sv } from "./fakes/FakeSurface";
import type { AppProfile } from "../src/domain/profile";
import type { OwnershipState } from "../src/domain/ownership";
import profileJson from "../profiles/dolibarr.json";

const permissive = (): ActionAllowlist => ({
  hosts: ["app.local"],
  routePrefixes: ["/"],
  actionKinds: ["navigate", "click", "fill", "select", "read", "waitFor"],
});

const ctx = (over: Partial<DispatchContext> = {}): DispatchContext => ({
  ownership: "AUTOMATION",
  risk: "read",
  approval: "approved",
  mode: "unattended",
  allowlist: permissive(),
  action: { kind: "waitFor" },
  origin: "http://app.local",
  ...over,
});

/* ================================================================== */

describe("the allowlist refuses what is outside it", () => {
  it("refuses an action kind that is not permitted", () => {
    const r = checkAllowlist(ctx({ allowlist: { ...permissive(), actionKinds: ["read"] }, action: { kind: "click", handle: "h" } }));
    expect(r?.kind).toBe("allowlist");
    expect(r?.reason).toMatch(/action kind "click" is not in the allowlist/);
  });

  it("refuses a navigate to another host", () => {
    const r = checkAllowlist(ctx({ action: { kind: "navigate", path: "http://evil.example/x" } }));
    expect(r?.kind).toBe("allowlist");
    expect(r?.reason).toMatch(/host "evil.example"/);
  });

  it("refuses a navigate to a route outside the permitted prefixes", () => {
    const r = checkAllowlist(
      ctx({
        allowlist: { ...permissive(), routePrefixes: ["/societe/"] },
        action: { kind: "navigate", path: "/admin/tools.php" },
      }),
    );
    expect(r?.reason).toMatch(/route "\/admin\/tools.php" matches no permitted prefix/);
  });

  it("permits a relative navigate that resolves onto a permitted host and route", () => {
    expect(
      checkAllowlist(
        ctx({
          allowlist: { ...permissive(), routePrefixes: ["/societe/"] },
          action: { kind: "navigate", path: "/societe/list.php?limit=1" },
        }),
      ),
    ).toBeUndefined();
  });

  it("an ABSOLUTE path wins over the origin — this is the case it exists for", () => {
    // Resolving relative-only would make an off-host absolute URL look local.
    expect(resolveNavigation("http://elsewhere.test/a", "http://app.local")?.host).toBe("elsewhere.test");
    expect(resolveNavigation("/a", "http://app.local")?.host).toBe("app.local");
  });

  it("is closed by default: empty lists permit nothing", () => {
    const d = denyAll();
    expect(checkAllowlist(ctx({ allowlist: d, action: { kind: "waitFor" } }))?.kind).toBe("allowlist");
    expect(checkAllowlist(ctx({ allowlist: d, action: { kind: "navigate", path: "/" } }))?.kind).toBe("allowlist");
  });
});

describe("where the allowlist sits among the guards", () => {
  it("ownership still wins: if a human holds the session, nothing else matters", () => {
    const r = checkDispatchAllowed(ctx({ ownership: "HUMAN_ACTIVE", allowlist: denyAll() }));
    expect(r?.kind).toBe("ownership");
  });

  it("the allowlist is checked BEFORE policy, so approving harder cannot reach past it", () => {
    // An irreversible capability unattended would be a POLICY refusal. With the
    // action also off-allowlist, the allowlist must be the one reported: it is
    // out of bounds regardless of how the run was approved.
    const r = checkDispatchAllowed(
      ctx({
        risk: "irreversible",
        mode: "unattended",
        action: { kind: "navigate", path: "http://evil.example/x" },
      }),
    );
    expect(r?.kind).toBe("allowlist");
  });

  it("a permitted action on an over-risky capability still hits policy", () => {
    expect(checkDispatchAllowed(ctx({ risk: "irreversible", mode: "unattended" }))?.kind).toBe("policy");
  });
});

/* ================================================================== */

const profile = (() => {
  const r = safeParseAppProfile(profileJson);
  if (!r.ok) throw new Error("shipped profile invalid");
  return r.value as AppProfile;
})();

const spec = () => ({ type: "string" as const, required: true, description: "d", sensitivity: "internal" as const });

/** A transcript shaped like the real one: a commit that produces `facid`, then
 *  a navigate BACK to that record by literal URL. */
const transcriptWithProducedId = () =>
  ({
    goalId: "g",
    capabilityId: "test.invoice",
    planner: "scripted:test",
    startedAt: "2026-08-15T10:00:00.000Z",
    finishedAt: "2026-08-15T10:00:10.000Z",
    entryPath: "/create",
    finalUrl: "http://h/card.php?facid=471",
    rejectedProposals: [],
    entries: [
      {
        iteration: 0,
        observedUrl: "http://h/card.php?action=create",
        observedTitle: "t",
        elementsSeen: 3,
        action: { kind: "click" },
        rationale: "save the draft",
        handle: "h1",
        observedSignals: [{ family: "dom_name", value: "save" }],
        dispatched: true,
        result: { ok: true },
        // THE COMMIT. facid did not exist before; it does after.
        urlAfter: "http://h/card.php?facid=471",
      },
      {
        iteration: 1,
        observedUrl: "http://h/list.php",
        observedTitle: "t",
        elementsSeen: 3,
        action: { kind: "navigate", path: "/card.php?facid=471" },
        rationale: "go back to the invoice",
        dispatched: true,
        result: { ok: true },
        urlAfter: "http://h/card.php?facid=471",
      },
    ],
    stop: { reason: "goal_met" as const, atIteration: 2, detail: "done" },
  }) as never;

const compiled = () =>
  compileFlow({
    goal: {
      id: "g",
      capabilityId: "test.invoice",
      title: "t",
      description: "d",
      entryPath: "/create",
      risk: "reversible_write",
      parameters: {},
      outputs: {},
      outcomes: [],
      maxSteps: 6,
      timeoutMs: 5000,
    },
    transcript: transcriptWithProducedId(),
    profile,
    compilerVersion: "test/0",
    discoveredAt: "2026-08-15T10:00:00.000Z",
    appVersionObserved: "23.0.3",
  });

describe("dataflow: a produced record id is not a constant", () => {
  it("parameterises the navigate and makes the producing step capture it", () => {
    const { capability } = compiled();
    const nav = capability.steps[1]!;
    expect(nav.action).toMatchObject({ kind: "navigate", path: "/card.php?facid={facid}" });
    // The capture is attached to the step that PRODUCED the value, not the one
    // that consumes it.
    expect(capability.steps[0]!.capture).toEqual({ facid: { from: "url_param", param: "facid" } });
    expect(JSON.stringify(capability)).not.toContain("facid=471");
  });

  it("explains the rewrite in the compile report rather than doing it silently", () => {
    const { report } = compiled();
    expect(report.notes.join(" ")).toMatch(/value is a RESULT of this run, not a constant/);
  });

  it("still passes zod and integrity", () => {
    const { capability } = compiled();
    const p = safeParseCapability(capability);
    expect(p.ok ? errorsOnly(checkCapabilityIntegrity(p.value)) : p.issues).toEqual([]);
  });

  it("catches the SAME id under a DIFFERENT parameter name", () => {
    // The real case: card.php?facid=472 then note.php?id=472 — same invoice,
    // different parameter name on that tab. Matching only on "facid=" left one
    // literal id in the artifact.
    const t = JSON.parse(JSON.stringify(transcriptWithProducedId()));
    t.entries[1].action = { kind: "navigate", path: "/note.php?id=471" };
    t.entries[1].urlAfter = "http://h/note.php?id=471";
    const { capability } = compileFlow({
      goal: { id: "g", capabilityId: "test.invoice", title: "t", description: "d", entryPath: "/create", risk: "reversible_write", parameters: {}, outputs: {}, outcomes: [], maxSteps: 6, timeoutMs: 5000 },
      transcript: t,
      profile,
      compilerVersion: "test/0",
      discoveredAt: "2026-08-15T10:00:00.000Z",
      appVersionObserved: "23.0.3",
    });
    expect(capability.steps[1]!.action).toMatchObject({ path: "/note.php?id={facid}" });
    expect(JSON.stringify(capability)).not.toContain("471");
  });

  it("does NOT rewrite a single-character coincidence", () => {
    // A produced `page=1` must not turn an unrelated `limit=1` into
    // `limit={page}` — a subtler break than the bug it would be fixing.
    const t = JSON.parse(JSON.stringify(transcriptWithProducedId()));
    t.entries[0].urlAfter = "http://h/card.php?page=1";
    t.entries[1].action = { kind: "navigate", path: "/list.php?limit=1" };
    t.entries[1].urlAfter = "http://h/list.php?limit=1";
    const { capability } = compileFlow({
      goal: { id: "g", capabilityId: "test.invoice", title: "t", description: "d", entryPath: "/create", risk: "reversible_write", parameters: {}, outputs: {}, outcomes: [], maxSteps: 6, timeoutMs: 5000 },
      transcript: t,
      profile,
      compilerVersion: "test/0",
      discoveredAt: "2026-08-15T10:00:00.000Z",
      appVersionObserved: "23.0.3",
    });
    expect(capability.steps[1]!.action).toMatchObject({ path: "/list.php?limit=1" });
  });

  it("leaves a genuinely constant route alone", () => {
    // /list.php?limit=1 is a constant; templating it would be wrong.
    const t = JSON.parse(JSON.stringify(transcriptWithProducedId()));
    t.entries[1].action = { kind: "navigate", path: "/list.php?limit=1" };
    t.entries[1].urlAfter = "http://h/list.php?limit=1";
    const { capability } = compileFlow({
      goal: { id: "g", capabilityId: "test.invoice", title: "t", description: "d", entryPath: "/create", risk: "reversible_write", parameters: {}, outputs: {}, outcomes: [], maxSteps: 6, timeoutMs: 5000 },
      transcript: t,
      profile,
      compilerVersion: "test/0",
      discoveredAt: "2026-08-15T10:00:00.000Z",
      appVersionObserved: "23.0.3",
    });
    expect(capability.steps[1]!.action).toMatchObject({ path: "/list.php?limit=1" });
    expect(capability.steps[0]!.capture).toBeUndefined();
  });
});

describe("REGRESSION: a target must be able to resolve itself", () => {
  it("a positional-only target's threshold is below its own achievable score", () => {
    // It was not. `minConfidence` came from raw Signal.confidence (0.55 -> 0.33)
    // while the resolver scores confidence x stability x familyWeight
    // (0.55 x 0.2 x 0.5 = 0.055), so a positional-only target refused itself on
    // a perfect match — and refused as `below_min_confidence`, which routes to
    // AMBIGUITY and escalates. A compiler arithmetic bug presenting as "the
    // automation was unsure, please take over".
    const t = JSON.parse(JSON.stringify(transcriptWithProducedId()));
    t.entries[0].observedSignals = [{ family: "structural_path", path: "tbody > tr:nth-of-type(3) > a" }];
    const { capability } = compileFlow({
      goal: { id: "g", capabilityId: "test.invoice", title: "t", description: "d", entryPath: "/create", risk: "reversible_write", parameters: {}, outputs: {}, outcomes: [], maxSteps: 6, timeoutMs: 5000 },
      transcript: t,
      profile,
      compilerVersion: "test/0",
      discoveredAt: "2026-08-15T10:00:00.000Z",
      appVersionObserved: "23.0.3",
      familyWeights: DOLIBARR_FAMILY_WEIGHTS,
    });
    const target = capability.steps[0]!.target!;
    const only = target.candidates[0]!;
    const achievable =
      only.confidence * STABILITY_WEIGHT[only.stability] * DOLIBARR_FAMILY_WEIGHTS[only.family];
    expect(target.minConfidence).toBeLessThanOrEqual(achievable);
    // AND THE OTHER DIRECTION. `<= achievable` alone is satisfied by ANY lower
    // bar, including zero, so on its own this assertion defends the direction of
    // the original defect and nothing else — mutation testing confirmed the
    // ratio could be set to 0 with the whole suite still green. The bar must
    // also be a meaningful fraction of what the target can actually reach.
    expect(target.minConfidence).toBeCloseTo(achievable * MIN_CONFIDENCE_RATIO, 3);
  });

  it("and it actually resolves against the element it was recorded from", () => {
    const t = JSON.parse(JSON.stringify(transcriptWithProducedId()));
    t.entries[0].observedSignals = [{ family: "structural_path", path: "tbody > tr:nth-of-type(3) > a" }];
    const { capability } = compileFlow({
      goal: { id: "g", capabilityId: "test.invoice", title: "t", description: "d", entryPath: "/create", risk: "reversible_write", parameters: {}, outputs: {}, outcomes: [], maxSteps: 6, timeoutMs: 5000 },
      transcript: t,
      profile,
      compilerVersion: "test/0",
      discoveredAt: "2026-08-15T10:00:00.000Z",
      appVersionObserved: "23.0.3",
      familyWeights: DOLIBARR_FAMILY_WEIGHTS,
    });
    const r = resolveTarget(
      capability.steps[0]!.target!,
      obs("http://h/x", [el("row", [sv({ family: "structural_path", path: "tbody > tr:nth-of-type(3) > a" })])]),
      DOLIBARR_FAMILY_WEIGHTS,
    );
    expect(r.ok).toBe(true);
  });
});

describe("replay resolves a captured value, and refuses to guess", () => {
  const harness = (surface: FakeSurface) => {
    const evidence = new FakeEvidence();
    return {
      evidence,
      deps: {
        surface,
        evidence,
        operator: new FakeOperator(),
        allowlist: { hosts: ["fake.local"], routePrefixes: ["/"], actionKinds: ["navigate", "click", "read", "waitFor"] } as ActionAllowlist,
        ownership: (): OwnershipState => "AUTOMATION",
        now: () => "2026-08-15T10:00:00.000Z",
        newId: (p: string) => `${p}-1`,
      },
    };
  };

  it("substitutes a value captured earlier in the SAME run", async () => {
    const surface = new FakeSurface([
      obs("http://fake.local/card.php?facid=999", [el("save", [sv({ family: "dom_name", value: "save" })])]),
    ]);
    const { capability } = compiled();
    const cap = safeParseCapability(capability);
    if (!cap.ok) throw new Error("compiled artifact invalid");
    const h = harness(surface);

    await executeReplay(cap.value, {}, h.deps, { runId: "r1", mode: "attended" });

    // 999 — this run's id, from the fake's URL — not 471 from the recording.
    // [0] is the entry-point navigation; the step's navigate is the last one.
    const navigated = surface.acted.filter((a) => a.kind === "navigate").at(-1);
    expect(navigated).toMatchObject({ path: "/card.php?facid=999" });
  });

  it("an unresolvable placeholder FAILS rather than navigating to a literal brace", async () => {
    // Isolated to the navigate: a capability consisting of ONLY the templated
    // step, with no capture and no input able to supply it.
    const surface = new FakeSurface([obs("http://fake.local/anywhere", [el("x", [sv({ family: "dom_id", value: "x" })])])]);
    const { capability } = compiled();
    const navStep = { ...capability.steps[1]!, index: 0 };
    const cap = safeParseCapability({ ...capability, steps: [navStep] });
    if (!cap.ok) throw new Error(JSON.stringify(cap.issues).slice(0, 300));
    const h = harness(surface);

    const r = await executeReplay(cap.value, {}, h.deps, { runId: "r2", mode: "attended" });
    expect(r.status).toBe("failure");
    if (r.status === "failure") expect(r.observed).toMatch(/\{facid\}/);
    // Nothing containing a brace ever reached the surface.
    expect(surface.acted.some((a) => a.kind === "navigate" && a.path.includes("{"))).toBe(false);
  });

  it("an INPUT can supply the placeholder when no step captured it", async () => {
    const surface = new FakeSurface([obs("http://fake.local/anywhere", [el("x", [sv({ family: "dom_id", value: "x" })])])]);
    const { capability } = compiled();
    const navStep = { ...capability.steps[1]!, index: 0 };
    const cap = safeParseCapability({ ...capability, steps: [navStep] });
    if (!cap.ok) throw new Error("invalid");
    const h = harness(surface);

    await executeReplay(cap.value, { facid: "12" }, h.deps, { runId: "r3", mode: "attended" });
    expect(surface.acted.filter((a) => a.kind === "navigate").at(-1)).toMatchObject({ path: "/card.php?facid=12" });
  });
});

describe("a richer signal is captured when — and only when — a human will need it", () => {
  const run = async (script: ReturnType<typeof obs>[], capOver: Parameters<typeof safeParseCapability>[0]) => {
    const surface = new FakeSurface(script);
    const evidence = new FakeEvidence();
    const cap = safeParseCapability(capOver);
    if (!cap.ok) throw new Error(JSON.stringify(cap.issues).slice(0, 300));
    const r = await executeReplay(cap.value, {}, {
      surface,
      evidence,
      operator: new FakeOperator(),
      allowlist: { hosts: ["fake.local"], routePrefixes: ["/"], actionKinds: ["navigate", "click", "read", "waitFor"] } as ActionAllowlist,
      ownership: (): OwnershipState => "AUTOMATION",
      now: () => "2026-08-15T10:00:00.000Z",
      newId: (p: string) => `${p}-1`,
    }, { runId: "r", mode: "attended" });
    return { r, evidence };
  };

  it("captures diagnostics on failure", async () => {
    const { capability } = compiled();
    // Force a failure: no element matches the click target.
    const { r, evidence } = await run(
      [obs("http://fake.local/card.php", [el("other", [sv({ family: "dom_id", value: "other" })])])],
      capability,
    );
    expect(r.status).toBe("failure");
    expect(evidence.diagnostics).toHaveLength(1);
    expect(evidence.diagnostics[0]!.reason).toMatch(/failure at step/);
  });

  it("does NOT capture on success — a screenshot cannot be redacted", async () => {
    const { capability } = compiled();
    const { r, evidence } = await run(
      [obs("http://fake.local/card.php?facid=999", [el("save", [sv({ family: "dom_name", value: "save" })])])],
      capability,
    );
    expect(r.status).toBe("success");
    expect(evidence.diagnostics).toHaveLength(0);
  });
});

describe("a truncated observation is not drift", () => {
  const harness2 = (surface: FakeSurface) => {
    const evidence = new FakeEvidence();
    return {
      evidence,
      deps: {
        surface,
        evidence,
        operator: new FakeOperator(),
        allowlist: { hosts: ["fake.local"], routePrefixes: ["/"], actionKinds: ["navigate", "click", "read", "waitFor"] } as ActionAllowlist,
        ownership: (): OwnershipState => "AUTOMATION",
        now: () => "2026-08-16T10:00:00.000Z",
        newId: (p: string) => `${p}-1`,
      },
    };
  };

  /** A page where the target is genuinely absent AND perception says it filtered. */
  const filtered = (perception?: { addressable: number; excludedAsChrome: number; kept: number }) => {
    const o = obs("http://fake.local/entry", [el("other", [sv({ family: "dom_id", value: "other" })])]);
    return perception === undefined ? o : { ...o, perception };
  };

  const run = async (surface: FakeSurface) => {
    const { capability } = compiled();
    const cap = safeParseCapability(capability);
    if (!cap.ok) throw new Error("invalid");
    const h = harness2(surface);
    const r = await executeReplay(cap.value, {}, h.deps, { runId: "r", mode: "attended" });
    return { r, evidence: h.evidence };
  };

  it("says TRUNCATED OBSERVATION when perception filtered elements away", async () => {
    // 120 dropped is what chrome exclusion actually removes per Dolibarr page.
    const { r, evidence } = await run(
      new FakeSurface([filtered({ addressable: 374, excludedAsChrome: 120, kept: 254 })]),
    );
    expect(r.status).toBe("failure");
    if (r.status === "failure") {
      expect(r.observed).toMatch(/TRUNCATED OBSERVATION, not necessarily drift/);
      expect(r.observed).toContain("120 of 374");
      expect(r.observed).toMatch(/may lie outside the\s+observation window/);
    }
    expect(evidence.events.map((e) => e.event.kind)).toContain("window_suspect");
  });

  it("reports plain drift when perception filtered NOTHING", async () => {
    // Same failure, unfiltered observation: the element really is absent, and
    // the reviewer should be looking at the application.
    const { r, evidence } = await run(
      new FakeSurface([filtered({ addressable: 254, excludedAsChrome: 0, kept: 254 })]),
    );
    expect(r.status).toBe("failure");
    if (r.status === "failure") {
      expect(r.observed).toMatch(/resolver refused: no_candidates_matched/);
      expect(r.observed).not.toMatch(/TRUNCATED/);
    }
    expect(evidence.events.map((e) => e.event.kind)).not.toContain("window_suspect");
  });

  it("stays silent when the adapter reports no perception summary at all", async () => {
    // Absent report means "no summarisation happened" is unknown, not false —
    // but claiming truncation without evidence would be the same overreach in
    // the other direction.
    const { r, evidence } = await run(new FakeSurface([filtered()]));
    if (r.status === "failure") expect(r.observed).not.toMatch(/TRUNCATED/);
    expect(evidence.events.map((e) => e.event.kind)).not.toContain("window_suspect");
  });
});

/**
 * The allowlist arrived through `JSON.parse(...) as ActionAllowlist` — an
 * unchecked cast on the one input that decides what automation may touch. A
 * typo'd field left it `undefined` and `checkAllowlist` threw a TypeError from
 * inside the guard, mid-run, which is not a `Refusal` and so escaped the
 * executor's catch entirely: no result, no evidence, a stack trace.
 */
describe("validateAllowlist — a malformed config is a refusal, never a TypeError", () => {
  const good = { hosts: ["localhost:8080"], routePrefixes: ["/societe/"], actionKinds: ["navigate", "click"] };

  it("accepts a well-formed allowlist", () => {
    const r = validateAllowlist(good);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.allowlist.hosts).toEqual(["localhost:8080"]);
  });

  it("accepts the shipped config files", () => {
    for (const p of ["config/allowlist.json", "config/allowlist-restricted.json"]) {
      const r = validateAllowlist(JSON.parse(readFileSync(p, "utf8")));
      expect(r.ok, `${p} should validate`).toBe(true);
    }
  });

  it("permits nothing when every list is empty — closed by default", () => {
    const r = validateAllowlist({ hosts: [], routePrefixes: [], actionKinds: [] });
    expect(r.ok).toBe(true);
  });

  // The two shapes that actually crashed, from the audit.
  it("rejects a typo'd routePrefixes and names the field", () => {
    const r = validateAllowlist({ ...good, routePrefixes: undefined, routePrefix: ["/societe/"] });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.problems.map((p) => p.path)).toContain("routePrefixes");
    expect(r.problems.find((p) => p.path === "routePrefix")!.message).toMatch(/did you mean "routePrefixes"/);
  });

  it("rejects a typo'd actionKinds — the shape that reached checkAllowlist", () => {
    const r = validateAllowlist({ hosts: good.hosts, routePrefixes: good.routePrefixes, actionKind: ["navigate"] });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.problems.map((p) => p.path)).toContain("actionKinds");
  });

  it("says an absent field is not an empty one", () => {
    const r = validateAllowlist({ hosts: [], routePrefixes: [] });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.problems[0]!.message).toMatch(/absent field is not an empty one/);
  });

  /**
   * The comment travels with the config on purpose: tools/replay.ts records the
   * allowlist verbatim into every result.json, so a reviewer reading the
   * evidence meets the reasoning there. Rebuilding the object during validation
   * silently deleted it and made 29 shipped evidence files record a shape the
   * code could no longer emit.
   */
  it("PRESERVES unknown keys rather than rebuilding the object", () => {
    const r = validateAllowlist({ ...good, _comment: ["why this is deployment config"] });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect((r.allowlist as unknown as Record<string, unknown>)["_comment"]).toEqual(["why this is deployment config"]);
  });

  it("round-trips the shipped config byte for byte", () => {
    for (const p of ["config/allowlist.json", "config/allowlist-restricted.json"]) {
      const raw = JSON.parse(readFileSync(p, "utf8"));
      const r = validateAllowlist(raw);
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      // What lands in result.json must equal what the operator wrote.
      expect(r.allowlist).toEqual(raw);
    }
  });

  it("rejects an action kind that is not one", () => {
    const r = validateAllowlist({ ...good, actionKinds: ["navigate", "teleport"] });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.problems[0]!.message).toMatch(/is not an action kind/);
  });

  it("rejects wrong types and non-objects rather than coercing", () => {
    expect(validateAllowlist({ ...good, hosts: "localhost:8080" }).ok).toBe(false);
    expect(validateAllowlist({ ...good, hosts: [8080] }).ok).toBe(false);
    expect(validateAllowlist(null).ok).toBe(false);
    expect(validateAllowlist([]).ok).toBe(false);
  });

  /** The end-to-end property: whatever validate accepts, the guard cannot throw on. */
  it("anything it accepts, checkAllowlist can evaluate without throwing", () => {
    const r = validateAllowlist({ hosts: [], routePrefixes: [], actionKinds: [] });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(() =>
      checkDispatchAllowed({
        ownership: "AUTOMATION",
        risk: "read",
        approval: "draft",
        mode: "unattended",
        allowlist: r.allowlist,
        action: { kind: "navigate", path: "/x" },
        origin: "http://localhost:8080",
      }),
    ).not.toThrow();
  });
});

/**
 * THE RATIO ITSELF, pinned in both directions.
 *
 * Mutation testing found the only assertion on this number was one-sided:
 * `minConfidence <= achievable`, which every lower bar satisfies. Setting the
 * ratio to 0.1, to 0.95, or to zero outright — the refusal mechanism disabled on
 * every artifact the compiler emits — left all 374 tests green.
 *
 * The resolver's stability weights are pinned hard by comparison (changing
 * value_derived 0.3 -> 1.0 fails four tests). The compiler's ratio is quoted in
 * REPORT §4 and its derived bars appear in evidence/ablation/ as measurements,
 * so it deserves the same treatment.
 */
describe("the compiled minConfidence ratio is pinned in BOTH directions", () => {
  const compileWith = (signals: unknown[]) => {
    const t = JSON.parse(JSON.stringify(transcriptWithProducedId()));
    t.entries[0].observedSignals = signals;
    return compileFlow({
      goal: { id: "g", capabilityId: "test.invoice", title: "t", description: "d", entryPath: "/create", risk: "reversible_write", parameters: {}, outputs: {}, outcomes: [], maxSteps: 6, timeoutMs: 5000 },
      transcript: t,
      profile,
      compilerVersion: "test/0",
      discoveredAt: "2026-08-15T10:00:00.000Z",
      appVersionObserved: "23.0.3",
      familyWeights: DOLIBARR_FAMILY_WEIGHTS,
    }).capability;
  };

  const achievableOf = (target: { candidates: { confidence: number; stability: keyof typeof STABILITY_WEIGHT; family: keyof typeof DOLIBARR_FAMILY_WEIGHTS }[] }) =>
    Math.max(
      ...target.candidates.map(
        (c) => c.confidence * STABILITY_WEIGHT[c.stability] * DOLIBARR_FAMILY_WEIGHTS[c.family],
      ),
    );

  it("is exactly the documented 0.6 — REPORT §4 and evidence/ablation/ quote it", () => {
    expect(MIN_CONFIDENCE_RATIO).toBe(0.6);
    expect(MIN_CONFIDENCE_FLOOR).toBe(0.02);
  });

  it("a stable dom_id target's bar is 60% of what that target can reach", () => {
    const cap = compileWith([{ family: "dom_id", value: "socid" }]);
    const target = cap.steps[0]!.target!;
    const achievable = achievableOf(target);
    expect(target.minConfidence).toBeCloseTo(achievable * MIN_CONFIDENCE_RATIO, 3);
    // Explicitly NOT zero, and explicitly not the full score: the two failure
    // modes a one-sided bound cannot see.
    expect(target.minConfidence).toBeGreaterThan(0);
    expect(target.minConfidence).toBeLessThan(achievable);
  });

  it("a multi-signal target's bar is 60% of the BEST candidate, not of the worst", () => {
    const cap = compileWith([
      { family: "dom_id", value: "socid" },
      { family: "structural_path", path: "tbody > tr:nth-of-type(3) > a" },
    ]);
    const target = cap.steps[0]!.target!;
    expect(target.candidates.length).toBeGreaterThan(1);
    expect(target.minConfidence).toBeCloseTo(achievableOf(target) * MIN_CONFIDENCE_RATIO, 3);
  });

  it("the weakest real target still gets the ratio, not the floor", () => {
    // A positional-only structural_path is the weakest thing this adapter
    // produces: 0.055 achievable, so the bar is 0.033 — ABOVE the 0.02 floor.
    // Worth pinning as a fact rather than an assumption: I expected the floor to
    // bind here and it does not, which means the floor is not reached by any
    // signal this adapter emits. It is a guard against a future weight, not a
    // live branch.
    const cap = compileWith([{ family: "structural_path", path: "tbody > tr:nth-of-type(3) > a" }]);
    const target = cap.steps[0]!.target!;
    const achievable = achievableOf(target);
    expect(achievable).toBeCloseTo(0.055, 3);
    expect(target.minConfidence).toBeCloseTo(achievable * MIN_CONFIDENCE_RATIO, 3);
    expect(target.minConfidence).toBeGreaterThan(MIN_CONFIDENCE_FLOOR);
    // Still resolvable against its own recording — the original defect.
    expect(target.minConfidence).toBeLessThanOrEqual(achievable);
  });

  it("every target in a compiled capability obeys the ratio", () => {
    const cap = compileWith([{ family: "dom_id", value: "socid" }]);
    for (const step of cap.steps) {
      if (step.target === undefined) continue;
      const achievable = achievableOf(step.target);
      const expected = Math.max(
        MIN_CONFIDENCE_FLOOR,
        Number((achievable * MIN_CONFIDENCE_RATIO).toFixed(3)),
      );
      expect(step.target.minConfidence).toBeCloseTo(expected, 3);
    }
  });
});
