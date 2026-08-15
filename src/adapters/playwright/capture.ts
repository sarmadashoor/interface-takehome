/**
 * Human-action capture, injected into every document.
 *
 * LIFECYCLE CONSTRAINT, not an implementation detail: this MUST be installed via
 * addInitScript + exposeBinding at CONTEXT CREATION, before any page exists.
 * spike-handoff §3 proved empirically that a listener installed with
 * page.evaluate DIES on navigation — the marker planted before a handoff read
 * back `null` after the human submitted a form, while the addInitScript-planted
 * one survived all three navigations. So capture cannot be bolted on at the
 * moment escalation fires: by then the human may navigate, and everything they
 * do afterwards is invisible.
 *
 * REDACTION: this code never reads `.value`, and deliberately does NOT listen to
 * keydown/keypress, because keystrokes ARE the value. Field identifiers and
 * element descriptors only.
 */

/** Name of the binding the context exposes. Must match on both sides. */
export const CAPTURE_BINDING = "__handoffEmit";

export const CAPTURE_SCRIPT = `
(() => {
  if (window.__handoffInstalled) return;
  window.__handoffInstalled = true;
  window.__handoffLog = window.__handoffLog || [];

  const short = (s, n) => (s || '').replace(/\\s+/g, ' ').trim().slice(0, n);

  function cssPath(el) {
    const parts = [];
    let cur = el;
    while (cur && cur.nodeType === 1 && parts.length < 5) {
      let seg = cur.tagName.toLowerCase();
      if (cur.id) { seg += '#' + cur.id; parts.unshift(seg); break; }
      const par = cur.parentElement;
      if (par) {
        const sibs = [...par.children].filter(c => c.tagName === cur.tagName);
        if (sibs.length > 1) seg += ':nth-of-type(' + (sibs.indexOf(cur) + 1) + ')';
      }
      parts.unshift(seg);
      cur = cur.parentElement;
    }
    return parts.join(' > ');
  }

  function labelFor(el) {
    try {
      if (el.id) {
        const l = document.querySelector('label[for="' + CSS.escape(el.id) + '"]');
        if (l) return short(l.textContent, 60);
      }
      const w = el.closest && el.closest('label');
      if (w) return short(w.textContent, 60);
      const tr = el.closest && el.closest('tr');
      if (tr && tr.cells && tr.cells.length > 1) return short(tr.cells[0].textContent, 60);
    } catch (e) {}
    return '';
  }

  function describe(el) {
    if (!el || el.nodeType !== 1) return { tag: String(el && el.nodeName) };
    const tag = el.tagName.toLowerCase();
    const d = { tag, path: cssPath(el) };
    const t = el.getAttribute('type'); if (t) d.type = t;
    if (el.id) d.id = el.id;
    const n = el.getAttribute('name'); if (n) d.name = n;
    const lb = labelFor(el); if (lb) d.label = lb;
    if (tag === 'a' || tag === 'button' || (tag === 'input' && (t === 'submit' || t === 'button'))) {
      const txt = tag === 'input' ? el.getAttribute('value') : el.textContent;
      const s = short(txt, 40); if (s) d.text = s;
    }
    return d;
  }

  const emit = (rec) => {
    rec.at = new Date().toISOString();
    rec.url = location.href;
    window.__handoffLog.push(rec);
    try { if (window.${CAPTURE_BINDING}) window.${CAPTURE_BINDING}(JSON.stringify(rec)); } catch (e) {}
  };

  emit({ kind: 'navigate' });

  document.addEventListener('click', (e) => emit({ kind: 'click', target: describe(e.target) }), true);
  document.addEventListener('change', (e) => emit({ kind: 'change', target: describe(e.target) }), true);

  const begun = new Set();
  document.addEventListener('input', (e) => {
    const k = cssPath(e.target);
    if (begun.has(k)) return;
    begun.add(k);
    emit({ kind: 'input_began', target: describe(e.target) });
  }, true);

  document.addEventListener('submit', (e) => emit({ kind: 'submit', target: describe(e.target) }), true);
})();
`;
