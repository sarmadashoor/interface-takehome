/**
 * PERCEPTION IS A SUMMARISATION PROBLEM, NOT A DUMP.
 *
 * The first live run failed because the adapter handed the planner elements in
 * DOM order and let a downstream cap take the first N. On Dolibarr the first 120
 * addressable elements are *exactly* the contents of `<header id="id-top">` — 120
 * on the third-party list and 120 on the invoice form, measured. The planner
 * never saw a form control on either page. It responded by discovering
 * `dol_hide_topmenu=1` and `optioncss=print` and driving the *application* into
 * rendering fewer menus, which is the clearest possible evidence that perception
 * was under-serving it: the model was solving our problem through the app.
 *
 * Two deterministic steps fix that, in order:
 *
 *   1. Structurally exclude chrome (see CHROME_REGIONS, applied page-side).
 *   2. Rank what remains by likely actionability — this file.
 *
 * No model is involved in either. The ordering is a total order over the facts
 * the adapter already collects, so the same page always produces the same list.
 *
 * This file is pure and DOM-free on purpose: the classification is the part
 * worth testing, and it cannot be tested inside a page.evaluate source string.
 */
import type { DomFacts } from "./perceive-script";

/**
 * Regions that are never the target of a business capability.
 *
 * THE PRINCIPLE IS GENERAL, NOT AN APP HACK. Every enterprise UI has furniture
 * that exists to move you between capabilities rather than to perform one: a
 * masthead, a nav rail, a footer, a toolbar. A capability's steps act on the
 * content region. The same split exists on a legacy frameset (the menu frame)
 * and on a desktop window (the menu bar and status bar), so an adapter for
 * either would draw the same line in its own vocabulary.
 *
 * Expressed in ARIA landmarks and HTML sectioning elements — the vocabulary the
 * platform already defines for exactly this question — rather than in class
 * names, so nothing here is specific to this product.
 *
 * Deliberately NOT in this list:
 *
 * - `[aria-hidden="true"]`. It reads like "inert, skip it", and on this
 *   application it is a trap: select2 sets `aria-hidden` on the native `<select>`
 *   it replaces, and the native `<select>` is precisely the control automation
 *   must drive (PlaywrightSurface#select uses `force: true` for this reason).
 *   Measured: adding this rule removed `#socid` — the customer selector, the one
 *   control the invoice goal cannot proceed without.
 * - `[role="search"]`. A search form is content, not furniture; on a list page it
 *   is usually the first thing a capability touches.
 */
export const CHROME_REGIONS =
  'header,nav,footer,aside,' +
  '[role="navigation"],[role="banner"],[role="contentinfo"],' +
  '[role="menubar"],[role="menu"],[role="toolbar"]';

/**
 * Actionability tiers, best first. Lower sorts earlier.
 *
 * The ordering answers "if the observation must be truncated, what would a human
 * automating this app want to still be looking at?" — form controls they must
 * fill, then the control that commits, then the links that open a record, then
 * the cells a value is read out of.
 */
export const TIER = {
  /** The page body. One element, kept first and cheaply: on a bare 5xx or
   *  gateway page it is the ONLY addressable element, and the app profile's
   *  `transient_server_error` watcher reads it. */
  DOCUMENT: 0,
  /** Fields a capability fills: select, textarea, and text-ish inputs. */
  INPUT_CONTROL: 1,
  /** Controls that commit: buttons and submit-ish inputs. */
  COMMIT_CONTROL: 2,
  /** Links inside a table row — on a list page this is how a record is opened. */
  ROW_LINK: 3,
  /** Checkboxes and radios. Real controls, but on a list page there is one per
   *  row, so they flood the budget while rarely being the discovery target. */
  SELECTION_CONTROL: 4,
  /** A data cell the label heuristic could name: `<td>Label</td><td>VALUE</td>`.
   *  These are where `extract` reads from, so they outrank anonymous cells. */
  LABELLED_CELL: 5,
  /** Anonymous rows and cells. */
  CELL: 6,
  /** Links outside a table: mostly cross-navigation that survived the chrome cut. */
  LINK: 7,
  /** Everything else, including hidden inputs — form state, not something to
   *  act on, and numerous. */
  OTHER: 8,
} as const;

const COMMIT_TYPES = new Set(["submit", "button", "image", "reset"]);
const SELECTION_TYPES = new Set(["checkbox", "radio"]);

export function tierOf(f: DomFacts): number {
  const tag = f.tag.toLowerCase();
  const type = (f.type ?? "").toLowerCase();

  if (tag === "body") return TIER.DOCUMENT;
  if (tag === "select" || tag === "textarea") return TIER.INPUT_CONTROL;
  if (tag === "input") {
    if (type === "hidden") return TIER.OTHER;
    if (COMMIT_TYPES.has(type)) return TIER.COMMIT_CONTROL;
    if (SELECTION_TYPES.has(type)) return TIER.SELECTION_CONTROL;
    return TIER.INPUT_CONTROL;
  }
  if (tag === "button" || f.role === "button") return TIER.COMMIT_CONTROL;
  if (tag === "a") return f.inRow ? TIER.ROW_LINK : TIER.LINK;
  if (tag === "td" || tag === "tr") {
    return f.labelText !== null && tag === "td" ? TIER.LABELLED_CELL : TIER.CELL;
  }
  return TIER.OTHER;
}

/**
 * Server-authored identity as a tie-break WITHIN a tier.
 *
 * spike-ax measured 0 of ~400 interactive elements carrying a generated or
 * positional identifier on this product, so an `id` or `name` present here was
 * hand-written by an application developer. That is a statement that the element
 * is meant to be addressed. It is the cheapest available proxy for "someone
 * expected this to be automated", so it breaks ties before DOM order does.
 */
function hasServerIdentity(f: DomFacts): 0 | 1 {
  return f.domId !== null || f.domName !== null ? 0 : 1;
}

/**
 * Total, stable ordering. Same page in, same order out — the sort key ends in
 * the element's DOM index, so there are no ties left for the sort to resolve
 * arbitrarily.
 *
 * NOTE: this does NOT truncate. The cap belongs to whichever consumer has a
 * context budget (today: AnthropicPlanner.maxElements). Perception's job is to
 * make the first N the right N, not to decide what N is.
 */
export function rankByActionability(facts: DomFacts[]): DomFacts[] {
  return facts
    .map((f, index) => ({ f, index }))
    .sort(
      (a, b) =>
        tierOf(a.f) - tierOf(b.f) ||
        hasServerIdentity(a.f) - hasServerIdentity(b.f) ||
        a.index - b.index,
    )
    .map((x) => x.f);
}

/** What perception did to the page, for the evidence record. */
export interface PerceptionReport {
  /** Elements matching the addressable selector, before any filtering. */
  addressable: number;
  /** Removed because they sit inside a chrome region. */
  excludedAsChrome: number;
  /** What the planner is offered, ranked. Still uncapped. */
  kept: number;
  /** Count per tier, keyed by tier name. */
  byTier: Record<string, number>;
}

const TIER_NAMES: Record<number, string> = Object.fromEntries(
  Object.entries(TIER).map(([k, v]) => [v, k.toLowerCase()]),
);

export function perceptionReport(addressable: number, kept: DomFacts[]): PerceptionReport {
  const byTier: Record<string, number> = {};
  for (const f of kept) {
    const name = TIER_NAMES[tierOf(f)] ?? "unknown";
    byTier[name] = (byTier[name] ?? 0) + 1;
  }
  return {
    addressable,
    excludedAsChrome: addressable - kept.length,
    kept: kept.length,
    byTier,
  };
}
