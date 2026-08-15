/**
 * Perception as summarisation.
 *
 * These test the ORDERING, which is the part that decides what a capped
 * consumer actually sees. The chrome cut itself is a `closest()` call inside the
 * page and is exercised live by the discovery run; what could silently regress
 * here is the ranking, so that is what is pinned.
 */
import { describe, it, expect } from "vitest";
import {
  CHROME_REGIONS,
  TIER,
  perceptionReport,
  rankByActionability,
  tierOf,
} from "../src/adapters/playwright/rank";
import type { DomFacts } from "../src/adapters/playwright/perceive-script";

const f = (over: Partial<DomFacts>): DomFacts => ({
  handle: "h",
  tag: "div",
  type: null,
  role: null,
  domId: null,
  domName: null,
  path: "div",
  labelText: null,
  inRow: false,
  x: 0,
  y: 0,
  text: null,
  ...over,
});

describe("actionability tiers", () => {
  it("puts the controls a capability fills ahead of the cells it reads", () => {
    expect(tierOf(f({ tag: "select" }))).toBeLessThan(tierOf(f({ tag: "td", labelText: "Currency" })));
  });

  it("ranks a submit control below a text field but above a row link", () => {
    const submit = tierOf(f({ tag: "input", type: "submit" }));
    expect(tierOf(f({ tag: "input", type: "text" }))).toBeLessThan(submit);
    expect(submit).toBeLessThan(tierOf(f({ tag: "a", inRow: true })));
  });

  it("demotes per-row checkboxes below the row links they sit beside", () => {
    // The regression this exists for: on the third-party list every row carries
    // a mass-action checkbox, and treating those as first-class inputs floods
    // the budget with 57 controls nobody wants to press.
    expect(tierOf(f({ tag: "a", inRow: true }))).toBeLessThan(
      tierOf(f({ tag: "input", type: "checkbox" })),
    );
  });

  it("separates a result-row link from an ordinary link", () => {
    expect(tierOf(f({ tag: "a", inRow: true }))).toBeLessThan(tierOf(f({ tag: "a", inRow: false })));
  });

  it("ranks a LABELLED cell above an anonymous one — extract reads labelled cells", () => {
    expect(tierOf(f({ tag: "td", labelText: "Customer Code" }))).toBeLessThan(
      tierOf(f({ tag: "td", labelText: null })),
    );
  });

  it("sinks hidden inputs, which are form state and not something to act on", () => {
    expect(tierOf(f({ tag: "input", type: "hidden" }))).toBe(TIER.OTHER);
  });

  it("keeps body first: on a bare 5xx page it is the only element there is", () => {
    expect(tierOf(f({ tag: "body" }))).toBe(TIER.DOCUMENT);
  });

  it("honours an explicit role=button on a non-button tag", () => {
    expect(tierOf(f({ tag: "div", role: "button" }))).toBe(TIER.COMMIT_CONTROL);
  });
});

describe("the ordering is total and deterministic", () => {
  const page: DomFacts[] = [
    f({ handle: "cell", tag: "td", labelText: "Type" }),
    f({ handle: "navlink", tag: "a" }),
    f({ handle: "rowlink", tag: "a", inRow: true }),
    f({ handle: "anon-input", tag: "input", type: "text" }),
    f({ handle: "named-input", tag: "input", type: "text", domName: "search_nom" }),
    f({ handle: "body", tag: "body" }),
    f({ handle: "submit", tag: "input", type: "submit", domName: "button_search_x" }),
  ];

  it("orders body, fields, commit, row link, labelled cell, plain link", () => {
    expect(rankByActionability(page).map((e) => e.handle)).toEqual([
      "body",
      "named-input",
      "anon-input",
      "submit",
      "rowlink",
      "cell",
      "navlink",
    ]);
  });

  it("breaks ties by server-authored identity before DOM order", () => {
    // `named-input` appears AFTER `anon-input` in the DOM and still sorts first:
    // spike-ax found 0 of ~400 elements with a generated id, so an id or name
    // present was hand-written and means someone expected this to be addressed.
    const order = rankByActionability(page).map((e) => e.handle);
    expect(order.indexOf("named-input")).toBeLessThan(order.indexOf("anon-input"));
  });

  it("is stable — same input, same output, no model and no clock", () => {
    expect(rankByActionability(page)).toEqual(rankByActionability(page));
    expect(rankByActionability([...page].reverse()).map((e) => e.handle)[0]).toBe("body");
  });

  it("does NOT truncate; capping belongs to whoever has the context budget", () => {
    expect(rankByActionability(page)).toHaveLength(page.length);
  });
});

describe("the chrome region list", () => {
  it("is landmark-based, so it is not a Dolibarr hack", () => {
    for (const landmark of ["header", "nav", "footer", 'role="navigation"', 'role="banner"']) {
      expect(CHROME_REGIONS).toContain(landmark);
    }
  });

  it("does NOT exclude aria-hidden — select2 hides the native control that must be driven", () => {
    // Measured: adding [aria-hidden="true"] removed #socid, the customer
    // selector, which is the one control the invoice goal cannot proceed
    // without. aria-hidden means "not for assistive tech", not "not for
    // automation", and on this app those differ.
    expect(CHROME_REGIONS).not.toContain("aria-hidden");
  });

  it("does not treat a search region as furniture", () => {
    expect(CHROME_REGIONS).not.toContain('role="search"');
  });
});

describe("the perception report says what was thrown away", () => {
  it("reports before, after, and the difference as chrome", () => {
    const kept = [f({ tag: "body" }), f({ tag: "select" })];
    const r = perceptionReport(501, kept);
    expect(r).toMatchObject({ addressable: 501, kept: 2, excludedAsChrome: 499 });
    expect(r.byTier).toEqual({ document: 1, input_control: 1 });
  });
});
