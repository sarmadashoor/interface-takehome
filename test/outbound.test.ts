/**
 * The OUTBOUND path.
 *
 * These assert on the request body `AnthropicPlanner.buildRequest` hands to the
 * SDK — the actual object that would cross the boundary — not on a helper.
 * No API key, no network.
 */
import { describe, it, expect } from "vitest";
import { AnthropicPlanner } from "../src/adapters/anthropic/AnthropicPlanner";
import {
  REDACTED_RENDERED,
  outboundPolicyFor,
  redactObservationForPlanner,
} from "../src/domain/redaction";
import { priceUsage, replayCost, ZERO_USAGE, RATES } from "../src/domain/cost";
import { el, obs, sv } from "./fakes/FakeSurface";
import type { ParamSpec } from "../src/domain/schema";
import type { PlannerGoal } from "../src/domain/ports.discovery";

const spec = (sensitivity: ParamSpec["sensitivity"] = "internal"): ParamSpec => ({
  type: "string",
  required: true,
  description: "d",
  sensitivity,
});

const goal: PlannerGoal = { capabilityId: "c", description: "look up a customer", inputs: {} };

/** A page shaped like the real leaks: the caller's own customer, ANOTHER
 *  customer's row, a select2 combobox named by its value, and a record-ref
 *  page title. */
const page = () =>
  obs(
    // A URL CARRYING A RECORD ID. It used to be "/societe/list.php" — no query
    // at all — which is why every assertion in this file passed while the raw
    // `?socid=32` was going out in the payload.
    "http://localhost:8080/societe/card.php?socid=32&save_lastsearch_values=1",
    [
      // leak class 2: the "label" is the row's own name, not a field label
      el("row-ours", [sv({ family: "label_proximity", labelText: " aaa" }), sv({ family: "structural_path", path: "tr.oddeven:nth-of-type(3) > a" })], " aaa"),
      el("row-theirs", [sv({ family: "label_proximity", labelText: "Wayne Enterprises" }), sv({ family: "structural_path", path: "tr.oddeven:nth-of-type(4) > a" })], "Wayne Enterprises"),
      // leak class 1: accessible name IS the field's current value (select2)
      el("combo", [sv({ family: "dom_id", value: "socid" }), sv({ family: "ax_role_name", role: "combobox", name: "Wayne Enterprises" })], "Wayne Enterprises"),
      // a genuine field label — must survive, or the planner is blind
      el("code-cell", [sv({ family: "label_proximity", labelText: "Customer Code" })], "CU2212-00025"),
      // a control identified by server-authored name
      el("submit", [sv({ family: "dom_name", value: "button_search_x" })], "Search"),
    ],
    // leak class 3: page title carrying a record reference
    "(PROV466) - Card",
  );

const policy = outboundPolicyFor({ customerRef: { value: "aaa", spec: spec() } });

const payload = (over: Partial<Parameters<typeof AnthropicPlanner.prototype.buildRequest>> = []) => {
  void over;
  const planner = new AnthropicPlanner({ apiKey: "not-used-no-network", outbound: policy });
  return JSON.stringify(planner.buildRequest(goal, page(), []));
};

/* ================================================================== */

describe("outbound redaction catches all three leak classes", () => {
  it("1. an ax_role_name carrying a live value never leaves", () => {
    // The select2 case. Role survives (schema); the name does not.
    expect(payload()).not.toContain("Wayne Enterprises");
    expect(payload()).toContain("combobox");
  });

  it("2. a 'label' that is a data cell on a list row never leaves", () => {
    const safe = redactObservationForPlanner(page(), policy);
    const theirs = safe.elements.find((e) => e.handle === "row-theirs")!;
    const label = theirs.signals.find((s) => s.family === "label_proximity")!;
    expect(label).toMatchObject({ labelText: REDACTED_RENDERED });
    expect(theirs.text).toBe(REDACTED_RENDERED);
  });

  it("3. a page title carrying a record ref never leaves", () => {
    expect(payload()).not.toContain("PROV466");
    expect(payload()).toContain(REDACTED_RENDERED);
  });

  it("all three at once, on the real request body", () => {
    const body = payload();
    for (const leak of ["Wayne Enterprises", "PROV466", "CU2212-00025"]) {
      expect(body).not.toContain(leak);
    }
  });
});

describe("a restricted value cannot reach an outbound payload", () => {
  const restrictedPolicy = outboundPolicyFor({
    ssn: { value: "078-05-1120", spec: spec("restricted") },
  });

  it("is not echoed even though it is a caller-supplied input", () => {
    const page2 = obs(
      "/x",
      [el("f", [sv({ family: "label_proximity", labelText: "078-05-1120" })], "078-05-1120")],
      "078-05-1120",
    );
    const planner = new AnthropicPlanner({ apiKey: "not-used", outbound: restrictedPolicy });
    const body = JSON.stringify(planner.buildRequest(goal, page2, []));
    expect(body).not.toContain("078-05-1120");
  });

  it("restricted beats echoable when a value is in both lists", () => {
    const both = outboundPolicyFor({
      a: { value: "SECRET", spec: spec("restricted") },
      b: { value: "SECRET", spec: spec("internal") },
    });
    const page2 = obs("/x", [el("f", [sv({ family: "dom_id", value: "f" })], "SECRET")], "t");
    const safe = redactObservationForPlanner(page2, both);
    expect(safe.elements[0]!.text).toBe(REDACTED_RENDERED);
  });
});

describe("what the planner CAN still see", () => {
  it("keeps server-authored identifiers, which are schema not content", () => {
    // ASSERTED ON THE SIGNAL, NOT ON THE WHOLE BODY. `toContain("socid")`
    // against the serialised payload was the assertion that let the URL leak
    // through: the string "socid" appears in a redacted URL's parameter NAME
    // just as happily as in the dom_id it was meant to be checking, so the test
    // passed either way. A substring assertion over the whole payload cannot
    // tell you WHERE the substring came from.
    const safe = redactObservationForPlanner(page(), policy);
    const combo = safe.elements.find((e) => e.handle === "combo")!;
    expect(combo.signals).toContainEqual({ family: "dom_id", value: "socid" });
    const submit = safe.elements.find((e) => e.handle === "submit")!;
    expect(submit.signals).toContainEqual({ family: "dom_name", value: "button_search_x" });
    const body = payload();
    expect(body).toContain("button_search_x");
    expect(body).toContain("tr.oddeven");
  });

  it("keeps a genuine field label, or discovery would be blind", () => {
    // "Customer Code" differs from the element's own text, so it is a label.
    expect(payload()).toContain("Customer Code");
  });

  it("echoes back the caller's OWN value, which is not a disclosure", () => {
    // The caller asked about "aaa"; showing it back lets the planner pick the
    // right row. Another customer's name in the same list is still redacted.
    const safe = redactObservationForPlanner(page(), policy);
    expect(safe.elements.find((e) => e.handle === "row-ours")!.text).toBe("aaa");
    expect(safe.elements.find((e) => e.handle === "row-theirs")!.text).toBe(REDACTED_RENDERED);
  });

  it("sees through a Font Awesome PUA glyph prefixing the caller's value", () => {
    const p2 = obs("/x", [el("r", [sv({ family: "dom_id", value: "r" })], " aaa")], "t");
    const safe = redactObservationForPlanner(p2, policy);
    expect(safe.elements[0]!.text).toBe("aaa");
  });
});

describe("cost accounting", () => {
  it("prices claude-opus-5 at the documented rates", () => {
    expect(RATES["claude-opus-5"]).toEqual({ inputPerMTok: 5, outputPerMTok: 25 });
    const c = priceUsage("claude-opus-5", {
      requests: 1,
      inputTokens: 1_000_000,
      outputTokens: 1_000_000,
      cacheReadInputTokens: 0,
      cacheCreationInputTokens: 0,
    });
    expect(c.usd.input).toBe(5);
    expect(c.usd.output).toBe(25);
    expect(c.usd.total).toBe(30);
  });

  it("applies the cache multipliers", () => {
    const c = priceUsage("claude-opus-5", {
      requests: 1,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadInputTokens: 1_000_000,
      cacheCreationInputTokens: 1_000_000,
    });
    expect(c.usd.cacheRead).toBeCloseTo(0.5, 6); // 0.1x
    expect(c.usd.cacheWrite).toBeCloseTo(6.25, 6); // 1.25x
  });

  it("reports an UNKNOWN model as null cost, never as free", () => {
    const c = priceUsage("some-future-model", { ...ZERO_USAGE, inputTokens: 1000 });
    expect(c.rateKnown).toBe(false);
    expect(c.usd.total).toBeNull();
  });

  it("replay costs exactly zero, in the same shape", () => {
    const r = replayCost();
    expect(r.usage).toEqual(ZERO_USAGE);
    expect(r.usd.total).toBe(0);
    expect(Object.keys(r.usd)).toEqual(Object.keys(priceUsage("claude-opus-5", ZERO_USAGE).usd));
  });

  it("marks the rate table as point-in-time", () => {
    expect(priceUsage("claude-opus-5", ZERO_USAGE).rateTableCapturedAt).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });
});

/* ================================================================== */

/**
 * THE LEAK THIS FILE MISSED.
 *
 * `redactUrl` was applied to every path that WRITES a URL to disk and to none
 * that SENDS one, so a record id was `[redacted-record-id]` in the local
 * evidence file and verbatim in the payload leaving for a third-party API. The
 * tests above all passed because the fixture page had no query string.
 */
describe("the URL is content too, and it leaves the building", () => {
  const recordUrl = "http://localhost:8080/societe/card.php?socid=32&save_lastsearch_values=1";

  it("redacts query VALUES in the current page URL, keeping path and parameter names", () => {
    const safe = redactObservationForPlanner(page(), policy);
    expect(safe.url).toBe(
      "http://localhost:8080/societe/card.php?socid=[redacted-record-id]&save_lastsearch_values=[redacted-record-id]",
    );
    // The reader still learns which screen and which shape of request it was.
    expect(safe.url).toContain("/societe/card.php");
    expect(safe.url).toContain("socid=");
  });

  it("redacts the HISTORY urls, which accumulate every id the run has touched", () => {
    const planner = new AnthropicPlanner({ apiKey: "not-used-no-network", outbound: policy });
    const req = planner.buildRequest(goal, page(), [
      { action: { kind: "navigate", path: "/societe/list.php" }, observedUrl: recordUrl, ok: true, rationale: "r" },
      { action: { kind: "click" }, handle: "row", observedUrl: "http://localhost:8080/compta/facture/card.php?facid=472", ok: true, rationale: "r" },
    ]);
    const body = JSON.stringify(req);
    expect(body).not.toContain("socid=32");
    expect(body).not.toContain("facid=472");
    expect(body).toContain("[redacted-record-id]");
  });

  /**
   * The backstop. Every assertion above names a field; this one names none, and
   * fails if a record id turns up ANYWHERE in the payload — a new prompt line,
   * a new field, a future addition that forgets the rule.
   */
  it("no raw record id appears anywhere in the built payload", () => {
    const planner = new AnthropicPlanner({ apiKey: "not-used-no-network", outbound: policy });
    const body = JSON.stringify(
      planner.buildRequest(goal, page(), [
        { action: { kind: "navigate", path: "/x" }, observedUrl: recordUrl, ok: true, rationale: "r" },
      ]),
    );
    // `<param>=<digits>` is the shape of every record identity this app emits.
    const rawIds = body.match(/(?:socid|facid|id|rowid)=\d+/g) ?? [];
    expect(rawIds).toEqual([]);
  });

  it("an unparseable URL is redacted conservatively rather than passed through", () => {
    const weird = obs("/societe/card.php?socid=32", [], "t");
    expect(redactObservationForPlanner(weird, policy).url).toBe(
      "/societe/card.php?socid=[redacted-record-id]",
    );
  });
});
