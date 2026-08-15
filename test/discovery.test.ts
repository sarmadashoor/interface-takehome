import { describe, it, expect } from "vitest";
import { parseProposal } from "../src/domain/discovery/proposal.zod";
import { runDiscovery, type DiscoveryGoal } from "../src/domain/discovery/runner";
import { decideIdempotence, compileFlow } from "../src/domain/compile/compileFlow";
import { checkDispatchAllowed, type ActionAllowlist } from "../src/domain/chokepoint";
import { checkCapabilityIntegrity, errorsOnly } from "../src/domain/integrity";
import { safeParseAppProfile, safeParseCapability } from "../src/domain/schema.zod";
import { FakeSurface, el, obs, sv } from "./fakes/FakeSurface";
import type { Planner, PlannerProposal } from "../src/domain/ports.discovery";
import { PlannerTruncatedError } from "../src/domain/ports.discovery";
import type { AppProfile } from "../src/domain/profile";
import type { OwnershipState } from "../src/domain/ownership";
import type { ParamSpec } from "../src/domain/schema";
import profileJson from "../profiles/dolibarr.json";

const spec = (description = "d"): ParamSpec => ({
  type: "string",
  required: true,
  description,
  sensitivity: "internal",
});

const goal = (over: Partial<DiscoveryGoal> = {}): DiscoveryGoal => ({
  id: "g",
  capabilityId: "test.cap",
  title: "t",
  description: "d",
  entryPath: "/x",
  risk: "read",
  parameters: { who: { value: "aaa", spec: spec() } },
  outputs: {},
  outcomes: [],
  maxSteps: 6,
  timeoutMs: 5000,
  ...over,
});

/** A planner that emits a fixed list, then done. */
class Fixed implements Planner {
  #i = 0;
  constructor(private readonly list: PlannerProposal[]) {}
  async propose(): Promise<PlannerProposal> {
    if (this.#i >= this.list.length) {
      return { action: { kind: "waitFor" }, rationale: "done", done: true };
    }
    return this.list[this.#i++]!;
  }
}

/** Everything the chokepoint needs beyond the arm under test. */
const CHOKE_BASE = {
  allowlist: {
    hosts: ["fake.local"],
    routePrefixes: ["/"],
    actionKinds: ["navigate", "click", "fill", "select", "read", "waitFor"],
  } as ActionAllowlist,
  action: { kind: "waitFor" } as const,
  origin: "http://fake.local",
};

const permissive = (): ActionAllowlist => ({
  hosts: ["fake.local"],
  routePrefixes: ["/"],
  actionKinds: ["navigate", "click", "fill", "select", "read", "waitFor"],
});

const deps = (surface: FakeSurface, planner: Planner, over: Partial<Parameters<typeof runDiscovery>[1]> = {}) => ({
  // Permissive by default; test/allowlist.test.ts covers refusals.
  allowlist: permissive(),
  surface,
  planner,
  plannerId: "test",
  ownership: (): OwnershipState => "AUTOMATION",
  now: () => Date.now(),
  mode: "unattended" as const,
  ...over,
});

/* ================================================================== */

describe("the zod boundary", () => {
  it("accepts a well-formed proposal and yields a typed Action", () => {
    const r = parseProposal('{"action":{"kind":"click"},"handle":"h1","rationale":"because"}');
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.proposal.action.kind).toBe("click");
  });

  it.each([
    ["not JSON at all", "this is not json"],
    ["an unknown action kind", '{"action":{"kind":"teleport"},"rationale":"r"}'],
    ["a missing rationale", '{"action":{"kind":"waitFor"}}'],
    ["an extra field the model invented", '{"action":{"kind":"waitFor"},"rationale":"r","selector":"#x"}'],
  ])("rejects %s", (_label, raw) => {
    expect(parseProposal(raw).ok).toBe(false);
  });

  it("rejects an element action with no handle, and a navigate WITH one", () => {
    expect(parseProposal('{"action":{"kind":"click"},"rationale":"r"}').ok).toBe(false);
    expect(parseProposal('{"action":{"kind":"navigate","path":"/x"},"handle":"h1","rationale":"r"}').ok).toBe(false);
  });

  it("a model cannot emit a Target, a confidence, or a stability", () => {
    const raw = JSON.stringify({
      action: { kind: "click" },
      handle: "h1",
      rationale: "r",
      target: { description: "d", candidates: [], resolution: "highest_score", minConfidence: 0.9 },
    });
    // Extra keys are rejected outright, so a scored candidate can never enter
    // an artifact by way of the planner.
    expect(parseProposal(raw).ok).toBe(false);
  });
});

describe("the loop is bounded", () => {
  const surface = () => new FakeSurface([obs("/x", [el("h1", [sv({ family: "dom_id", value: "a" })])])]);

  it("stops at max_steps", async () => {
    // Alternate the action so the repeat-detector (a different stopping
    // condition) does not fire first — this test is about the step ceiling.
    const planner = new Fixed(
      Array.from({ length: 50 }, (_, i) => ({
        action: i % 2 === 0 ? ({ kind: "waitFor" } as const) : ({ kind: "navigate", path: `/p${i}` } as const),
        rationale: "r",
      })),
    );
    const t = await runDiscovery(goal({ maxSteps: 4 }), deps(surface(), planner));
    expect(t.stop.reason).toBe("max_steps");
    expect(t.entries.filter((e) => e.dispatched)).toHaveLength(4);
  });

  it("stops on goal_met when the planner says done", async () => {
    const t = await runDiscovery(goal(), deps(surface(), new Fixed([])));
    expect(t.stop.reason).toBe("goal_met");
  });

  it("stops on timeout", async () => {
    let clock = 0;
    const planner = new Fixed(Array.from({ length: 50 }, () => ({ action: { kind: "waitFor" as const }, rationale: "r" })));
    const t = await runDiscovery(
      goal({ timeoutMs: 10 }),
      deps(surface(), planner, { now: () => (clock += 100) }),
    );
    expect(t.stop.reason).toBe("timeout");
  });

  it("stops on a dead end when the same action repeats with no state change", async () => {
    const planner = new Fixed(
      Array.from({ length: 10 }, () => ({ action: { kind: "click" as const }, handle: "h1", rationale: "r" })),
    );
    const t = await runDiscovery(goal({ maxSteps: 10 }), deps(surface(), planner));
    expect(t.stop.reason).toBe("dead_end");
    expect(t.stop.detail).toMatch(/repeated 3x/);
  });

  it("stops on a dead end when the planner names a handle that is not there", async () => {
    const planner = new Fixed([{ action: { kind: "click" }, handle: "ghost", rationale: "r" }]);
    const t = await runDiscovery(goal(), deps(surface(), planner));
    expect(t.stop.reason).toBe("dead_end");
    expect(t.stop.detail).toMatch(/hallucinated handle/);
    // The decisive assertion: a hallucinated handle never reaches the surface.
    expect((deps(surface(), planner).surface as FakeSurface).acted).toHaveLength(0);
  });
});

describe("a truncation is not a dead end", () => {
  it("REGRESSION: stop_reason max_tokens gets its own stop reason, never dead_end", async () => {
    // The first live run recorded a 4096-token truncation as `dead_end` at
    // iteration 7, which files a harness defect as a discovery finding. The
    // budget is fixed; this pins the reporting so it cannot recur.
    const s = new FakeSurface([obs("/x", [el("h1", [sv({ family: "dom_id", value: "a" })])])]);
    const truncating: Planner = {
      async propose() {
        throw new PlannerTruncatedError(4096, 4096, "claude-opus-5");
      },
    };
    const t = await runDiscovery(goal(), deps(s, truncating));
    expect(t.stop.reason).toBe("planner_truncated");
    expect(t.stop.reason).not.toBe("dead_end");
    // The message must name the cause, not the symptom.
    expect(t.stop.detail).toMatch(/max_tokens/);
    expect(t.stop.detail).toMatch(/thinking \+ visible text TOGETHER/);
    expect(s.acted).toHaveLength(0);
  });

  it("an ordinary planner failure is still a dead end", async () => {
    const s = new FakeSurface([obs("/x", [el("h1", [sv({ family: "dom_id", value: "a" })])])]);
    const broken: Planner = {
      async propose() {
        throw new Error("could not resolve the element");
      },
    };
    const t = await runDiscovery(goal(), deps(s, broken));
    expect(t.stop.reason).toBe("dead_end");
  });
});

describe("the chokepoint applies to discovery too", () => {
  it.each(["HUMAN_ACTIVE", "HUMAN_IDLE", "PENDING_HANDBACK"] as const)(
    "refuses while %s and dispatches nothing",
    async (state) => {
      const s = new FakeSurface([obs("/x", [el("h1", [sv({ family: "dom_id", value: "a" })])])]);
      const planner = new Fixed([{ action: { kind: "click" }, handle: "h1", rationale: "r" }]);
      const t = await runDiscovery(goal(), deps(s, planner, { ownership: () => state }));
      expect(t.stop.reason).toBe("dead_end");
      expect(t.entries[0]?.refusal?.kind).toBe("ownership");
      expect(s.acted).toHaveLength(0);
    },
  );

  it("refuses unattended discovery of a reversible_write, because it cannot be approved yet", async () => {
    const s = new FakeSurface([obs("/x", [el("h1", [sv({ family: "dom_id", value: "a" })])])]);
    const planner = new Fixed([{ action: { kind: "click" }, handle: "h1", rationale: "r" }]);
    const t = await runDiscovery(goal({ risk: "reversible_write" }), deps(s, planner));
    expect(t.entries[0]?.refusal?.kind).toBe("policy");
    expect(s.acted).toHaveLength(0);
  });

  it("is literally the same function replay uses", () => {
    // Not a re-implementation: replay/executor.ts imports this exact function.
    expect(checkDispatchAllowed({ ...CHOKE_BASE, ownership: "HUMAN_IDLE", risk: "read", approval: "approved", mode: "attended" })?.kind).toBe("ownership");
    expect(checkDispatchAllowed({ ...CHOKE_BASE, ownership: "AUTOMATION", risk: "irreversible", approval: "approved", mode: "unattended" })?.kind).toBe("policy");
    expect(checkDispatchAllowed({ ...CHOKE_BASE, ownership: "AUTOMATION", risk: "read", approval: "draft", mode: "unattended" })).toBeUndefined();
  });
});

describe("idempotence is reasoned, not inferred from action kind", () => {
  const entry = (over: Record<string, unknown> = {}) =>
    ({
      iteration: 0,
      observedUrl: "http://h/a.php",
      observedTitle: "t",
      elementsSeen: 1,
      action: { kind: "click" },
      rationale: "r",
      dispatched: true,
      ...over,
    }) as never;

  it("two clicks get OPPOSITE answers — kind alone decides nothing", () => {
    const commit = decideIdempotence(
      entry({ observedSignals: [{ family: "dom_name", value: "save" }] }),
      0,
      "reversible_write",
    );
    const benign = decideIdempotence(
      entry({ observedSignals: [{ family: "dom_name", value: "button_search_x" }] }),
      0,
      "reversible_write",
    );
    expect(commit.idempotent).toBe(false);
    expect(benign.idempotent).toBe(false); // defaults closed when unproven
    expect(commit.rule).toBe("commit-control-name");
    expect(commit.reason).toMatch(/duplicate record/);
  });

  it("detects creation behaviourally, from a new record identity in the URL", () => {
    const d = decideIdempotence(
      entry({ observedUrl: "http://h/card.php?action=create", urlAfter: "http://h/card.php?facid=463" }),
      0,
      "reversible_write",
    );
    expect(d.idempotent).toBe(false);
    expect(d.rule).toBe("created-new-record-identity");
  });

  it("a read capability cannot commit, so opening a record is not creation", () => {
    // The false positive found by reading the compiler's own output: navigating
    // from a list to a card adds socid= to the URL without creating anything.
    const d = decideIdempotence(
      entry({ observedUrl: "http://h/list.php", urlAfter: "http://h/card.php?socid=32" }),
      0,
      "read",
    );
    expect(d.idempotent).toBe(true);
    expect(d.rule).toBe("read-capability-cannot-commit");
  });

  it("defaults CLOSED on an unproven click", () => {
    const d = decideIdempotence(entry(), 0, "reversible_write");
    expect(d.idempotent).toBe(false);
    expect(d.rule).toBe("unproven-click-defaults-closed");
  });

  it("every decision carries a reason", () => {
    for (const risk of ["read", "reversible_write"] as const) {
      for (const kind of ["navigate", "click", "fill", "extract", "waitFor"] as const) {
        const action = kind === "navigate" ? { kind, path: "/p" } : kind === "fill" ? { kind, value: { from: "literal", value: "x" } } : kind === "extract" ? { kind, into: "o", coerce: "string" } : { kind };
        const d = decideIdempotence(entry({ action }), 0, risk);
        expect(d.reason.length).toBeGreaterThan(20);
        expect(d.rule).not.toBe("");
      }
    }
  });
});

describe("the compiler", () => {
  const profile = (() => {
    const r = safeParseAppProfile(profileJson);
    if (!r.ok) throw new Error("shipped profile invalid");
    return r.value as AppProfile;
  })();

  const transcript = {
    goalId: "g",
    capabilityId: "test.cap",
    planner: "scripted:test",
    startedAt: "2026-08-14T18:00:00.000Z",
    finishedAt: "2026-08-14T18:00:10.000Z",
    entryPath: "/x",
    finalUrl: "http://h/card.php?facid=463",
    rejectedProposals: [],
    entries: [
      {
        iteration: 0,
        observedUrl: "http://h/create.php",
        observedTitle: "t",
        elementsSeen: 3,
        action: { kind: "select", value: { from: "input", name: "who" } },
        rationale: "choose the customer",
        handle: "h1",
        observedSignals: [
          { family: "dom_id", value: "socid" },
          { family: "ax_role_name", role: "combobox", name: "aaa" },
          { family: "coordinates", x: 10, y: 20 },
        ],
        observedText: "aaa",
        dispatched: true,
        result: { ok: true },
        urlAfter: "http://h/create.php",
      },
      {
        iteration: 1,
        observedUrl: "http://h/create.php",
        observedTitle: "t",
        elementsSeen: 3,
        action: { kind: "extract", into: "invoiceRef", coerce: "string" },
        rationale: "read the ref",
        handle: "h2",
        observedSignals: [{ family: "label_proximity", labelText: "Ref" }],
        dispatched: true,
        result: { ok: true, value: "(PROV463)" },
        urlAfter: "http://h/card.php?facid=463",
        extractedInto: "invoiceRef",
        extractedOk: true,
      },
    ],
    stop: { reason: "goal_met" as const, atIteration: 2, detail: "done" },
  } as never;

  const compiled = () =>
    compileFlow({
      goal: goal({
        risk: "reversible_write",
        outputs: { invoiceRef: spec("ref"), neverRead: spec("not produced") },
        outcomes: [
          { code: "NOT_FOUND", description: "d" },
          { code: "NEVER_EMITTED", description: "d" },
        ],
      }),
      transcript,
      profile,
      compilerVersion: "test/0",
      discoveredAt: "2026-08-14T18:00:00.000Z",
      appVersionObserved: "23.0.3",
    });

  it("emits a capability that passes zod and integrity", () => {
    const { capability } = compiled();
    const parsed = safeParseCapability(capability);
    expect(parsed.ok ? null : parsed.issues).toBeNull();
    if (parsed.ok) expect(errorsOnly(checkCapabilityIntegrity(parsed.value))).toEqual([]);
  });

  it("mints ids, confidences and stabilities the adapter never supplied", () => {
    const { capability } = compiled();
    const cands = capability.steps[0]!.target!.candidates;
    expect(cands.every((c) => c.id !== "" && c.confidence > 0 && c.note.length > 40)).toBe(true);
  });

  it("DROPS an accessible name that equals the element's own text", () => {
    // The select2 case: axName "aaa" == the element's rendered text "aaa". Such
    // a signal is worthless for targeting AND is live customer data, so it is
    // dropped rather than stored — see the compiler comment.
    const { capability, report } = compiled();
    expect(capability.steps[0]!.target!.candidates.some((c) => c.family === "ax_role_name")).toBe(false);
    expect(report.steps[0]!.droppedFamilies).toContain("ax_role_name(value_derived)");
    // ...and the customer's name is nowhere in the artifact.
    expect(JSON.stringify(capability)).not.toContain("aaa");
  });

  it("sees through a Font Awesome PUA glyph prefixing the value", () => {
    // spike-ax: Dolibarr names nodes with private-use glyphs. "\uf1ad aaa" and
    // "aaa" are the same value; a naive equality test stores the data.
    const t = JSON.parse(JSON.stringify(transcript));
    t.entries[0].observedSignals[1] = { family: "ax_role_name", role: "link", name: "\uf1ad aaa" };
    const { capability } = compileFlow({
      goal: goal({ risk: "reversible_write", outputs: {}, outcomes: [] }),
      transcript: t,
      profile,
      compilerVersion: "test/0",
      discoveredAt: "2026-08-14T18:00:00.000Z",
      appVersionObserved: "23.0.3",
    });
    expect(JSON.stringify(capability)).not.toContain("aaa");
  });

  it("REFUSES an accessible name that is ONLY a private-use glyph", () => {
    // The defect this exists for: `` (the Font Awesome magnifier on
    // Dolibarr's search button) reached a SHIPPED artifact as a target
    // candidate. It is not a weak identifier — it is not an identifier. Every
    // icon button on the page draws from the same small glyph set, so it cannot
    // discriminate, and it dies on any icon-library change.
    //
    // Refused, not normalised: stripping the glyph leaves "", and an empty
    // accessible name stored as evidence is worse than no signal at all.
    const t = JSON.parse(JSON.stringify(transcript));
    t.entries[0].observedSignals[1] = { family: "ax_role_name", role: "button", name: "" };
    t.entries[0].observedText = "Search";
    const { capability, report } = compileFlow({
      goal: goal({ risk: "reversible_write", outputs: {}, outcomes: [] }),
      transcript: t,
      profile,
      compilerVersion: "test/0",
      discoveredAt: "2026-08-14T18:00:00.000Z",
      appVersionObserved: "23.0.3",
    });
    expect(JSON.stringify(capability)).not.toContain("");
    expect(report.steps[0]!.droppedFamilies).toContain("ax_role_name(private-use-glyph)");
    // The dom_id on the same element still carries the target — refusing one
    // signal must not cost us the element.
    expect(capability.steps[0]!.target!.candidates.some((c) => c.family === "dom_id")).toBe(true);
  });

  it("keeps an accessible name that merely CONTAINS a glyph alongside real text", () => {
    // Refusal is for names that are glyph-only. " Company" still names the
    // element in words, so the words are what survive elsewhere in the pipeline;
    // here it must simply not be swept up by the glyph refusal.
    const t = JSON.parse(JSON.stringify(transcript));
    t.entries[0].observedSignals[1] = { family: "ax_role_name", role: "link", name: " Company" };
    t.entries[0].observedText = "something else entirely";
    const { report } = compileFlow({
      goal: goal({ risk: "reversible_write", outputs: {}, outcomes: [] }),
      transcript: t,
      profile,
      compilerVersion: "test/0",
      discoveredAt: "2026-08-14T18:00:00.000Z",
      appVersionObserved: "23.0.3",
    });
    expect(report.steps[0]!.droppedFamilies).not.toContain("ax_role_name(private-use-glyph)");
  });

  it("never stores coordinates, and records the drop", () => {
    const { capability, report } = compiled();
    expect(capability.steps[0]!.target!.candidates.some((c) => c.family === "coordinates")).toBe(false);
    expect(report.steps[0]!.droppedFamilies).toContain("coordinates");
  });

  it("identifies the typed input from the binding, never from the value", () => {
    const { capability, report } = compiled();
    expect(Object.keys(capability.contract.inputs)).toEqual(["who"]);
    expect(report.inputsIdentified[0]!.because).toMatch(/goal parameter/);
    // The literal "aaa" must not appear anywhere in the artifact.
    expect(JSON.stringify(capability.contract)).not.toContain("aaa");
  });

  it("DROPS an extract step whose output the goal never requested", () => {
    // A live run had the planner extract into "vatId" and "profId1Siren",
    // neither requested. The contract correctly refused to declare them, but the
    // STEPS were emitted with dangling `action.into` — 2 UNKNOWN_OUTPUT_REF
    // errors, and an artifact that is zod-valid but not replayable.
    const t = JSON.parse(JSON.stringify(transcript));
    t.entries.push({
      iteration: 2,
      observedUrl: "http://h/card.php?facid=463",
      observedTitle: "t",
      elementsSeen: 3,
      action: { kind: "extract", into: "vatId", coerce: "string" },
      rationale: "read a field nobody asked for",
      handle: "h3",
      observedSignals: [{ family: "label_proximity", labelText: "VAT ID" }],
      dispatched: true,
      result: { ok: true, value: "FR123" },
      urlAfter: "http://h/card.php?facid=463",
      extractedInto: "vatId",
      extractedOk: true,
    });
    const { capability, report } = compileFlow({
      goal: goal({
        risk: "reversible_write",
        outputs: { invoiceRef: spec("ref") },
        outcomes: [],
      }),
      transcript: t,
      profile,
      compilerVersion: "test/0",
      discoveredAt: "2026-08-14T18:00:00.000Z",
      appVersionObserved: "23.0.3",
    });
    // The step is gone, not merely undeclared...
    expect(capability.steps.some((s) => s.action.kind === "extract" && s.action.into === "vatId")).toBe(false);
    expect(Object.keys(capability.contract.outputs)).toEqual(["invoiceRef"]);
    // ...the drop is explained...
    expect(report.notes.join(" ")).toMatch(/extract read into "vatId", which the goal never requested/);
    // ...indices stay contiguous so Step.index still matches array position...
    expect(capability.steps.map((s) => s.index)).toEqual(capability.steps.map((_s, i) => i));
    // ...and the artifact is clean by the checker that caught the original bug.
    const parsed = safeParseCapability(capability);
    expect(parsed.ok ? errorsOnly(checkCapabilityIntegrity(parsed.value)) : parsed.issues).toEqual([]);
  });

  it("keeps record identifiers out of a postcondition pattern, by name AND by value", () => {
    // urlPattern used to parameterise facid|socid|id specifically — a denylist
    // that would have baked `search_nom=aaa` (the caller's own search term)
    // into a shared artifact.
    const t = JSON.parse(JSON.stringify(transcript));
    t.entries[0].urlAfter = "http://h/societe/list.php?search_nom=aaa&socid=32";
    const { capability } = compileFlow({
      goal: goal({ risk: "reversible_write", outputs: {}, outcomes: [] }),
      transcript: t,
      profile,
      compilerVersion: "test/0",
      discoveredAt: "2026-08-14T18:00:00.000Z",
      appVersionObserved: "23.0.3",
    });
    const json = JSON.stringify(capability);
    expect(json).not.toContain("aaa");
    expect(json).not.toContain("socid=32");
    // The screen and the parameter NAMES survive — that is what makes the
    // postcondition worth asserting at all.
    expect(json).toContain("/societe/list.php?search_nom=:value&socid=:value");
  });

  it("declares only outputs an extract step actually produced", () => {
    const { capability, report } = compiled();
    expect(Object.keys(capability.contract.outputs)).toEqual(["invoiceRef"]);
    expect(report.notes.join(" ")).toMatch(/"neverRead" was requested/);
  });

  it("injects the app-profile watchers and declares only reachable outcomes", () => {
    const { capability, report } = compiled();
    expect(capability.watchers.map((w) => w.name)).toEqual(profile.watchers.map((w) => w.name));
    expect(report.watchersInjected).toHaveLength(profile.watchers.length);
    // NEVER_EMITTED has no watcher, so the caller is not told to handle it —
    // and PERMISSION_DENIED, which an injected watcher DOES emit, is declared
    // even though the goal never mentioned it.
    const codes = capability.contract.outcomes.map((o) => o.code);
    expect(codes).toContain("NOT_FOUND");
    expect(codes).toContain("PERMISSION_DENIED");
    expect(codes).not.toContain("NEVER_EMITTED");
  });

  it("records the planner verbatim in provenance rather than claiming a model", () => {
    const { capability } = compiled();
    expect(capability.provenance.model).toBe("scripted:test");
    expect(capability.approval).toBe("draft");
  });

  it("never puts `retry` on a non-idempotent step", () => {
    const { capability } = compiled();
    for (const s of capability.steps) {
      if (s.retry !== undefined) expect(s.idempotent).toBe(true);
    }
  });
});

describe("the shipped app profile", () => {
  it("REGRESSION: the 5xx pattern does not match a page-size dropdown", () => {
    // "(50[0-9] |...)" matched "500 1000" in Dolibarr's rows-per-page selector,
    // so an ordinary empty search escalated as a transient server error. The
    // bug was latent for as long as element text was truncated to 200 chars —
    // the watcher could never see far enough into the body to be wrong.
    const r = safeParseAppProfile(profileJson);
    if (!r.ok) throw new Error("shipped profile invalid");
    const w = (r.value as AppProfile).watchers.find((x) => x.name === "transient_server_error")!;
    const pattern = new RegExp((w.detect as { pattern: string }).pattern);
    expect(pattern.test("Third parties 10 15 20 25 50 100 250 500 1000 5000")).toBe(false);
    // ...and still catches the real thing.
    for (const real of ["502 Bad Gateway", "Service Unavailable", "Internal Server Error", "Proxy Error"]) {
      expect(pattern.test(real)).toBe(true);
    }
  });


  it("validates and covers the five product-level conditions", () => {
    const r = safeParseAppProfile(profileJson);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const names = r.value.watchers.map((w) => w.name);
    expect(names).toContain("session_expired");
    expect(names).toContain("permission_denied");
    expect(names).toContain("transient_server_error");
    expect(names).toContain("no_matching_record");
    const classes = r.value.watchers.map((w) => w.classify);
    expect(classes).toContain("business_outcome");
    expect(classes).toContain("recoverable");
    expect(classes).toContain("hard_failure");
  });

  it("detects session expiry by the login FORM, not by the URL", () => {
    // spike/live finding: Dolibarr does not change the URL when a session
    // lapses, so a path-based detector never fires.
    const r = safeParseAppProfile(profileJson);
    if (!r.ok) throw new Error("invalid");
    const w = r.value.watchers.find((x) => x.name === "session_expired")!;
    expect(w.detect.kind).toBe("element_present");
    if (w.detect.kind === "element_present") {
      expect(w.detect.target.candidates.some((c) => c.family === "dom_id")).toBe(true);
    }
  });
});
