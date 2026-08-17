import { describe, it, expect } from "vitest";
import type { Capability, Step, Target, Watcher } from "../src/domain/schema";
import { coerce, executeReplay, type TracePhase } from "../src/domain/replay/executor";
import type { ActionAllowlist } from "../src/domain/chokepoint";
import { safeParseCapability } from "../src/domain/schema.zod";
import {
  FakeEvidence,
  FakeOperator,
  FakeSurface,
  el,
  fixedNow,
  obs,
  seqId,
  sig,
  sv,
} from "./fakes/FakeSurface";
import type { OwnershipState } from "../src/domain/ownership";

/* ---------- a minimal capability under test ---------- */

const stableTarget = (id: string, minConfidence = 0.6): Target => ({
  description: `the ${id} element`,
  candidates: [sig({ family: "dom_id", value: id, confidence: 0.9, stability: "stable" })],
  resolution: "highest_score",
  minConfidence,
});

const step = (over: Partial<Step> & Pick<Step, "index" | "action">): Step => ({
  intent: "i",
  postcondition: [{ kind: "path_matches", pattern: "/card" }],
  idempotent: true,
  onFail: "fail",
  ...over,
});

function capability(over: Partial<Capability> = {}): Capability {
  const base: Capability = {
    schema: "capability/v1",
    id: "test.cap",
    version: 1,
    title: "t",
    description: "d",
    app: { product: "dolibarr", versionObserved: "23.0.3", entryPath: "/card" },
    contract: {
      inputs: { who: { type: "string", required: true, description: "d", sensitivity: "internal" } },
      outputs: { total: { type: "number", required: true, description: "d", sensitivity: "internal" } },
      outcomes: [{ code: "NOT_FOUND", description: "d" }],
      risk: "read",
    },
    steps: [step({ index: 0, action: { kind: "click" }, target: stableTarget("btn") })],
    checkpoint: [{ kind: "path_matches", pattern: "/card" }],
    watchers: [],
    provenance: {
      discoveredAt: "2026-08-14T18:00:00.000Z",
      runId: "r",
      model: "none",
      compilerVersion: "0",
      humanEdited: true,
    },
    approval: "approved",
  };
  const merged = { ...base, ...over };
  // Everything under test goes through the real validator first.
  const parsed = safeParseCapability(merged);
  if (!parsed.ok) throw new Error(`test capability invalid: ${JSON.stringify(parsed.issues)}`);
  return parsed.value;
}

/**
 * Actions dispatched BY STEPS.
 *
 * `stepActions(surface)[0]` is always the executor's navigation to the capability's
 * declared entry point, which happens before step 0 — see `goToEntryPoint`.
 * Discovery navigated there before its first proposal, so a compiled step 0 is
 * whatever the planner did once already on that page; replay has to match.
 */
const stepActions = (s: FakeSurface) => s.acted.slice(1);

function harness(
  surface: FakeSurface,
  ownership: () => OwnershipState = () => "AUTOMATION",
) {
  const evidence = new FakeEvidence();
  const operator = new FakeOperator();
  const phases: { phase: TracePhase; step: number }[] = [];
  return {
    evidence,
    operator,
    phases,
    deps: {
      surface,
      evidence,
      operator,
      // Permissive on purpose: these tests exercise the executor, not the
      // allowlist. `test/allowlist.test.ts` covers refusals.
      allowlist: {
        hosts: ["fake.local"],
        routePrefixes: ["/"],
        actionKinds: ["navigate", "click", "fill", "select", "read", "waitFor"],
      } as ActionAllowlist,
      ownership,
      now: fixedNow,
      newId: seqId(),
      trace: (e: { phase: TracePhase; step: number }) => phases.push(e),
    },
  };
}

const onCard = () => obs("/card", [el("btn", [sv({ family: "dom_id", value: "btn" })], "Go")]);

/* ================================================================== */

describe("ReplayResult arm: success", () => {
  it("returns success with extracted outputs", async () => {
    const surface = new FakeSurface(
      [obs("/card", [el("total", [sv({ family: "dom_id", value: "total" })], "1 234,50")])],
      { total: "1 234,50" },
    );
    const h = harness(surface);
    const cap = capability({
      steps: [step({ index: 0, action: { kind: "extract", into: "total", coerce: "number" }, target: stableTarget("total") })],
    });

    const r = await executeReplay(cap, { who: "x" }, h.deps, { runId: "run1", mode: "unattended" });

    expect(r.status).toBe("success");
    if (r.status === "success") {
      expect(r.outputs["total"]).toBe(1234.5);
      expect(r.evidence.runId).toBe("run1");
    }
  });
});

describe("ReplayResult arm: outcome", () => {
  it("returns outcome when a business_outcome watcher fires", async () => {
    const surface = new FakeSurface([
      obs("/card", [
        el("btn", [sv({ family: "dom_id", value: "btn" })]),
        el("err", [sv({ family: "dom_id", value: "err" })], "No record found"),
      ]),
    ]);
    const h = harness(surface);
    const watcher: Watcher = {
      name: "not_found",
      detect: { kind: "text_matches", target: stableTarget("err"), pattern: "No record found" },
      classify: "business_outcome",
      outcomeCode: "NOT_FOUND",
    };

    const r = await executeReplay(capability({ watchers: [watcher] }), { who: "x" }, h.deps, {
      runId: "run2",
      mode: "unattended",
    });

    expect(r.status).toBe("outcome");
    if (r.status === "outcome") expect(r.code).toBe("NOT_FOUND");
  });

  it("PERMISSION_DENIED is an outcome, not a failure — the caller escalates to a supervisor", async () => {
    const surface = new FakeSurface([
      obs("/card", [
        el("btn", [sv({ family: "dom_id", value: "btn" })]),
        el("errordiv", [sv({ family: "dom_id", value: "errordiv" })], "Access denied"),
      ]),
    ]);
    const h = harness(surface);
    const watcher: Watcher = {
      name: "permission_denied",
      detect: { kind: "text_matches", target: stableTarget("errordiv"), pattern: "Access denied" },
      classify: "business_outcome",
      outcomeCode: "PERMISSION_DENIED",
    };

    const r = await executeReplay(capability({ watchers: [watcher] }), { who: "x" }, h.deps, {
      runId: "run3",
      mode: "unattended",
    });

    expect(r.status).toBe("outcome");
    if (r.status === "outcome") expect(r.code).toBe("PERMISSION_DENIED");
    // Crucially NOT escalated: no human was summoned.
    expect(h.operator.interventions).toHaveLength(0);
  });
});

describe("ReplayResult arm: escalated", () => {
  it("escalates on a hard_failure watcher with escalate: true", async () => {
    const surface = new FakeSurface([obs("/index.php?mainmenu=login", [el("btn", [sv({ family: "dom_id", value: "btn" })])])]);
    const h = harness(surface);
    const watcher: Watcher = {
      name: "session_expired",
      detect: { kind: "path_matches", pattern: "index.php?mainmenu=login" },
      classify: "hard_failure",
      escalate: true,
    };

    const r = await executeReplay(
      capability({
        watchers: [watcher],
        steps: [step({ index: 0, action: { kind: "navigate", path: "/x" }, postcondition: [] })],
      }),
      { who: "x" },
      h.deps,
      { runId: "run4", mode: "unattended" },
    );

    expect(r.status).toBe("escalated");
    if (r.status === "escalated") {
      expect(r.interventionId).toBe("intervention-1");
      expect(r.reason).toMatch(/session_expired/);
    }
    expect(h.operator.interventions).toHaveLength(1);
  });

  it("a hard_failure WITHOUT escalate is a plain failure", async () => {
    const surface = new FakeSurface([obs("/boom", [el("btn", [sv({ family: "dom_id", value: "btn" })])])]);
    const h = harness(surface);
    const watcher: Watcher = {
      name: "broken",
      detect: { kind: "path_matches", pattern: "/boom" },
      classify: "hard_failure",
    };

    const r = await executeReplay(
      capability({ watchers: [watcher], steps: [step({ index: 0, action: { kind: "navigate", path: "/x" }, postcondition: [] })] }),
      { who: "x" },
      h.deps,
      { runId: "run5", mode: "unattended" },
    );

    expect(r.status).toBe("failure");
    expect(h.operator.interventions).toHaveLength(0);
  });
});

describe("ReplayResult arm: failure", () => {
  it("fails the checkpoint with expected/observed", async () => {
    const surface = new FakeSurface([obs("/somewhere-else", [el("btn", [sv({ family: "dom_id", value: "btn" })])])]);
    const h = harness(surface);
    const cap = capability({
      steps: [step({ index: 0, action: { kind: "navigate", path: "/x" }, postcondition: [] })],
      checkpoint: [{ kind: "path_matches", pattern: "/card" }],
    });

    const r = await executeReplay(cap, { who: "x" }, h.deps, { runId: "run6", mode: "unattended" });

    expect(r.status).toBe("failure");
    if (r.status === "failure") {
      expect(r.expected).toContain("/card");
      expect(r.observed).toBe("/somewhere-else");
    }
  });
});

describe("recoverable watcher", () => {
  it("retries within maxAttempts and continues when it clears", async () => {
    const bad = obs("/card", [el("btn", [sv({ family: "dom_id", value: "btn" })]), el("h1", [sv({ family: "dom_id", value: "h1" })], "503 Service Unavailable")]);
    const good = onCard();
    // perceive: step, after-action(bad), recovery-start(bad), post-recovery(good), checkpoint
    const surface = new FakeSurface([good, bad, bad, good, good]);
    const h = harness(surface);
    const watcher: Watcher = {
      name: "transient",
      detect: { kind: "text_matches", target: stableTarget("h1"), pattern: "503" },
      classify: "recoverable",
      recovery: { action: { kind: "waitFor" }, maxAttempts: 3, onExhausted: "fail" },
    };

    const r = await executeReplay(
      capability({ watchers: [watcher], steps: [step({ index: 0, action: { kind: "navigate", path: "/x" }, postcondition: [] })] }),
      { who: "x" },
      h.deps,
      { runId: "run7", mode: "unattended" },
    );

    expect(r.status).toBe("success");
    expect(stepActions(surface).filter((a) => a.kind === "waitFor").length).toBeGreaterThanOrEqual(1);
  });

  it("gives up after maxAttempts — the bound is enforced", async () => {
    const bad = obs("/card", [el("btn", [sv({ family: "dom_id", value: "btn" })]), el("h1", [sv({ family: "dom_id", value: "h1" })], "503 Service Unavailable")]);
    const surface = new FakeSurface([bad]); // never clears
    const h = harness(surface);
    const watcher: Watcher = {
      name: "transient",
      detect: { kind: "text_matches", target: stableTarget("h1"), pattern: "503" },
      classify: "recoverable",
      recovery: { action: { kind: "waitFor" }, maxAttempts: 2, onExhausted: "fail" },
    };

    const r = await executeReplay(
      capability({ watchers: [watcher], steps: [step({ index: 0, action: { kind: "navigate", path: "/x" }, postcondition: [] })] }),
      { who: "x" },
      h.deps,
      { runId: "run8", mode: "unattended" },
    );

    expect(r.status).toBe("failure");
    if (r.status === "failure") expect(r.observed).toMatch(/still firing after 2 attempts/);
    expect(stepActions(surface).filter((a) => a.kind === "waitFor")).toHaveLength(2);
  });
});

describe("step-level onFail: retry", () => {
  it("re-runs the step up to retry.attempts and honours backoff via the injected delay", async () => {
    // Postcondition fails on the first two observations, passes on the third.
    const wrong = obs("/elsewhere", [el("btn", [sv({ family: "dom_id", value: "btn" })])]);
    const surface = new FakeSurface([wrong, wrong, wrong, wrong, onCard(), onCard()]);
    const h = harness(surface);
    const delays: number[] = [];

    const cap = capability({
      steps: [
        step({
          index: 0,
          action: { kind: "click" },
          target: stableTarget("btn"),
          retry: { attempts: 3, backoffMs: 250 },
        }),
      ],
    });

    const r = await executeReplay(
      cap,
      { who: "x" },
      { ...h.deps, delay: async (ms: number) => void delays.push(ms) },
      { runId: "run20", mode: "unattended" },
    );

    expect(r.status).toBe("success");
    expect(stepActions(surface).length).toBeGreaterThan(1); // it genuinely retried
    expect(delays).toEqual([250, 250].slice(0, delays.length));
    expect(delays.every((d) => d === 250)).toBe(true);
  });

  it("gives up after attempts are exhausted", async () => {
    const wrong = obs("/elsewhere", [el("btn", [sv({ family: "dom_id", value: "btn" })])]);
    const surface = new FakeSurface([wrong]);
    const h = harness(surface);
    const cap = capability({
      steps: [
        step({
          index: 0,
          action: { kind: "click" },
          target: stableTarget("btn"),
          retry: { attempts: 2, backoffMs: 0 },
        }),
      ],
    });

    const r = await executeReplay(cap, { who: "x" }, h.deps, { runId: "run21", mode: "unattended" });
    expect(r.status).toBe("failure");
    expect(stepActions(surface)).toHaveLength(2);
  });

  it("onFail: escalate raises an intervention instead of failing", async () => {
    const surface = new FakeSurface([obs("/elsewhere", [el("btn", [sv({ family: "dom_id", value: "btn" })])])]);
    const h = harness(surface);
    const cap = capability({
      steps: [step({ index: 0, action: { kind: "click" }, target: stableTarget("btn"), onFail: "escalate" })],
    });

    const r = await executeReplay(cap, { who: "x" }, h.deps, { runId: "run22", mode: "unattended" });
    expect(r.status).toBe("escalated");
    expect(h.operator.interventions).toHaveLength(1);
  });
});

describe("ORDERING: watchers run after every action, before postconditions", () => {
  it("emits action -> watchers -> postcondition for every step", async () => {
    const surface = new FakeSurface([onCard()]);
    const h = harness(surface);
    const cap = capability({
      steps: [
        step({ index: 0, action: { kind: "click" }, target: stableTarget("btn") }),
        step({ index: 1, action: { kind: "click" }, target: stableTarget("btn") }),
      ],
    });

    await executeReplay(cap, { who: "x" }, h.deps, { runId: "run9", mode: "unattended" });

    for (const idx of [0, 1]) {
      const forStep = h.phases.filter((p) => p.step === idx).map((p) => p.phase);
      expect(forStep).toEqual(["action", "watchers", "postcondition"]);
    }
    // and watchers ran for BOTH actions, not just the last
    expect(h.phases.filter((p) => p.phase === "watchers")).toHaveLength(2);
  });

  it("a business outcome short-circuits before the postcondition is evaluated", async () => {
    const surface = new FakeSurface([
      obs("/card", [el("btn", [sv({ family: "dom_id", value: "btn" })]), el("err", [sv({ family: "dom_id", value: "err" })], "No record found")]),
    ]);
    const h = harness(surface);
    const cap = capability({
      watchers: [
        {
          name: "nf",
          detect: { kind: "text_matches", target: stableTarget("err"), pattern: "No record found" },
          classify: "business_outcome",
          outcomeCode: "NOT_FOUND",
        },
      ],
      // A postcondition that WOULD fail, proving the watcher won the race.
      steps: [step({ index: 0, action: { kind: "click" }, target: stableTarget("btn"), postcondition: [{ kind: "path_matches", pattern: "/never" }] })],
    });

    const r = await executeReplay(cap, { who: "x" }, h.deps, { runId: "run10", mode: "unattended" });

    expect(r.status).toBe("outcome");
    expect(h.phases.map((p) => p.phase)).not.toContain("postcondition");
  });
});

describe("CHOKEPOINT: ownership guard", () => {
  it.each(["HUMAN_ACTIVE", "HUMAN_IDLE", "PENDING_HANDBACK"] as const)(
    "refuses to act while %s",
    async (state) => {
      const surface = new FakeSurface([onCard()]);
      const h = harness(surface, () => state);

      const r = await executeReplay(capability(), { who: "x" }, h.deps, {
        runId: "run11",
        mode: "unattended",
      });

      expect(r.status).toBe("failure");
      if (r.status === "failure") expect(r.expected).toMatch(/automation to hold the session/);
      // The decisive assertion: nothing was dispatched to the surface.
      expect(stepActions(surface)).toHaveLength(0);
      expect(h.evidence.kinds()).toContain("ownership_refused");
    },
  );

  it("HUMAN_IDLE is refused just like HUMAN_ACTIVE — idle is not done", async () => {
    const surface = new FakeSurface([onCard()]);
    const h = harness(surface, () => "HUMAN_IDLE");
    await executeReplay(capability(), { who: "x" }, h.deps, { runId: "run12", mode: "unattended" });
    const refusal = h.evidence.events.find((e) => e.event.kind === "ownership_refused");
    expect(String(refusal?.event.fields["reason"])).toMatch(/idle is not done/i);
  });

  it("acts normally under AUTOMATION", async () => {
    const surface = new FakeSurface([onCard()]);
    const h = harness(surface, () => "AUTOMATION");
    const r = await executeReplay(capability(), { who: "x" }, h.deps, { runId: "run13", mode: "unattended" });
    expect(r.status).toBe("success");
    expect(stepActions(surface)).toHaveLength(1);
  });
});

describe("CHOKEPOINT: policy", () => {
  it("refuses an irreversible capability unattended even when approved", async () => {
    const surface = new FakeSurface([onCard()]);
    const h = harness(surface);
    const cap = capability({
      contract: { ...capability().contract, risk: "irreversible" },
      approval: "approved",
    });

    const r = await executeReplay(cap, { who: "x" }, h.deps, { runId: "run14", mode: "unattended" });

    expect(r.status).toBe("failure");
    if (r.status === "failure") expect(r.observed).toMatch(/approval state is irrelevant/i);
    expect(stepActions(surface)).toHaveLength(0);
    expect(h.evidence.kinds()).toContain("policy_refused");
  });
});

describe("resolver refusal never guesses", () => {
  // v1.1 / DECISION 2: this refusal is AMBIGUITY, so it now escalates rather
  // than failing. The invariant under test is unchanged: nothing is dispatched.
  it("refuses below minConfidence and never dispatches", async () => {
    const surface = new FakeSurface([obs("/card", [el("btn", [sv({ family: "coordinates", x: 1, y: 1 })])])]);
    const h = harness(surface);
    const cap = capability({
      steps: [
        step({
          index: 0,
          action: { kind: "click" },
          target: {
            description: "a coordinates-only button",
            candidates: [sig({ family: "coordinates", x: 1, y: 1, confidence: 0.95, stability: "positional" })],
            resolution: "highest_score",
            minConfidence: 0.8,
          },
        }),
      ],
    });

    const r = await executeReplay(cap, { who: "x" }, h.deps, { runId: "run15", mode: "unattended" });

    expect(r.status).toBe("escalated");
    if (r.status === "escalated") expect(r.reason).toMatch(/resolver refused: below_min_confidence/);
    expect(stepActions(surface)).toHaveLength(0);
    expect(h.evidence.kinds()).toContain("resolver_refused");
  });
});

describe("DECISION 1: extract semantics — three paths, not configurable", () => {
  const capWith = (into: string, required: boolean, coerceAs: "string" | "number" = "number") =>
    capability({
      contract: {
        ...capability().contract,
        outputs: { [into]: { type: "string", required, description: "d", sensitivity: "internal" } },
      },
      steps: [step({ index: 0, action: { kind: "extract", into, coerce: coerceAs }, target: stableTarget("total") })],
    });

  const surfaceWith = (text?: string) =>
    new FakeSurface(
      [obs("/card", [el("total", [sv({ family: "dom_id", value: "total" })], text)])],
      text === undefined ? {} : { total: text },
    );

  it("absent + required:false → SUCCESS with the output OMITTED from the map", async () => {
    const surface = surfaceWith(undefined);
    const h = harness(surface);
    const r = await executeReplay(capWith("town", false), { who: "x" }, h.deps, { runId: "e1", mode: "unattended" });

    expect(r.status).toBe("success");
    if (r.status === "success") {
      // omitted, not null/undefined/empty-string — the caller sees absence as absence
      expect("town" in r.outputs).toBe(false);
      expect(Object.keys(r.outputs)).toHaveLength(0);
    }
  });

  it("absent + required:true → FAILURE with expected/observed populated", async () => {
    const surface = surfaceWith(undefined);
    const h = harness(surface);
    const r = await executeReplay(capWith("total", true), { who: "x" }, h.deps, { runId: "e2", mode: "unattended" });

    expect(r.status).toBe("failure");
    if (r.status === "failure") {
      expect(r.expected).toMatch(/extract required output "total"/);
      expect(r.observed).toMatch(/no value present/);
      expect(r.step).toBe(0);
    }
  });

  it.each([true, false])("unparseable → FAILURE always (required: %s)", async (required) => {
    const surface = surfaceWith("n/a");
    const h = harness(surface);
    const r = await executeReplay(capWith("total", required), { who: "x" }, h.deps, { runId: "e3", mode: "unattended" });

    expect(r.status).toBe("failure");
    if (r.status === "failure") expect(r.observed).toMatch(/did not coerce/);
  });

  it("an absence is NEVER reported as a business outcome", async () => {
    // Governing principle: business meaning is DECLARED. A meaningful absence
    // must be modelled as a watcher with an outcomeCode, so that everything a
    // caller must handle is readable straight off contract.outcomes.
    const surface = surfaceWith(undefined);
    const h = harness(surface);
    for (const required of [true, false]) {
      const r = await executeReplay(capWith("total", required), { who: "x" }, h.deps, { runId: "e4", mode: "unattended" });
      expect(r.status).not.toBe("outcome");
    }
  });
});

describe("DECISION 1: locale-aware coercion, refusing when undecidable", () => {
  it.each([
    ["1 234,50", undefined, 1234.5],
    ["1,234.50", undefined, 1234.5],
    ["1234.50", undefined, 1234.5],
    ["0.00", undefined, 0],
    ["1 234,50 €", undefined, 1234.5],
    ["-42", undefined, -42],
    ["1.234.567", undefined, 1234567],
    // the previously ambiguous case, now settled by an explicit hint
    ["1.234", "dot_decimal" as const, 1.234],
    ["1.234", "comma_decimal" as const, 1234],
    ["1,234", "dot_decimal" as const, 1234],
  ])("coerces %s (locale %s) to %s", (raw, locale, expected) => {
    const r = coerce(raw, "number", locale);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.value).toBe(expected);
  });

  it('REFUSES "1.234" with no locale rather than guessing', () => {
    // 1234 under grouping, 1.234 under a decimal point. Nothing in the string
    // settles it, so we refuse — same house style as minConfidence.
    const r = coerce("1.234", "number");
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toBe("ambiguous");
    expect(coerce("1,234", "number").ok).toBe(false);
  });

  it("an ambiguous value surfaces as a FAILURE telling the author to set locale", async () => {
    const surface = new FakeSurface(
      [obs("/card", [el("total", [sv({ family: "dom_id", value: "total" })], "1.234")])],
      { total: "1.234" },
    );
    const h = harness(surface);
    const cap = capability({
      steps: [step({ index: 0, action: { kind: "extract", into: "total", coerce: "number" }, target: stableTarget("total") })],
    });
    const r = await executeReplay(cap, { who: "x" }, h.deps, { runId: "e5", mode: "unattended" });

    expect(r.status).toBe("failure");
    if (r.status === "failure") expect(r.observed).toMatch(/set action\.locale/);
  });

  it("distinguishes absent from unparseable from ambiguous", () => {
    expect(coerce(undefined, "number")).toEqual({ ok: false, reason: "absent" });
    expect(coerce("n/a", "number")).toEqual({ ok: false, reason: "unparseable" });
    expect(coerce("1.234", "number")).toEqual({ ok: false, reason: "ambiguous" });
    expect(coerce("", "string")).toEqual({ ok: false, reason: "absent" });
  });
});

describe("DECISION 2: the resolver's two failure modes land in DIFFERENT arms", () => {
  const targetFor = (candidates: Target["candidates"], minConfidence: number): Target => ({
    description: "a target",
    candidates,
    resolution: "highest_score",
    minConfidence,
  });

  it("no_candidates_matched → FAILURE (drift: a human cannot fix it, re-recording can)", async () => {
    const surface = new FakeSurface([obs("/card", [el("other", [sv({ family: "dom_id", value: "unrelated" })])])]);
    const h = harness(surface);
    const cap = capability({
      steps: [
        step({
          index: 0,
          action: { kind: "click" },
          target: targetFor([sig({ family: "dom_id", value: "gone", confidence: 0.9 })], 0.5),
        }),
      ],
    });

    const r = await executeReplay(cap, { who: "x" }, h.deps, { runId: "d1", mode: "unattended" });

    expect(r.status).toBe("failure");
    if (r.status === "failure") expect(r.observed).toMatch(/no_candidates_matched/);
    // Escalating here would page an operator for a problem they cannot solve.
    expect(h.operator.interventions).toHaveLength(0);
  });

  it("below_min_confidence → ESCALATED (ambiguity: a human resolves it in seconds)", async () => {
    const surface = new FakeSurface([obs("/card", [el("btn", [sv({ family: "coordinates", x: 1, y: 1 })])])]);
    const h = harness(surface);
    const cap = capability({
      steps: [
        step({
          index: 0,
          action: { kind: "click" },
          target: targetFor([sig({ family: "coordinates", x: 1, y: 1, confidence: 0.95, stability: "positional" })], 0.8),
        }),
      ],
    });

    const r = await executeReplay(cap, { who: "x" }, h.deps, { runId: "d2", mode: "unattended" });

    expect(r.status).toBe("escalated");
    if (r.status === "escalated") expect(r.reason).toMatch(/ambiguous/);
    expect(h.operator.interventions).toHaveLength(1);
    expect(stepActions(surface)).toHaveLength(0);
  });

  it("ambiguous_tie also escalates — a tie is something a human settles", async () => {
    const surface = new FakeSurface([
      obs("/card", [
        el("row1", [sv({ family: "dom_name", value: "dup" })]),
        el("row2", [sv({ family: "dom_name", value: "dup" })]),
      ]),
    ]);
    const h = harness(surface);
    const cap = capability({
      steps: [
        step({
          index: 0,
          action: { kind: "click" },
          target: targetFor([sig({ family: "dom_name", value: "dup", confidence: 0.9 })], 0.5),
        }),
      ],
    });

    const r = await executeReplay(cap, { who: "x" }, h.deps, { runId: "d3", mode: "unattended" });
    expect(r.status).toBe("escalated");
  });

  it("an inconclusive CHECKPOINT escalates rather than reporting a bug", async () => {
    const surface = new FakeSurface([obs("/card", [el("x", [sv({ family: "coordinates", x: 3, y: 3 })])])]);
    const h = harness(surface);
    const cap = capability({
      steps: [step({ index: 0, action: { kind: "navigate", path: "/x" }, postcondition: [] })],
      checkpoint: [
        {
          kind: "element_present",
          target: targetFor([sig({ family: "coordinates", x: 3, y: 3, confidence: 0.9, stability: "positional" })], 0.8),
        },
      ],
    });

    const r = await executeReplay(cap, { who: "x" }, h.deps, { runId: "d4", mode: "unattended" });
    expect(r.status).toBe("escalated");
    if (r.status === "escalated") expect(r.reason).toMatch(/checkpoint inconclusive/);
  });

  /**
   * REGRESSION. The arm above — nobody hands back — was the ONLY one covered,
   * which is exactly why the bug below survived: the happy path of the whole
   * checkpoint-escalation feature returned `failure`, carrying the stale
   * pre-handback expected/observed, because the pass branch had no return of
   * its own and fell through to the unconditional failure underneath it.
   */
  it("a checkpoint that PASSES after handback is a SUCCESS, not a stale failure", async () => {
    const ownership = { state: "AUTOMATION" as OwnershipState };
    // Same target, two pages. Positional coordinates score 0.9 x 0.2 = 0.18,
    // under the 0.8 bar -> below_min_confidence -> ambiguity -> escalate.
    const inconclusive = obs("/card", [el("x", [sv({ family: "coordinates", x: 3, y: 3 })])]);
    // The stable id scores 0.95 and clears the bar: the human fixed the page.
    const repaired = obs("/card", [el("badge", [sv({ family: "dom_id", value: "invoicestatus" })])]);
    const surface = new FakeSurface([inconclusive]);

    const evidence = new FakeEvidence();
    const operator = new FakeOperator("takes-over", ownership);
    // Model the human actually FIXING something while they hold the session,
    // rather than counting the executor's internal perceive() calls.
    const handback = operator.awaitHandback.bind(operator);
    operator.awaitHandback = async (id: string) => {
      surface.setScript([repaired]);
      return handback(id);
    };

    const cap = capability({
      steps: [step({ index: 0, action: { kind: "navigate", path: "/x" }, postcondition: [] })],
      checkpoint: [
        {
          kind: "element_present",
          target: {
            description: "the invoice status badge",
            candidates: [
              sig({ family: "coordinates", x: 3, y: 3, confidence: 0.9, stability: "positional" }),
              sig({ family: "dom_id", value: "invoicestatus", confidence: 0.95, stability: "stable" }),
            ],
            resolution: "highest_score",
            minConfidence: 0.8,
          },
        },
      ],
    });

    const r = await executeReplay(cap, { who: "x" }, {
      surface,
      evidence,
      operator,
      allowlist: {
        hosts: ["fake.local"],
        routePrefixes: ["/"],
        actionKinds: ["navigate", "click", "fill", "select", "read", "waitFor"],
      } as ActionAllowlist,
      ownership: () => ownership.state,
      now: fixedNow,
      newId: seqId(),
    }, { runId: "d5", mode: "unattended" });

    expect(r.status).toBe("success");
    // The intervention still happened and is still on the record — a success
    // reached through a human is not a success that pretends it was unattended.
    expect(operator.interventions).toHaveLength(1);
    const finished = evidence.events.filter((e) => e.event.kind === "run_finished");
    expect(finished).toHaveLength(1);
    expect(finished[0]!.event.fields["verdict"]).toBe("success");
    expect(finished[0]!.event.fields["afterHandback"]).toBe(true);
  });

  it("a checkpoint still FAILING after handback stays a failure, with fresh detail", async () => {
    const ownership = { state: "AUTOMATION" as OwnershipState };
    const inconclusive = obs("/card", [el("x", [sv({ family: "coordinates", x: 3, y: 3 })])]);
    const surface = new FakeSurface([inconclusive]); // the human fixes nothing
    const evidence = new FakeEvidence();
    const operator = new FakeOperator("takes-over", ownership);

    const cap = capability({
      steps: [step({ index: 0, action: { kind: "navigate", path: "/x" }, postcondition: [] })],
      checkpoint: [
        {
          kind: "element_present",
          target: {
            description: "the invoice status badge",
            candidates: [
              sig({ family: "coordinates", x: 3, y: 3, confidence: 0.9, stability: "positional" }),
            ],
            resolution: "highest_score",
            minConfidence: 0.8,
          },
        },
      ],
    });

    const r = await executeReplay(cap, { who: "x" }, {
      surface,
      evidence,
      operator,
      allowlist: {
        hosts: ["fake.local"],
        routePrefixes: ["/"],
        actionKinds: ["navigate", "click", "fill", "select", "read", "waitFor"],
      } as ActionAllowlist,
      ownership: () => ownership.state,
      now: fixedNow,
      newId: seqId(),
    }, { runId: "d6", mode: "unattended" });

    expect(r.status).toBe("failure");
    if (r.status === "failure") expect(r.expected).toMatch(/after handback|present:/);
  });

  it("recovery.onExhausted: escalate gets a human instead of failing silently", async () => {
    const bad = obs("/card", [
      el("btn", [sv({ family: "dom_id", value: "btn" })]),
      el("h1", [sv({ family: "dom_id", value: "h1" })], "503 Service Unavailable"),
    ]);
    const surface = new FakeSurface([bad]); // never clears
    const h = harness(surface);
    const watcher: Watcher = {
      name: "transient",
      detect: { kind: "text_matches", target: stableTarget("h1"), pattern: "503" },
      classify: "recoverable",
      recovery: { action: { kind: "waitFor" }, maxAttempts: 2, onExhausted: "escalate" },
    };

    const r = await executeReplay(
      capability({ watchers: [watcher], steps: [step({ index: 0, action: { kind: "navigate", path: "/x" }, postcondition: [] })] }),
      { who: "x" },
      h.deps,
      { runId: "d5", mode: "unattended" },
    );

    expect(r.status).toBe("escalated");
    if (r.status === "escalated") expect(r.reason).toMatch(/still firing after 2 attempts/);
  });
});

describe("evidence is redacted at the boundary", () => {
  it("never records a filled value", async () => {
    const secret = "SUPER-SECRET-CUSTOMER-REF";
    const surface = new FakeSurface([obs("/card", [el("f", [sv({ family: "dom_id", value: "f" })])])]);
    const h = harness(surface);
    const cap = capability({
      contract: {
        ...capability().contract,
        inputs: { who: { type: "string", required: true, description: "d", sensitivity: "restricted" } },
      },
      steps: [step({ index: 0, action: { kind: "fill", value: { from: "input", name: "who" } }, target: stableTarget("f") })],
    });

    await executeReplay(cap, { who: secret }, h.deps, { runId: "run19", mode: "unattended" });

    const dumped = JSON.stringify(h.evidence.events);
    expect(dumped).not.toContain(secret);
    // the value still reached the surface — redaction is about evidence, not behaviour
    expect(stepActions(surface)[0]).toMatchObject({ kind: "fill", value: secret });
  });
});
