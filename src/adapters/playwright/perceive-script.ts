/**
 * The DOM-side half of perceive(), as a source string.
 *
 * A STRING rather than a function passed to page.evaluate, for two reasons:
 *
 *  1. Correctness. Bundlers that set esbuild's `keepNames` (tsx does, by
 *     default) rewrite named inner functions to `__name(fn, "fn")`, and that
 *     helper does not exist in the page. Serialising a typed callback therefore
 *     throws `ReferenceError: __name is not defined` at runtime — which is
 *     exactly what happened on the first live run.
 *  2. Boundary hygiene. Nothing in this file needs DOM typings, so the adapter's
 *     TypeScript never gains `document`/`Element` in scope either.
 *
 * It returns one record per addressable element. It reads identifiers, layout
 * and label text — never a field's value.
 */

export interface DomFacts {
  handle: string;
  tag: string;
  type: string | null;
  /** Explicit ARIA role, if any. Ranking uses it to spot `[role="button"]`. */
  role: string | null;
  domId: string | null;
  domName: string | null;
  path: string;
  labelText: string | null;
  /** Inside a `<td>`/`<tr>`. Separates a result-row link from a nav link. */
  inRow: boolean;
  x: number | null;
  y: number | null;
  text: string | null;
}

/**
 * TEXT SERVES TWO DIFFERENT JOBS, and they want different budgets.
 *
 *  - Identifying an element: 200 characters is plenty, and keeping it short
 *    keeps the observation small.
 *  - SCANNING A REGION for a condition: a watcher's text_matches assertion runs
 *    against this string, and the page-level watchers in the app profile target
 *    the document body.
 *
 * At 200 characters for everything, a body-wide scan could only ever see the
 * first 200 characters of the page. Dolibarr renders "No record found" at
 * roughly offset 4200, behind the navigation text — so the NOT_FOUND watcher
 * could never fire, and an empty search result came back as a resolver failure
 * (drift, which fails) instead of the business outcome it actually is.
 */
const ELEMENT_TEXT_BUDGET = 200;
const BODY_TEXT_BUDGET = 20_000;

/** What the page-side pass returns: the surviving facts plus the count it
 *  started from, so the chrome cut can be reported rather than inferred. */
export interface PerceiveResult {
  addressable: number;
  facts: DomFacts[];
}

/**
 * @param selector      addressable elements
 * @param chromeRegions regions to exclude entirely — see rank.ts CHROME_REGIONS
 */
export function perceiveScript(
  selector: string,
  chromeRegions: string,
  handleAttr: string,
  generation: number,
): string {
  return `(() => {
  const SELECTOR = ${JSON.stringify(selector)};
  const CHROME = ${JSON.stringify(chromeRegions)};
  const HANDLE = ${JSON.stringify(handleAttr)};
  const GEN = ${JSON.stringify(generation)};
  const TEXT_BUDGET = ${JSON.stringify(ELEMENT_TEXT_BUDGET)};
  const BODY_TEXT_BUDGET = ${JSON.stringify(BODY_TEXT_BUDGET)};

  const short = (s, n) => (s == null ? "" : String(s)).replace(/\\s+/g, " ").trim().slice(0, n);

  const cssPath = (el) => {
    const parts = [];
    let cur = el;
    while (cur && cur.nodeType === 1 && parts.length < 4) {
      let seg = cur.tagName.toLowerCase();
      if (cur.id) { seg += "#" + cur.id; parts.unshift(seg); break; }
      const cls = cur.classList && cur.classList[0];
      if (cls) seg += "." + cls;
      const par = cur.parentElement;
      if (par) {
        const sibs = Array.prototype.filter.call(par.children, (c) => c.tagName === cur.tagName);
        if (sibs.length > 1) seg += ":nth-of-type(" + (sibs.indexOf(cur) + 1) + ")";
      }
      parts.unshift(seg);
      cur = cur.parentElement;
    }
    return parts.join(" > ");
  };

  const labelFor = (el) => {
    try {
      if (el.id) {
        const l = document.querySelector('label[for="' + CSS.escape(el.id) + '"]');
        if (l) return short(l.textContent, 60);
      }
      const w = el.closest && el.closest("label");
      if (w) return short(w.textContent, 60);
      // Dolibarr's legacy layout: <tr><td>Label</td><td><input></td></tr>.
      // spike-ax: this is where the label lives when the AX tree supplies none.
      const tr = el.closest && el.closest("tr");
      if (tr && tr.cells && tr.cells.length > 1 && !tr.cells[0].contains(el)) {
        const first = short(tr.cells[0].textContent, 60);
        if (first) return first;
      }
    } catch (e) {}
    return null;
  };

  const out = [];
  const seen = new Set();
  let i = 0;
  const all = document.querySelectorAll(SELECTOR);
  let addressable = 0;
  for (let k = 0; k < all.length; k++) {
    const el = all[k];
    if (seen.has(el)) continue;
    seen.add(el);
    addressable++;
    // CHROME EXCLUSION, before anything downstream can cap. Structural: an
    // element is chrome because of WHERE IT LIVES, so a whole nav subtree goes
    // at once and no element is judged on its own appearance.
    if (el.closest(CHROME) !== null) continue;
    const handle = "g" + GEN + "-" + (i++);
    el.setAttribute(HANDLE, handle);
    const r = el.getBoundingClientRect();
    const visible = r.width > 0 && r.height > 0;
    out.push({
      handle: handle,
      tag: el.tagName.toLowerCase(),
      type: el.getAttribute("type"),
      role: el.getAttribute("role"),
      domId: el.id || null,
      domName: el.getAttribute("name"),
      path: cssPath(el),
      labelText: labelFor(el),
      inRow: el.closest("td,tr") !== null,
      x: visible ? Math.round(r.x + r.width / 2) : null,
      y: visible ? Math.round(r.y + r.height / 2) : null,
      // Budget differs by role — see BODY_TEXT_BUDGET above.
      text: short(el.innerText != null ? el.innerText : el.textContent, el.tagName === "BODY" ? BODY_TEXT_BUDGET : TEXT_BUDGET) || null
    });
  }
  return { addressable: addressable, facts: out };
})()`;
}
