/**
 * Adapter-declared signal weighting for Playwright-on-Dolibarr.
 *
 * THIS IS THE HETEROGENEITY SEAM. The adapter declares what each signal family
 * is worth ON ITS SURFACE; the resolver applies the scoring policy and knows
 * nothing about the DOM, accessibility trees, or Playwright. A desktop-
 * automation adapter would invert most of these numbers and the resolver would
 * not change by a line.
 *
 * Every number below is justified by measurement, not taste. Source:
 * spikes/spike-1-accessibility-tree.md, Dolibarr 23.0.3, third-party list + new-invoice form.
 */
import type { FamilyWeights, SurfaceProfile } from "../../domain/ports";

export const DOLIBARR_FAMILY_WEIGHTS: FamilyWeights = {
  /**
   * 1.00 — the strongest signal on this surface, by a wide margin.
   * spike-ax §4.5: of ~400 interactive elements sampled across both pages,
   * ZERO had a generated, positional, or framework-minted id or name
   * (0/241 on the list, 0/154 on the form). Every identifier present is a
   * hand-written, server-rendered PHP string — `socid`, `cond_reglement_id`,
   * `note_private`, `search_nom`. They are stable across rows, sessions,
   * restarts, AND across value changes, which is what the accessible name is
   * not. 45-51% of interactive elements carry one.
   */
  dom_id: 1.0,

  /**
   * 0.95 — same provenance as dom_id and equally stable, marginally lower only
   * because coverage is thinner (24-27% of interactive elements) and `name` is
   * shared across radio groups by design, so it identifies a GROUP rather than
   * an element more often than `id` does.
   */
  dom_name: 0.95,

  /**
   * 0.60 — better than the accessibility tree on this app, which is the
   * counter-intuitive result spike-ax produced. Dolibarr's legacy layout is
   * `<tr><td>Label</td><td><input></td></tr>` with no `for` attribute, so the
   * label text is PRESENT and readable while the AX name is absent: 16 of 23
   * visible inputs on the new-invoice form have NO accessible name at all, yet
   * every one of them has a visible label in the adjacent cell. Capped at 0.60
   * because label text is not unique — "Name" appears in a column header and a
   * filter row on the same page.
   */
  label_proximity: 0.6,

  /**
   * 0.50 — real structure, but Dolibarr gives list rows no per-row identifier,
   * so a path is the only handle for "the third row" and any sort, filter, or
   * column reorder invalidates it. Usually carries `stability: "positional"`
   * as well, so it is downweighted twice; that is intended.
   */
  structural_path: 0.5,

  /**
   * 0.35 — LOW, and this is the headline finding of spike-ax.
   *   - Only 32.9% (list) / 31.2% (form) of real AX nodes carry a name
   *     containing so much as a letter or digit.
   *   - 194 nodes on the list and 109 on the form are named by Font Awesome
   *     PRIVATE-USE glyphs (U+F015 etc.) — semantically empty, and the AX name
   *     algorithm actively discards a usable `title="Home"` to produce them.
   *   - 90.2% of usefully-named nodes on the list page share their name with
   *     another node: "Open" x23, "C" x23, a 380-char tooltip x12.
   *   - Names are TRUNCATED with an ellipsis in list cells, so the name is not
   *     even the full underlying string.
   *   - Worst: select2 names comboboxes by their CURRENTLY SELECTED VALUE
   *     ("crabe", "Euros (€)"), so a name-keyed locator self-invalidates on the
   *     very fill it is used for. That case is additionally caught by
   *     `stability: "value_derived"`, which is orthogonal to this weight.
   * Kept non-zero because the parts of the page Dolibarr did NOT write — the
   * jQuery UI confirm dialog, CKEditor's 25 toolbar buttons — are correctly and
   * uniquely named, and there ax_role_name is the best signal available.
   */
  ax_role_name: 0.35,

  /**
   * 0.15 — last resort. Breaks on any layout, zoom, theme, or viewport change,
   * and spike-handoff caught this concretely: a click dispatched at a stored
   * y=1296 in a 1000px viewport landed on `<html>` rather than the intended
   * element, because raw coordinates do not scroll.
   */
  coordinates: 0.15,
};

export const DOLIBARR_PROFILE: SurfaceProfile = {
  adapter: "playwright/dolibarr",
  // Overridden per run by PlaywrightSurface from its configured baseUrl; this
  // is the default the profile ships with.
  origin: "http://localhost:8080",
  familyWeights: DOLIBARR_FAMILY_WEIGHTS,
  /**
   * Populated after the live run — see NOTES.md. Everything here is obtainable
   * in principle; families that proved unobtainable IN PRACTICE are listed by
   * the validation report rather than asserted up front.
   */
  unobtainable: [],
};
