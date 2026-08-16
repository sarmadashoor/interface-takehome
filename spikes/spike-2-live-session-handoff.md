# SPIKE 2 — Live-session control transfer

**Question:** Can automation pause mid-run, let a human physically drive the SAME live browser
session, detect handback, resume on that same session with state intact, and produce a usable
record of what the human did?

**Verdict: YES — all five sub-goals worked, with two real caveats.** Details in §8.

Date: 2026-08-14 · Dolibarr 23.0.3 · Playwright 1.62.1 / Chromium 151 headed on host · macOS 15.5 arm64
Timebox: 2 hours. Throwaway spike; nothing committed.

---

## 0. Environment + how the "human" was simulated

colima and the Dolibarr stack from spike 1 were **still running, no restart needed**:
`spike-ax-dolibarr` (Up ~1h) + `spike-ax-mariadb` (healthy), `localhost:8080` → HTTP 200.
Playwright ran on the **host**, headed, outside colima, as specified.

**Fidelity boundary — read this before trusting the results.** I cannot physically move a mouse,
so the "human" is `human.js`: a **separate OS process** holding its **own independent CDP
connection** (`connectOverCDP('http://localhost:9222')`) to the **same live browser**, driving it
with real viewport coordinates (`page.mouse.move/down/up`) and real keystrokes
(`page.keyboard.type`). What this reproduces faithfully:

- the events are **`isTrusted: true`** — the page cannot tell them from physical input (confirmed in the capture log);
- they originate on a channel `main.js` does not own and is never told about;
- `main.js` learns what happened only through observation, exactly as with a real human.

What it does **not** reproduce: a real human's input enters through the browser's own UI layer
(and the omnibox for URL navigation), whereas CDP input enters at the renderer. For navigation I
used `page.goto` and `page.goBack` from the human process, the closest analogue to typing a URL and
hitting Back. I judge this immaterial for A–E; §5 flags the one place it leaked into the results.

Prerequisite verified first (`probe0.js`), because everything depends on it: launching headed with
`--remote-debugging-port=9222` **does** expose an HTTP CDP endpoint alongside Playwright's own pipe
connection, a second client **can** attach and see the same page, and that second client
disconnecting does **not** kill the browser or the first client's handles.

---

## 1. What was run

Two processes against one browser:

| | |
|---|---|
| `main.js` | Automation. Logs in → new-invoice form → fills 3 fields → snapshots → **cedes control** → polls for handback → probes ownership meanwhile → resumes → snapshots → diffs. |
| `human.js` | The human. Attaches over CDP, types/clicks with trusted input, performs **3 full page navigations**, goes idle, then signals handback. Records its own **ground truth** so capture fidelity can be measured. |

The run: automation filled `#note_private`, `#location_incoterms`, `#socid`; the human typed into
`#location_incoterms`, selected the *Down payment invoice* radio, submitted the form (creating
invoice **PROV460**), navigated to the third-party list, hit Back, clicked an action link, sat
idle 4s, then signalled. `raw/shot-2-after-handback.png` shows all three contributions persisted:
Type = *Down payment*, Incoterms = the human's typed text, Customer = *aaa*.

---

## 2. (A) Session continuity — **WORKS**

The riskiest item, and it passed cleanly.

| Check | Result |
|---|---|
| `page` handle usable after human interaction | ✅ yes |
| **Survives human-triggered full navigation** | ✅ **yes — 3 cross-document navigations** |
| Handle reports correct post-human URL | ✅ `card.php?facid=460` (created by the human, unknown to the script) |
| Handle reports correct post-human title | ✅ `(PROV460) - Card` |
| Cookies survive | ✅ same cookie set, `cookieNamesStable: true` |
| Still authenticated after resume | ✅ `GET /societe/list.php` → 200, title `Third parties` |

Nine top-level navigations were observed by CDP across the run; three were human-driven during the
handoff window:

```
 6932ms  /compta/facture/card.php?facid=460     <- human submitted the form
 9445ms  /societe/list.php                      <- human navigated away
11051ms  /compta/facture/card.php?facid=460     <- human pressed Back
```

**The Playwright `page` handle is bound to the browser tab (target), not to the document.** It does
not go stale across cross-document navigation, form submits, or history traversal. This is the
central positive finding of the spike: no reconnect, no re-login, no handle re-acquisition needed.

---

## 3. (B) Capturing what the human did — **WORKS, with a hard limit**

Four mechanisms tried. Results, most useful first:

| Mechanism | Survives navigation? | Fidelity |
|---|---|---|
| **`addInitScript` + `exposeBinding`** | ✅ **yes** | clicks, change, input-began, submit, unload, popstate — with full target descriptors |
| CDP `Page.*` events | ✅ yes | navigations only, but 100% reliable |
| `page.evaluate`-installed listener | ❌ **no — died exactly as predicted** | n/a |
| CDP `Input` domain | — | ❌ **cannot observe input at all** |

**Confirmed: the `page.evaluate` listener does NOT survive navigation.** I planted
`window.__evalOnlyMarker = 'installed-before-handoff'` before ceding control; after the human's
navigations it read back `null`, while `window.__handoffInstalled` (from `addInitScript`) read
`true`. `addInitScript` is the only viable in-page capture mechanism.

**CDP `Input` cannot record human actions — this is structural, not a config gap.** Enumerated
from the live protocol (`raw/cdp-protocol-domains.json`): the Input domain has **13 commands and
exactly one event, `dragIntercepted`**. There is no `Input.keyPressed` / `Input.mouseClicked`.
CDP Input is a *dispatch* API only. Anyone planning to "just listen on CDP Input" should stop here.

**The `DOM` domain is also silent for typing.** I enabled it and subscribed to
`DOM.attributeModified` / `characterDataModified`; across the whole run they fired **zero** times
despite the human typing 10 characters and toggling a radio — because typing mutates the `value`
*property*, not the *attribute*. CDP logged only `Page.frameNavigated` (9) and
`Page.loadEventFired` (8).

### Fidelity vs ground truth

Comparing `raw/human-ground-truth.json` (what the human process did) against
`raw/human-action-log.json` (what the automation observed): **8 of 8 human actions were observed;
7 of 8 carried a correct target descriptor.**

| # | Human did | Captured as | ✓ |
|---|---|---|---|
| 1 | click `#location_incoterms` | `click` · `input#location_incoterms [name=location_incoterms] label="Incoterms"` | ✅ |
| 2 | type 10 chars | `input-began` + `change` on same field, **no content** | ✅ by design |
| 3 | click `#radio_deposit` | `click` + `change` · `label="Down payment invoice"` | ✅ |
| 4 | click *Create draft* | `click` · `[name=save] text="Create draft"` + `submit` · `form#formtocreate` | ✅ |
| 5 | nav → `card.php?facid=460` | `unload` + `capture-installed` + CDP `frameNavigated` | ✅ |
| 6 | nav → `/societe/list.php` | same | ✅ |
| 7 | Back → `card.php?facid=460` | same | ✅ |
| 8 | click action link | `click` but target recorded as **`html`** | ⚠️ |

Row 8 is **my simulator's fault, not a capture failure**: the element's bounding box was at
y=1296 in a 1000px viewport, and raw `mouse.click(x,y)` does not auto-scroll the way
`locator.click()` does, so the click genuinely landed on `<html>`. The capture correctly recorded
what was actually hit. A real human clicking a visible element would not hit this.

The descriptors are genuinely usable — `label="Down payment invoice"` and
`label="Incoterms"` are resolved from Dolibarr's `<td>` sibling-cell layout, which (per spike 1)
is exactly where the AX tree finds nothing.

### What cannot be seen

- **Typed content** — deliberately not captured (I never listen to `keydown`; see §7).
- **Scrolling, hovering, focus-only, text selection, copy/paste** — not instrumented.
- **Reads.** If the human opens a record, looks, and leaves, only the navigation is recorded. There is no way to know what they *learned*.
- **In-flight intermediate states.** `change` fires on commit, so retyping/correcting collapses into one record.
- **Anything in a cross-origin frame.** (Same-origin frames are covered — `addInitScript` reached the CKEditor `about:blank` iframe, visible as extra `capture-installed` records.)

---

## 4. (C) Handback signalling — **WORKS**

**Mechanism chosen: a sentinel file** (`control/handback.signal`), polled at 250 ms.

**Why the crudest option is the right one here:** it needs no port, no server lifecycle, no
listener to leak, survives either process restarting, is trivially inspectable and fakeable by
hand during development, and — the deciding factor — it is **out-of-band**. A local HTTP endpoint
or stdin would be fine too, but a file cannot be disturbed by anything the human does in the
browser, and it leaves a timestamped artifact on disk for free.

**Measured latency: 182 ms** (signal written 1786736710458, detected 1786736710640) on a 250 ms
poll — i.e. bounded by the poll interval, as expected. Sub-second is comfortably good enough for a
human handoff; there is no reason to reach for a watcher or a socket.

**Can it distinguish "human done" from "human idle"? Not on its own — and this matters.** The
sentinel is strictly an explicit *done* signal. Idleness has to come from a second source: the
capture stream's last-activity timestamp. I tracked both, and the tail of the run shows idle time
climbing cleanly while the human sat still, right up to the explicit signal:

```
14329ms idle=1671   15082ms idle=2424   15836ms idle=3178   16590ms idle=3932   17092ms idle=4434
                                                                     -> 17344ms HANDBACK detected
```

So the two signals are complementary and both are needed: **the file says "I'm done", the activity
clock says "nothing is happening."** Neither implies the other — a human reading a long page is
idle but not done, and a human who closes the laptop is done but never signals. Any real
implementation needs an idle timeout as a backstop, and it must not be mistaken for consent to resume.

---

## 5. (D) Ownership enforcement — **NOTHING PREVENTS THE SCRIPT FROM ACTING. Confirmed.**

Three probes fired while `control/owner` read `human`:

| Probe | Owner at the time | Outcome |
|---|---|---|
| D1 — read `page.title()` | `human` | **SUCCEEDED** in 2 ms |
| D2 — `page.fill('#note_private', …)` while the human was working | `human` | **SUCCEEDED in 15 ms — the automation wrote into the form under the human's hands** |
| D3 — `page.click('#radio_creditnote')` during a human navigation | `human` | **THREW** — `page.click: Timeout 3000ms exceeded` after 3003 ms |

**There is no structural protection whatsoever.** Playwright does not queue, lock, or arbitrate;
the two CDP clients are peers on the same target. D2 is the damning one: the automation silently
overwrote a field mid-edit and Playwright reported success. D3's failure is **not** a guard — it
is a plain race. The human had navigated to `card.php?facid=460`, where `#radio_creditnote` does
not exist, so the click timed out on selector resolution. Had the element existed, it would have
gone through exactly like D2.

So the failure mode is: **succeed silently and corrupt state (D2), or fail slowly and confusingly
(D3).** Neither is safe. **Ownership must be enforced by us**, in our own code, before every action
— checking a flag at the call site. Nothing in the platform will do it.

**Corollary: `isTrusted` cannot be used to attribute actions.** I logged it hoping it would
separate human from automation. It does not. Playwright's `page.fill` and `page.click` produce
`isTrusted: true` events — identical to the human's. In the log, D2's automated write to
`#note_private` (`trusted=true`) is indistinguishable from the human's typing into
`#location_incoterms` (`trusted=true`). The *only* automated action that showed `trusted=false`
was `page.selectOption('#socid')`, because Playwright implements that one by dispatching a
synthetic JS event. **Attribution must come from our own ownership state, not from the event.**

---

## 6. (E) State delta after handback — **WORKS**

Before/after snapshots of visible form fields plus URL/title (`raw/state-delta.json`):

| | Before | After |
|---|---|---|
| URL | `card.php?action=create&…` | `card.php?facid=460` |
| Title | `New invoice` | `(PROV460) - Card` |
| Visible fields | 23 | 19 |

Delta: **21 fields removed, 17 added, 2 unchanged, 0 changed-in-place.** That is the correct and
useful answer — the human replaced the creation form with a saved invoice card, so almost the
entire field set turned over (`#socid`, `#radio_*`, `#note_private` gone; `#price_ht`, `#qty`,
`#tva_tx`, `#search_idprod` — the add-a-line controls — appeared).

The URL/title check is what actually carries the signal here; field-set diffing tells you *how much*
changed but not *what it means*. Combined with the action log from §3, the script can reconstruct a
usable narrative: *the human filled Incoterms, changed the invoice type, submitted the form, and
landed on invoice PROV460.* That is enough to resume against.

**How change was detected without recording values:** values were compared **in memory only** and
stripped by a `redact()` function before anything reached disk (`raw/snapshot-*.json` contain
`key/tag/type/name` and nothing else). I deliberately did **not** store hashes of values as a
change-detection trick — for low-entropy fields (a date, a currency code, a checkbox) a digest is
brute-forceable back to the value, so a stored hash is a stored value wearing a hat.

---

## 7. Redaction — held, with one genuine miss worth recording

Rule applied: never write input values, cookies, or auth headers. Design decisions:
never listen to `keydown`/`keypress` (keystrokes *are* the value); log `change` and a first-`input`
marker only; count input events as volume metadata; treat link/button text as a descriptor (not
user data) but element `value` for text inputs as forbidden.

**Automated audit across every artifact:**

| Probe string | Result |
|---|---|
| the human's typed text | **not found** |
| the automation's two fill strings | **not found** |
| the admin password | **not found** |
| a form value (`crabe`) | **not found** |
| `DOLSESSID_…` | ⚠️ **found in `events.json`, `result.json`** |

**The miss:** I logged cookie **names** only — never values, and the artifacts store bare strings,
not `{name, value}` objects. But **Dolibarr's session cookie is named
`DOLSESSID_<40-hex-char per-install hash>`**, so "names are safe" quietly leaked an
install-identifying fingerprint. Not an auth bypass — the session value never left memory — but a
real violation of the spirit of the rule. I redacted it in place to
`DOLSESSID_<redacted-per-install-hash>` and am reporting it rather than quietly fixing it, because
the general lesson is the point: **"names not values" is not a safe blanket rule; identifiers can
carry secrets.** Cookie names need the same allow-listing as everything else.

**Second, structural:** the screenshots are unredactable. `shot-2-after-handback.png` plainly shows
the human's typed text rendered in the Incoterms field. Any real implementation must treat
screenshots as tainted — gate them, or don't take them during human-controlled windows.

---

## 8. VERDICT

**Yes — live-session control transfer works, and headed Playwright on the host is sufficient for the
take-home.** All five sub-goals passed. The highest-risk item, session continuity (A), is a clean
pass: the Playwright `page` handle is bound to the browser *target*, not the document, so it
survived three human-driven cross-document navigations — a form submit, a URL navigation, and a
Back — and afterwards reported the correct URL (`card.php?facid=460`, an invoice the script never
knew was created), the correct title, a stable cookie set, and a still-authenticated session.
Capturing the human (B) works via `addInitScript` + `exposeBinding` and **only** that: the
`page.evaluate` listener died on navigation exactly as suspected, and CDP's `Input` domain is a
dispatch-only API with 13 commands and one unrelated event, so it cannot observe human input at
all — nor can the `DOM` domain, which stayed silent through all the typing because typing mutates
the value property rather than the attribute. Against ground truth the capture caught 8 of 8 human
actions with 7 of 8 correctly targeted (the miss was my simulator clicking off-viewport
coordinates, not a capture defect), and the descriptors it produces — `label="Down payment
invoice"` resolved from Dolibarr's sibling-`<td>` layout — are exactly the labels spike 1 showed
the accessibility tree cannot supply. A sentinel file (C) detected handback in **182 ms** on a
250 ms poll and is the right choice precisely because it is out-of-band and inspectable, though it
signals only "done" and must be paired with an activity clock to recognise "idle." **The one
unambiguous negative is (D): nothing prevents the script from acting while the human holds
control.** The automation wrote into a field mid-edit and Playwright reported success in 15 ms; the
one probe that failed did so from a navigation race, not a guard. `isTrusted` does not help either,
since `page.fill`/`page.click` produce trusted events indistinguishable from a human's. Ownership
is therefore ours to enforce in our own code, checked at every call site — treat that as a
requirement, not a nicety.

**On containerized-browser-behind-noVNC (judged, not built):** not required for the take-home, and
I would not spend the time. Everything the scenario needs — a genuinely shared live session, two
independent controllers, capture that survives navigation, sub-second handback — is already
demonstrated here with `--remote-debugging-port` and roughly 300 lines of throwaway script, and the
host-headed path costs one `chromium.launch({headless:false})`. noVNC buys three things that only
matter later: a *remote* human (the operator isn't at the machine running the automation), a
*recordable/streamable* session for audit, and isolation of the browser from the host. Its costs
are real and immediate — a container image with X/VNC/websockify, port and auth plumbing, input
latency and scaling artifacts that make coordinate-based interaction and screenshot diffing less
faithful, and a much slower edit-run loop for exactly the kind of spike work being done now. The
decision hinges on one question only: **does the human need to be somewhere other than the machine
running the browser?** If no, host-headed is strictly better. If that changes, the migration is
cheap and — importantly — orthogonal: nothing in A–E depends on where the browser runs, since it
is all CDP over a port. Build on host-headed; revisit only if remote operators or session recording
become requirements.

---

## 9. Artifacts

All in `~/spike-handoff/raw/`. Nothing committed; not a git repo.

```
human-action-log.json        44 records — what the automation OBSERVED the human do
human-ground-truth.json      what the human process ACTUALLY did (fidelity baseline)
cdp-log.json                 17 CDP events (9 frameNavigated, 8 loadEventFired)
cdp-protocol-domains.json    proof the Input domain has no observation events
result.json                  A/C/D/E results: resume, handback latency, probes, delta
state-delta.json             before/after field-set diff (E)
snapshot-before.json         field NAMES only, values stripped before write
snapshot-after.json          field NAMES only
events.json                  automation-side narrative timeline
shot-1-before-handoff.png    the new-invoice form as the script left it
shot-2-after-handback.png    PROV460 as the human left it  (contains values — see §7)
run-console.log              full interleaved run transcript
```

Scripts: `main.js` (automation), `human.js` (simulated human), `capture-payload.js` (injected
capture, carries the redaction rule), `probe0.js` (two-client CDP feasibility),
`probe-protocol.js` (CDP domain enumeration). Throwaway — no project structure, no abstractions,
no schema, no agent loop.

**Known bug in my own harness, fixed mid-spike:** the first run hung forever because `main.js`
attached its `human.on('exit')` listener *after* the child had already exited. The listener now
goes on at spawn time. Worth recording because it is the kind of race that will recur in any
real pause/resume orchestration.

**Teardown:** `docker compose -f ~/spike-ax/docker-compose.yml down -v` then `colima stop`.
Left running. Note the spike created a real draft invoice (**PROV460**) in the demo database.
