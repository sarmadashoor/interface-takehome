/**
 * Control transfer.
 *
 * The invariants here come straight out of spike-handoff's NEGATIVE results,
 * which are the ones worth pinning: nothing in the browser prevents automation
 * acting while a human holds the session, `isTrusted` cannot attribute an
 * action, and "idle" is not "done". Each of those means a rule that only exists
 * if our own code enforces it — so each gets a test.
 */
import { describe, it, expect } from "vitest";
import { executeReplay } from "../src/domain/replay/executor";
import { checkDispatchAllowed, type ActionAllowlist } from "../src/domain/chokepoint";
import {
  OwnershipMachine,
  canTransition,
  checkAutomationMayAct,
  nextState,
  IllegalOwnershipTransition,
  type OwnershipState,
} from "../src/domain/ownership";
import { safeParseCapability } from "../src/domain/schema.zod";
import { FakeEvidence, FakeOperator, FakeSurface, el, obs, sig, sv } from "./fakes/FakeSurface";
import type { Capability, Step, Target, Watcher } from "../src/domain/schema";
import type { HumanAction } from "../src/domain/ports";
import { FileOperator, readIntervention } from "../src/adapters/operator/FileOperator";
import { scrubSecrets } from "../src/adapters/playwright/PlaywrightEvidence";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const allowlist: ActionAllowlist = {
  hosts: ["fake.local"],
  routePrefixes: ["/"],
  actionKinds: ["navigate", "click", "fill", "select", "read", "waitFor"],
};

const stableTarget = (id: string): Target => ({
  description: `the ${id}`,
  candidates: [sig({ family: "dom_id", value: id, id: "s1", confidence: 0.95, stability: "stable" })],
  resolution: "highest_score",
  minConfidence: 0.3,
});

/** A watcher that fires on a login form — the session-expiry shape. */
const sessionExpired = (): Watcher => ({
  name: "session_expired",
  detect: { kind: "element_present", target: stableTarget("username") },
  classify: "hard_failure",
  escalate: true,
});

const capability = (over: Partial<Capability> = {}): Capability => {
  const base = {
    schema: "capability/v1",
    id: "test.cap",
    version: 1,
    title: "t",
    description: "look up a customer",
    app: { product: "dolibarr", versionObserved: "23.0.3", entryPath: "/entry" },
    contract: { inputs: {}, outputs: {}, outcomes: [], risk: "read" },
    steps: [
      {
        index: 0,
        intent: "read the code",
        action: { kind: "extract", into: "code", coerce: "string" },
        target: stableTarget("code"),
        postcondition: [],
        idempotent: true,
        onFail: "escalate",
      } as Step,
    ],
    checkpoint: [],
    watchers: [],
    provenance: {
      discoveredAt: "2026-08-15T10:00:00.000Z",
      runId: "r",
      model: "scripted:test",
      compilerVersion: "test/0",
      humanEdited: false,
    },
    approval: "draft",
    ...over,
  };
  const p = safeParseCapability(base);
  if (!p.ok) throw new Error(JSON.stringify(p.issues).slice(0, 400));
  return p.value;
};

const harness = (surface: FakeSurface, operator: FakeOperator) => {
  const evidence = new FakeEvidence();
  return {
    evidence,
    deps: {
      surface,
      evidence,
      operator,
      allowlist,
      ownership: (): OwnershipState => operator.ownership.state,
      now: () => "2026-08-15T10:00:00.000Z",
      newId: (p: string) => `${p}-1`,
    },
  };
};

/** A page showing the login form, i.e. the session has lapsed. */
const loginPage = () => obs("http://fake.local/entry", [el("login", [sv({ family: "dom_id", value: "username" })])]);
/** The page the step actually wants. */
const workingPage = () =>
  obs("http://fake.local/entry", [el("code", [sv({ family: "dom_id", value: "code" })], "CU-1")]);

/* ================================================================== */

describe("ownership is a code invariant, because nothing else provides one", () => {
  it("refuses automation while the human is ACTIVE", () => {
    const r = checkDispatchAllowed({
      ownership: "HUMAN_ACTIVE",
      risk: "read",
      approval: "approved",
      mode: "attended",
      allowlist,
      action: { kind: "click", handle: "h" },
      origin: "http://fake.local",
    });
    expect(r?.kind).toBe("ownership");
  });

  it("refuses automation while the human is IDLE — idle is not done", () => {
    // spike-handoff §4: a human reading a long page is idle and not finished.
    // Treating idleness as availability is how you overwrite someone's work.
    expect(checkAutomationMayAct("HUMAN_IDLE")).toBeDefined();
    expect(checkAutomationMayAct("PENDING_HANDBACK")).toBeDefined();
    expect(checkAutomationMayAct("AUTOMATION")).toBeUndefined();
  });

  it("has NO edge from HUMAN_IDLE back to AUTOMATION", () => {
    // The absence is the design. Resuming on idleness would invent consent.
    expect(canTransition("HUMAN_IDLE", "ACCEPT_HANDBACK")).toBe(false);
    expect(() => nextState("HUMAN_IDLE", { type: "ACCEPT_HANDBACK" })).toThrow(IllegalOwnershipTransition);
    // The only way out is an explicit done, via PENDING_HANDBACK.
    expect(nextState("HUMAN_IDLE", { type: "HUMAN_SIGNALLED_DONE" })).toBe("PENDING_HANDBACK");
    expect(nextState("PENDING_HANDBACK", { type: "ACCEPT_HANDBACK" })).toBe("AUTOMATION");
  });

  it("ownership outranks every other guard", () => {
    // If a human holds the session, WHY automation wanted to act is irrelevant.
    const r = checkDispatchAllowed({
      ownership: "HUMAN_ACTIVE",
      risk: "irreversible",
      approval: "draft",
      mode: "unattended",
      allowlist: { hosts: [], routePrefixes: [], actionKinds: [] },
      action: { kind: "navigate", path: "http://evil.test/x" },
      origin: "http://fake.local",
    });
    expect(r?.kind).toBe("ownership");
  });
});

describe("pause → cede → resume", () => {
  it("resumes and completes after a human hands back", async () => {
    // Login form first (session lapsed), then the working page once the human
    // has fixed it. The step is retried from the top.
    const surface = new FakeSurface([loginPage(), workingPage()], { code: "CU-1" });
    const human: HumanAction[] = [
      { at: "t", kind: "click", fieldName: "username", descriptor: "Login" },
      { at: "t", kind: "change", fieldName: "password", descriptor: "Password" },
      { at: "t", kind: "submit", descriptor: "form#login" },
    ];
    const operator = new FakeOperator("takes-over", { state: "AUTOMATION" }, human);
    const h = harness(surface, operator);
    const cap = capability({
      watchers: [sessionExpired()],
      contract: {
        inputs: {},
        outputs: { code: { type: "string", required: true, description: "d", sensitivity: "internal" } },
        outcomes: [],
        risk: "read",
      },
    });

    const r = await executeReplay(cap, {}, h.deps, { runId: "run-handoff", mode: "attended" });

    expect(r.status).toBe("success");
    if (r.status === "success") expect(r.outputs["code"]).toBe("CU-1");
    expect(operator.interventions).toHaveLength(1);
    expect(operator.ownership.state).toBe("AUTOMATION");
  });

  it("the intervention carries capability, goal, step, state and why", async () => {
    const surface = new FakeSurface([loginPage(), workingPage()], { code: "CU-1" });
    const operator = new FakeOperator("takes-over", { state: "AUTOMATION" }, []);
    const h = harness(surface, operator);
    await executeReplay(capability({ watchers: [sessionExpired()] }), {}, h.deps, {
      runId: "r",
      mode: "attended",
    });

    const ctx = operator.interventions[0]!;
    expect(ctx.capabilityId).toBe("test.cap");
    expect(ctx.goal).toBe("look up a customer");
    expect(ctx.step).toBe(0);
    expect(ctx.reason).toMatch(/session_expired/);
    // Where to come back to. Without it the operator can fix the problem and
    // still strand the run on the wrong screen.
    expect(ctx.currentUrl).toContain("/entry");
  });

  it("captures the richer signal BEFORE ceding control, not after", async () => {
    // spike-handoff §7: a screenshot taken during a human-controlled window
    // contains whatever the human has typed. The only moment the pixels are
    // ours is while we still hold the session.
    const surface = new FakeSurface([loginPage(), workingPage()], { code: "CU-1" });
    const operator = new FakeOperator("takes-over", { state: "AUTOMATION" }, []);
    const h = harness(surface, operator);
    await executeReplay(capability({ watchers: [sessionExpired()] }), {}, h.deps, {
      runId: "r",
      mode: "attended",
    });

    expect(h.evidence.diagnostics.length).toBeGreaterThanOrEqual(1);
    expect(h.evidence.diagnostics[0]!.reason).toMatch(/intervention at step 0/);
    expect(operator.interventions[0]!.evidence.length).toBeGreaterThanOrEqual(1);
  });

  it("records what the human did — descriptors and field names, never values", async () => {
    const surface = new FakeSurface([loginPage(), workingPage()], { code: "CU-1" });
    const human: HumanAction[] = [
      { at: "t", kind: "click", fieldName: "username", descriptor: "Login" },
      { at: "t", kind: "change", fieldName: "password", descriptor: "Password" },
    ];
    const operator = new FakeOperator("takes-over", { state: "AUTOMATION" }, human);
    const h = harness(surface, operator);
    await executeReplay(capability({ watchers: [sessionExpired()] }), {}, h.deps, {
      runId: "r",
      mode: "attended",
    });

    expect(operator.humanActions[0]!.actions).toHaveLength(2);
    // The type has nowhere to put a value, by construction — keystrokes ARE
    // the value. This asserts the shape as shipped, so a future "just for
    // debugging" field is a test failure.
    const keys = new Set(operator.humanActions[0]!.actions.flatMap((a) => Object.keys(a)));
    expect([...keys].sort()).toEqual(["at", "descriptor", "fieldName", "kind"]);
    const recorded = h.evidence.events.find((e) => e.event.kind === "human_actions_recorded");
    expect(recorded?.event.fields["humanActionFields"]).toBe("username,password");
    // Descriptors are NOT logged: a descriptor falls back to the element's own
    // text, which on a list row is the record.
    expect(JSON.stringify(recorded?.event.fields)).not.toContain("Login");
  });

  it("emits the full control-transfer trail", async () => {
    const surface = new FakeSurface([loginPage(), workingPage()], { code: "CU-1" });
    const operator = new FakeOperator("takes-over", { state: "AUTOMATION" }, []);
    const h = harness(surface, operator);
    await executeReplay(capability({ watchers: [sessionExpired()] }), {}, h.deps, {
      runId: "r",
      mode: "attended",
    });

    const kinds = h.evidence.events.map((e) => e.event.kind);
    for (const expected of [
      "watcher_fired",
      "intervention_raised",
      "control_ceded",
      "human_actions_recorded",
      "control_resumed",
    ]) {
      expect(kinds).toContain(expected);
    }
    expect(kinds.indexOf("control_ceded")).toBeLessThan(kinds.indexOf("control_resumed"));
  });
});

describe("when nobody takes over", () => {
  it("stops as ESCALATED rather than pressing on alone", async () => {
    const surface = new FakeSurface([loginPage(), loginPage()], { code: "CU-1" });
    const operator = new FakeOperator("none");
    const h = harness(surface, operator);
    const r = await executeReplay(capability({ watchers: [sessionExpired()] }), {}, h.deps, {
      runId: "r",
      mode: "attended",
    });
    expect(r.status).toBe("escalated");
    if (r.status === "escalated") expect(r.reason).toMatch(/session_expired/);
  });

  it("does not resume when the operator claimed the intervention but never took the session", async () => {
    // Acting now would be acting into an unknown state: something raised an
    // intervention, so something believes a human is looking at this.
    const surface = new FakeSurface([loginPage(), workingPage()], { code: "CU-1" });
    // "takes-over" behaviour but ownership never leaves AUTOMATION.
    const operator = new FakeOperator("takes-over", { state: "AUTOMATION" }, []);
    Object.defineProperty(operator, "raiseIntervention", {
      value: async (ctx: unknown) => {
        (operator.interventions as unknown[]).push(ctx);
        return { interventionId: "int-1" };
      },
    });
    const h = harness(surface, operator);
    const r = await executeReplay(capability({ watchers: [sessionExpired()] }), {}, h.deps, {
      runId: "r",
      mode: "attended",
    });
    expect(r.status).toBe("escalated");
  });
});

describe("the ownership machine itself", () => {
  it("refuses an illegal transition rather than coercing a state", () => {
    const m = new OwnershipMachine();
    expect(m.state).toBe("AUTOMATION");
    expect(() => m.apply({ type: "ACCEPT_HANDBACK" })).toThrow(IllegalOwnershipTransition);
    m.apply({ type: "CEDE_TO_HUMAN", reason: "session expired" });
    expect(m.state).toBe("HUMAN_ACTIVE");
  });

  it("goes idle and back to active without ever passing through AUTOMATION", () => {
    const m = new OwnershipMachine();
    m.apply({ type: "CEDE_TO_HUMAN", reason: "r" });
    m.apply({ type: "HUMAN_WENT_IDLE" });
    expect(m.state).toBe("HUMAN_IDLE");
    m.apply({ type: "HUMAN_RESUMED_ACTIVITY" });
    expect(m.state).toBe("HUMAN_ACTIVE");
  });
});

describe("what a handoff writes down", () => {
  it("redacts record ids out of the URLs on human actions", () => {
    // A HumanAction carries the URL the human was on, and `?socid=32` is a
    // primary key. The rule already existed for transcripts; this path did not
    // exist when it was written.
    const dir = mkdtempSync(join(tmpdir(), "handoff-test-"));
    const op = new FileOperator({ dir, now: () => "2026-08-15T10:00:00.000Z" });
    op.observeHumanAction({
      at: "t",
      kind: "click",
      url: "http://h/societe/card.php?socid=32&save_lastsearch_values=1",
      fieldName: "x",
    });
    const written = readFileSync(`${dir}/human-actions.jsonl`, "utf8");
    expect(written).not.toContain("socid=32");
    expect(written).toContain("socid=");
    rmSync(dir, { recursive: true, force: true });
  });

  it("scrubs the session-cookie NAME out of a DOM snapshot", () => {
    // spike-handoff §7: Dolibarr names its session cookie
    // DOLSESSID_<40-hex per-install hash> and renders that name into the page,
    // so "names not values" leaks an install fingerprint. It leaked again into
    // a DOM snapshot two passes after the lesson was recorded.
    // Synthetic hash. The FIRST version of this test used the real one, copied
    // out of the spike capture while writing the very fix it tests — see
    // NOTES.md §19.
    const html = '<script>var c="DOLSESSID_0123456789abcdef0123456789abcdef01234567";</script>';
    const out = scrubSecrets(html);
    expect(out).not.toContain("0123456789abcdef");
    expect(out).toContain("DOLSESSID_[redacted-token]");
  });
});

describe("REGRESSION: a run does not inherit the previous run's control state", () => {
  const stale = (dir: string) => {
    writeFileSync(`${dir}/intervention.json`, JSON.stringify({ interventionId: "int-OLD", step: 99 }));
    writeFileSync(`${dir}/handback.signal`, "2020-01-01T00:00:00.000Z");
  };

  it("clears a leftover intervention.json, so human.ts cannot attach to a dead browser", () => {
    // The cold-container failure: the README's ESCALATED example leaves an
    // intervention on disk, the handoff example starts human.ts, which polls
    // that path every 250ms, reads the PREVIOUS run's file, and connects to a
    // browser that no longer exists -> ECONNREFUSED 127.0.0.1:9222.
    const dir = mkdtempSync(join(tmpdir(), "handoff-stale-"));
    stale(dir);
    expect(readIntervention(dir)?.interventionId).toBe("int-OLD");

    new FileOperator({ dir, now: () => "2026-08-16T00:00:00.000Z" });

    expect(readIntervention(dir)).toBeUndefined();
    rmSync(dir, { recursive: true, force: true });
  });

  it("clears a leftover handback.signal, which is worse than stale — it is consumed instantly", () => {
    // A left-behind signal makes the next run resume having observed ZERO human
    // actions while reporting a successful handback. Silent, and
    // indistinguishable from the real thing.
    const dir = mkdtempSync(join(tmpdir(), "handoff-stale-"));
    stale(dir);
    new FileOperator({ dir, now: () => "2026-08-16T00:00:00.000Z" });
    expect(existsSync(`${dir}/handback.signal`)).toBe(false);
    rmSync(dir, { recursive: true, force: true });
  });

  it("says so in the operator record rather than tidying up silently", () => {
    const dir = mkdtempSync(join(tmpdir(), "handoff-stale-"));
    stale(dir);
    new FileOperator({ dir, now: () => "2026-08-16T00:00:00.000Z" });
    const log = readFileSync(`${dir}/operator-timeline.txt`, "utf8");
    expect(log).toMatch(/cleared stale intervention\.json from a previous run/);
    expect(log).toMatch(/cleared stale handback\.signal from a previous run/);
    rmSync(dir, { recursive: true, force: true });
  });
});
