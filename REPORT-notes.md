# REPORT-notes

Running capture of design reasoning. **This is the source REPORT.md is assembled
from, not REPORT.md itself** — it is allowed to be long, repetitive, and to keep
arguments that may not survive the edit.

**Sections are keyed to the brief's seven required REPORT.md headings, in order.**
An argument appears under the heading it belongs to, not the heading it was first
written under; several are cited from more than one place, and where that happens
the cross-reference says which section owns it.

Where an argument is made in full in NOTES.md, this file carries the *compressed*
version plus a pointer, so assembling the report is an editing job rather than a
re-derivation.

Status key: **SOLID** = measured, evidenced, ready to write up. **PARTIAL** =
argument is sound but the evidence is thin or the work is unfinished. **OPEN** =
known gap; the report must state it as a gap.

Requirement coverage for each section is tracked in `REQUIREMENTS.md`; this file
does not restate status, it holds the reasoning.

---

## 1. Architecture

*Brief 3.1. The loop, the structural guarantees, and perception — perception sits here because it is the input side of the loop, not a schema concern.*

### 1.1 What was built, and what "done" means here

**Status: SOLID**

Two capabilities discovered against a live Dolibarr 23.0.3 by an LLM planner
driving a real browser, compiled into reviewable artifacts, both reaching
`goal_met`. Replay executes those artifacts with no model in the loop.

The claim worth leading with is not "it works" but **what is enforced rather than
promised**:

- `src/domain/**` cannot import a node builtin, an adapter, or any npm package
  except zod. `npm run lint` fails otherwise. The domain is I/O-free by build.
- `src/domain/replay/**` cannot import `ports.discovery.ts`. "No LLM in the
  replay decision loop" is a build failure, not a convention — which is also why
  replay's cost is *structurally* zero rather than observed to be zero.
- `schema.zod.ts` ends in mutual-assignability assertions checked by `tsc`.
  Types and runtime validators cannot drift.

Each of these was verified by deliberately breaking it and confirming exit
code 1. That verification is the evidence, not the rule's existence.

Evidence: `.dependency-cruiser.cjs`, `src/domain/schema.zod.ts` tail,
`npm run check` (257 tests, 0 violations, 48 modules).

---

### 1.2 The loop, and what bounds it

**Status: SOLID on the loop, PARTIAL on one bullet of the requirement.**

`perceive → propose → validate → policy/ownership check → act → observe`, driven
by `claude-opus-5` at `effort: medium`. Five stopping conditions, and the detail
worth reporting is that **all five have been observed live, not merely
implemented**: `goal_met`, `max_steps`, `timeout`, `dead_end`, and
`planner_truncated`.

Two seams in the loop are load-bearing:

- **The zod boundary.** Raw model output crosses `parseProposal` exactly once and
  becomes a typed `Action` or nothing. It is `.strict()`, which is load-bearing:
  zod's default STRIPS unknown keys, so a planner emitting a `target` or a
  `confidence` would look well-behaved while its extra output vanished silently.
  Rejecting instead makes a misbehaving planner a visible dead end. This is what
  makes *"a model cannot author a scored Target"* true rather than merely unlikely.
- **The single chokepoint.** `checkDispatchAllowed` is called by BOTH the replay
  executor and the discovery runner. Ownership and policy cannot be bypassed by
  adding a new caller, because there is one door.

**The requirement's first bullet is not met:** goals are hard-coded constants in
`tools/discover.ts`, not accepted as input. `GOALS=<id>` selects between two
compiled-in goals. Say so plainly rather than describing the goal *type* as if it
were an interface.

**Honest framing for "would still work without a clean DOM":** the design is
built for it — six scored families, an adapter that declares both its family
weights and the families it *cannot obtain*, AX names read from the real CDP tree
rather than approximated in JS, and `coordinates` retained as a last-resort
family. But every family actually carrying these two flows is DOM-derived. The
seam is real; the bias is argued, not demonstrated. Do not overclaim it.

---

### 1.3 Perception is a summarisation problem, not a dump

**Status: SOLID. Best narrative in the project — a measured cause, a
model-authored smoking gun, and a fix with before/after numbers.**

The adapter collected every addressable element in DOM order and let a
downstream consumer take the first 120. Nobody chose which 120; DOM order chose.

**The number that makes the argument:** `<header id="id-top">` contains
**exactly 120** addressable elements — on the third-party list *and* on the
invoice form. The planner's entire observation budget was the header. Not mostly.
Exactly. It never saw a form control on either page.

**The smoking gun is in the planner's own rationales**, unprompted:

> *"Hiding the top/left menus should remove the ~120 menu elements so the list
> page's name search field becomes visible in the observation."*

It discovered `dol_hide_topmenu=1&dol_hide_leftmenu=1`, and later
`optioncss=print`, real Dolibarr URL parameters it was never told about, and used
them to make the *application* render less so that *our* truncation would stop
cutting off the form. Then it lost, to a trap worth naming precisely: hiding the
menus is a GET navigation while the search filter is POST state, so every attempt
discarded the filter it had just set. Steps 5→11 of that run are the same trade
made three times.

**When a capable agent starts routing around your abstraction, the abstraction is
the bug.** Raising the cap would not have helped: 501 elements of navigation
chrome is not a better prompt than 120 elements of navigation chrome.

The fix is two deterministic steps, no model involved:

1. **Chrome exclusion**, structurally, before any cap applies — expressed in ARIA
   landmarks and HTML sectioning elements, the vocabulary the platform already
   defines for this question, rather than in class names. The principle is
   general: every enterprise UI has furniture that moves you *between*
   capabilities rather than performing one, and the same split exists on a legacy
   frameset (the menu frame) or a desktop window (the menu bar).
2. **Actionability ranking** of what remains: form controls, then commit
   controls, then result-row links, then labelled cells, and so on — tie-broken
   on server-authored identity (see §2.1 — spike-ax found 0 of ~400 generated ids) before DOM order.

**Two sub-arguments worth keeping in the report:**

- **`[aria-hidden="true"]` is deliberately NOT treated as chrome.** It reads like
  "inert, skip it". select2 sets it on the native `<select>` it replaces, and
  that native control is exactly what automation must drive. Measured: adding the
  rule removed `#socid`, the one control the invoice goal cannot proceed without.
  *`aria-hidden` means "not for assistive technology", not "not for automation",
  and on a widget-heavy ERP those differ.* A test pins the absence so nobody
  re-adds it as an obvious improvement.
- **Ranking does not truncate.** The cap belongs to whoever has the context
  budget. Perception's job is to make the first N the right N, not to decide N.

**Results:**

| | before | after |
|---|---|---|
| `get_customer_summary` | 12 steps, `timeout`, 0 extracts | **7 steps, `goal_met`, 3 extracts** |
| `create_draft_invoice` | 6 steps, `timeout`, 0 extracts | selects + creates the draft in **2 steps** |
| planner output tokens/request | 471 / 664 | **122 / 143** |

The token collapse is the part to explain rather than just show: the planner had
been spending its reasoning on *how to escape the observation window*. Given a
usable observation it stops thinking about the harness and starts thinking about
the application. Total run cost fell from $1.30 to $0.77 while both goals went
from thrashing to complete.

**And it is still not enough, which is reported rather than hidden.** Chrome
exclusion removes ~130 elements and gets no page under the cap:

| page | addressable | excluded as chrome | kept | over cap? |
|---|---|---|---|---|
| `/societe/list.php` | 501 | 120 | 381 | yes |
| `/societe/card.php?socid=…` | 445 | 120 | 325 | yes |
| `/compta/facture/card.php?action=create` | 288 | 120 | 168 | yes |

`evidence/perception-report.json` carries an explicit `stillExceedsCap` flag. A
record card legitimately has more than 120 addressable cells; the honest next
step is observation paging as a first-class port operation, or relevance-ranked
perception with a query — not a bigger constant.

Evidence: NOTES.md §13, §14.1, `evidence/perception-report.json`,
`src/adapters/playwright/rank.ts`, `test/perception.test.ts`.

---

## 2. Artifact schema

*Brief 3.2.*


### 2.1 Targeting: why not the accessibility tree

**Status: SOLID — this is the strongest measured result in the project.**

The obvious design is "use the AX tree as the primary targeting signal". A
one-hour spike (`spikes/spike-1-accessibility-tree.md`) measured it on the actual application and the
answer was no. The numbers, all from live pages:

| measurement | value |
|---|---|
| real nodes with a usefully distinguishing accessible name | **~32.9% / 31.2%** (two pages) |
| usefully-named nodes that were still ambiguous on the list page | **90.2%** |
| form inputs with NO accessible name | **16 of 23** |
| nodes named by a Font Awesome private-use glyph | **194 and 109** on single pages |
| interactive elements with a generated or positional identifier | **0 of ~400** |

Two specific pathologies matter more than the percentages:

- **select2 names a combobox by its CURRENT VALUE.** The accessible name of the
  customer field is the customer's name. A locator keyed on it self-invalidates
  the moment the field is filled — and it is live customer data, so storing it
  puts one tenant's record into a shared artifact.
- **0 of ~400 generated identifiers** is the load-bearing one for everything
  downstream. It means that when a `dom_id` *is* present, a developer wrote it by
  hand in PHP. That is not a weak heuristic, it is a statement of intent, and it
  is why `dom_id` carries a 0.95 prior and why server-authored identity is the
  tie-break in perception ranking.

**An honest negative result was the deliverable.** The spike was not tuned to
produce a usable answer, and the design that followed is built on the negative.

The vindication is at the far end of the pipeline: across both goals, **every
single extract target chose `label_proximity` as its primary signal and the AX
tree contributed nothing.** On `get_customer_summary` step 4 an `ax_role_name`
*was* observed and the compiler dropped it as `value_derived` — the accessible
name equalled the cell's own text. The spike's conclusion was re-derived
independently from live evidence by a component that had never read it.

Evidence: `spikes/spike-1-accessibility-tree.md`, NOTES.md §9,
`evidence/*/signal-provenance.json`, `evidence/*/compile-report.md`.

Report note: resist presenting this as "the AX tree is bad". It is bad *as a
primary signal on this class of application*. It is retained as a scored
candidate family at weight 0.35, because on a page that does supply real names
(the login form) it is genuinely useful.

---

### 2.2 The artifact is the deliverable: reviewable, not just runnable

**Status: SOLID on mechanism, PARTIAL on the strength of what it produced.**

The compiler emits reasoning alongside the artifact, per step: which signal
families were observed, which became stored Signals and at what confidence and
stability *and why*, which were dropped and on what grounds, the idempotence
decision with its rule name and justification, and which observations became
typed outputs.

Three mechanisms carry most of the weight:

- **Idempotence is an explicit reasoning step, never inferred from action kind.**
  Seven named rules (`read-capability-cannot-commit`, `commit-control-name`,
  `created-new-record-identity`, `unproven-click-defaults-closed`, …), each
  recorded by name in the compile report. An early version produced a
  false-positive by flagging "opened a record from a list" as record creation;
  the fix was to make the rule risk-aware, and that history is why the rule name
  is in the artifact rather than just the boolean.
- **The contract is bounded by the goal's declaration, not by what the planner
  chose to do.** A live run had the planner invent two outputs nobody requested;
  the compiler declined to declare them, and now drops the steps too. An extract
  is read-only and idempotent, so dropping is *provably behaviour-preserving* —
  which is why dropping beats failing the compile here, and why the rule is
  scoped so it cannot be extended to a non-read action by default.
- **An independent checkpoint, not the planner's `done` flag.** The single most
  dangerous failure mode observed in the whole project was a planner reporting
  `goal_met` while skipping every extract. What keeps that out of the contract is
  that the compiler asks "did an extract actually run and bind a value", and
  never consults the model's own claim.

**The honest counterweight:** `NO_STABLE_SIGNAL` on `create_draft_invoice`
step 5. The planner could not find the provisional reference on the invoice card,
so it navigated to the invoice list sorted by rowid descending and read the top
row. That is correct reasoning about the application — *"the invoice I just made
is the newest one"* — producing a **structurally fragile locator**: a single
positional path, no stable candidate, minConfidence 0.33. It breaks on any
re-sort and is only correct while this run's invoice is newest.

That is a good outcome for the *system* and a bad step for the *artifact*, and
the point is that the artifact says so out loud instead of shipping a
confident-looking target. An artifact you can argue with is the deliverable; one
that merely runs is not.

Evidence: `evidence/*/compile-report.md`, `evidence/*/signal-provenance.json`,
`src/domain/compile/compileFlow.ts`, `src/domain/integrity.ts`.

---

### 2.3 Three schema decisions worth defending

**Status: SOLID.**

- **`Signal` vs `SignalValue`.** A perceived signal has no basis for an id, a
  confidence or a stability — the adapter is describing what it sees, not
  judging it — so the perception type has nowhere to put one. `SignalValue` is
  family+payload; `Signal = SignalBase & SignalValue` adds the judgement. This
  removed a real wart: before the split, every adapter had to mint a synthetic id
  per observed signal purely to satisfy the type.
- **Extract semantics are three-way, and absence is never an outcome.** Absent +
  optional → success with the key *omitted* (a genuine omission, not `null` or
  `""`, so a caller sees absence as absence without knowing a sentinel). Absent +
  required → failure. **Unparseable → failure either way**, because a value that
  is present but unreadable is evidence our model of the page is wrong; that is
  drift, not a blank field. A meaningful absence ("no credit line on file") must
  be modelled as a watcher with an `outcomeCode` — which keeps the outcome
  vocabulary readable straight off `contract.outcomes`, with nothing a caller
  must handle hiding anywhere else.
- **`idempotent` is required on every step and reasoned, never inferred from
  action kind.** Seven named rules, each recorded by name in the compile report.
  It is authoring noise on the ~90% of steps where the answer is obvious, and
  that is the correct trade because the cost of a wrong default is a duplicate
  invoice. An early version produced a false positive — flagging "opened a record
  from a list" as record creation — and the fix was to make the rule risk-aware.
  That history is exactly why the rule *name* is in the artifact and not just the
  boolean.

---

## 3. Determinism & error handling

*Brief 3.3.*

### 3.1 The result contract, and why the arms are where they are

**Status: SOLID in design and unit tests. See 3.3 for what has not been done.**

Four arms: `success` with outputs, `outcome` (a known business result the caller
must handle), `escalated` (a human can resolve this), `failure` (stop, with step
/ expected / observed). Watcher `classify` drives the split —
`business_outcome` / `recoverable` / `hard_failure` — and `recovery.onExhausted`
decides whether an exhausted recovery fails or escalates.

**The decision worth defending is where the resolver's two failure modes land,
because they land in *different* arms:**

> **Ambiguity is human-resolvable; absence is a drift bug.**

- `no_candidates_matched` → disposition `drift` → **failure**. The UI changed. A
  human taking over cannot fix that; re-recording can. Escalating would page an
  operator for a problem they have no means to solve.
- `below_min_confidence`, `no_consensus`, `ambiguous_tie` → `ambiguity` →
  **escalated**. Something matched and we declined to commit. A human resolves it
  in seconds.

A regression test pins the inversion this prevents: with the same page and the
same element present, *lowering* a target's `minConfidence` must not make an
`element_absent` check pass more often. Collapsing the two verdicts would mean a
sloppier, less trustworthy target looks MORE correct — silently.

Same principle applied to checkpoints: an inconclusive checkpoint **escalates**
rather than reporting a bug. An explicit `onFail: "escalate"` still outranks the
inferred disposition, because an author's choice beats an inference.

`retry` is only ever attached to a step that is provably idempotent — `retry` on
a non-idempotent step is an integrity error, not a lint.


### 3.2 A harness bug and a discovery finding are indistinguishable

**Status: SOLID. Three independent instances — this is the most transferable
lesson in the project.**

Three defects surfaced *in the evidence* as model failures:

| # | recorded as | actually was |
|---|---|---|
| 1 | "planner returned no text block", then `dead_end` | `max_tokens: 4096` capping thinking + visible text *together* |
| 2 | `timeout` after 12 steps of circling | the observation was 120 elements of nav chrome |
| 3 | `dead_end` at iteration 2 | our JSON Schema and our zod validator disagreeing |

Read off the transcript alone, each one says *the model could not do this on this
application*. Each one was mine. The artifact compiled from that transcript would
be evidence about Dolibarr when it is evidence about the harness.

That is why `planner_truncated` became **its own stop reason** rather than being
folded into `dead_end`. It is not error-reporting polish; it is the mechanism by
which the harness confesses. The rule falling out of three instances: **the
harness must report its own faults in a vocabulary distinct from the
application's, because nothing downstream can tell them apart afterwards.**

Instance 3 is the sharpest and should be the worked example. `ActionZ` required
`coerce` on every extract; the JSON Schema handed to the model said
`required: ["kind"]`, because a flat object cannot express "coerce is required
only when kind is extract". The model emitted an extract with no `coerce` —
**exactly conforming to the schema it was given** — and we rejected it. The
previous goal had survived only because the model happened to include the field
all three times. Now the JSON Schema is *derived* from the zod mirror, so
`ActionZ` being a discriminated union produces an `anyOf` whose extract variant
reads `required: ["kind","into","coerce"]`.

Sub-argument worth keeping: the converter **throws** on any zod construct it does
not handle. A converter that emitted `{}` for something unfamiliar would
recreate the bug in subtler form — a schema *more permissive* than the validator
judging it.

Where the rule is **not yet applied**, and the report should say so: `timeout`
and `dead_end` are still shared vocabulary. A timeout from a 120s wall clock and
a timeout from an app that genuinely will not converge are the same word;
telling them apart still required reading rationales by hand.

Evidence: NOTES.md §12.1, §15.1, §15.2, `src/domain/discovery/jsonSchema.ts`,
`test/proposal-schema.test.ts` (31 tests, 22 of them dual-verdict agreement).

---

### 3.3 OPEN — replay has never run against the live application

**Status: OPEN. This must be stated in the report, not implied away.**

The executor is complete (615 lines), the result contract is thorough, and 44
tests exercise every arm — **all against `test/fakes/FakeSurface`.** There is no
replay CLI in `tools/`, and no replay logs in `/evidence/`. The production
execution path has never executed under production conditions.

Two things are still true and worth stating alongside it, because they are
structural rather than aspirational:

- Replay **cannot** reach a model: `.dependency-cruiser.cjs` forbids
  `src/domain/replay/**` from importing `ports.discovery.ts`. Its recorded cost
  of $0.00 is a consequence of the build graph, not an observation.
- Discovery's cost is measured: $0.585 and $0.619 per goal. The
  "discovery pays once, replay pays nothing" claim is half-measured and half-
  structural, and the report should say which half is which.

This is the single largest gap in the submission and it holds down four ledger
rows at once (3.3, 3.5, 3.6, D3).

---

## 4. Heterogeneity & multi-tenant

*Brief 3.7. Design, not build — but more of it is built than the requirement asks.*

### 4.1 The seam: adapter-declared family weights × resolver-applied stability weights

**Status: SOLID. This is the sharpest available answer to "what is the seam".**

The `Surface` port is six methods over **opaque handles**. The domain never sees
a CSS selector, an XPath, or an AX node id — it receives a handle it can only
hand back. That is what keeps "how we perceive and act on a surface" out of "the
recorded flow".

The scoring seam is the more interesting half, and it is two independent terms
multiplied:

- **The adapter declares what its families are worth on this surface.**
  `SurfaceProfile.familyWeights` — for Dolibarr: `dom_id` 1.0, `dom_name` 0.95,
  `label_proximity` 0.6, `structural_path` 0.5, `ax_role_name` 0.35,
  `coordinates` 0.15 — each justified from spike-ax measurements. It also
  declares `unobtainable` families, so an adapter that simply cannot see
  something says so instead of scoring it zero.
- **The compiler assigns stability from live evidence**, and the resolver applies
  a stability weight independently of family: `value_derived` and `positional`
  are downweighted whatever family they came from.

**A desktop adapter changes the first term only.** Win32/AX-API automation has
strong `dom_id`-equivalents (AutomationId), no `structural_path` worth the name,
and a genuinely useful accessible-name tree — so it ships different weights and a
different `unobtainable` set, and every artifact, every stability judgement and
the entire resolver are unchanged. A legacy frameset is the same move with
`coordinates` promoted.

This is also why the perception work in §1.3 generalises: "exclude the furniture,
rank what remains by actionability" is stated in ARIA landmarks for the web, and
in menu-bar / status-bar terms for a desktop window. The rule is the same; only
its vocabulary is adapter-local.

### 4.2 Multi-tenant reuse: overlays, not forks

**Status: SOLID as a format, PARTIAL as machinery.**

`CapabilityOverlay` (`overlay/v1`) is a per-tenant patch keyed on **`signalId`**,
not on family — a distinction that killed a whole class of ambiguity, since
"replace the dom_id signal" is unanswerable when there are two.

The shipped example is the argument in miniature: a tenant on Dolibarr 21 whose
third-party list exposes one combined search field `sall` instead of the
per-column `search_nom`. The overlay swaps one signal. In its own words: *"same
field role, different server-rendered name — a signal swap, not a different
capability."* No re-recording, no fork, and the base artifact stays the shared
thing it is supposed to be.

**Not built:** an overlay *applier*. `Store` loads and saves overlays and
`checkOverlayIntegrity` validates a patch set against a base, but nothing merges
them at replay time. Say so.

**Known limit worth stating:** patches address `stepIndex`, so they reach
`steps[i].target` only. A `Target` also appears inside every non-`path_matches`
assertion — preconditions, postconditions, `checkpoint`, `watcher.detect`,
`watcher.recovery`. A tenant whose error banner uses a different id therefore
*cannot* be patched and needs a forked artifact, which is precisely what overlays
exist to prevent. Closing it properly needs a general target-addressing path
language, which is a design in its own right.

### 4.3 Drift detection

**Status: SOLID.**

Drift is not a separate subsystem; it is the `no_candidates_matched` refusal
routed to `failure` rather than to a human (§3.1). `AppIdentity.versionObserved`
is recorded per run, so two compilations of the same capability against different
app versions are diffable — which is what `signal-provenance.json` exists for.

The product-level conditions that would otherwise be re-discovered per capability
live in an **app profile** and are injected at compile time: session expiry,
login page, permission denied, 5xx, empty result. The most valuable single line
in that profile is a negative finding — `session_expired` detects the login
**form**, not a URL, because **Dolibarr does not change the URL when a session
lapses**; a request to `/societe/list.php` while logged out still shows that URL
and silently renders the login form. A path-based session detector never fires.

---

## 5. Escalation & handoff

*Brief 3.6.*

### 5.1 What the spike proved — and what it disproved

**Status: SOLID as findings, and the negative results are the valuable half.**

A two-hour spike (`spikes/spike-2-live-session-handoff.md`) against a live browser session:

| question | answer |
|---|---|
| Does the page handle survive the human navigating? | **Yes** — survived 3 navigations |
| Can listeners attached via `page.evaluate` survive navigation? | **No** — they die. Capture must be installed with `addInitScript` + `exposeBinding` **at context creation** |
| Can CDP observe human input? | **No.** The Input domain has 13 commands and exactly 1 event (`dragIntercepted`) — it is a *synthesis* API, not an observation one |
| Handback latency | **182ms** |
| Does anything stop automation acting while a human holds the session? | **No.** It wrote into a field mid-edit, successfully, in **15ms** |
| Does `isTrusted` distinguish automation from human? | **No** |

**The last two are the ones to report.** Ownership is enforceable *for our own
executor* and not enforceable against the browser. The chokepoint is a discipline
we impose on ourselves; a second automation on the same session is unaffected.
That is a limit of the approach, and a design that claimed otherwise would be
lying.

The spike also produced the leak that shaped §6: the session cookie is named
`DOLSESSID_<per-install hash>`, so logging "cookie names only" still leaks an
install fingerprint. **The key can be the secret.**

### 5.2 The ownership model

**Status: SOLID in the model, unexercised in a run.**

A real state machine, with the decision worth defending being an edge that is
**deliberately absent: there is no `HUMAN_IDLE → AUTOMATION` transition.** A
human who has stopped typing is reading, not finished. Resumption requires an
explicit handback signal, and `Operator.awaitHandback` is specified to resolve
*only* on that signal and never on idleness.

`checkAutomationMayAct` is called from the same single chokepoint as the policy
check (§1.2), so "who is in control" is asked in exactly one place.

Human actions are recorded as **field identifiers and descriptors, never values**
— keystrokes are the value, so capturing them would be capturing the data.

### 5.3 OPEN — no `Operator` adapter

**Status: OPEN.**

The port is defined with the right semantics and the executor escalates with a
full `InterventionContext`. **Nothing implements `Operator`.** No intervention
has ever been raised, no handoff performed in the shipped repo, no human actions
recorded end to end. The brief permits a mocked operator UI but requires the
mechanism to be real: the mechanism was demonstrated real *in the spike* and is
not wired into the deliverable.

Related deliberate cut: no screenshot capture in the executor. `Evidence.capture`
exists as a port, and the reasoning for not filling it is that **screenshots are
unredactable** — so the decision about when capture is safe belongs with the
ownership state, and I would rather design that alongside the operator UI than
guess. That reasoning is sound and it is still a gap against brief 3.5.

---

## 6. Safety

*Brief 3.4.*

### 6.0 OPEN — there is no domain/route/action-type allowlist

**Status: OPEN. Lead the section with this; do not bury it under the parts that
went well.**

Brief 3.4's first bullet asks for an explicit, configurable allowlist of
permitted domains/routes and allowed action types, which the agent must not act
outside. **It does not exist.** `baseUrl` is configuration, not a constraint:
nothing rejects a `navigate` to another host, and no action kind is gated.

What makes this a clean miss rather than a hard problem is that the seam is
already there — `checkDispatchAllowed` is the one door every action passes
through, for both replay and discovery. The allowlist is a rule that door does
not yet ask for.


### 6.1 Redaction: the capture/outbound asymmetry

**Status: SOLID on the design, PARTIAL on coverage (two residues, §8).**

There are two different boundaries and they need different rules, which is the
non-obvious part.

**Capture-time (evidence)** is an *allowlist over keys*. Anything not declared is
dropped key-and-value. The key itself can be the secret: spike-handoff found
Dolibarr's session cookie is named `DOLSESSID_<per-install hash>`, so a
"log names only" policy still leaks an install fingerprint.

**Outbound (to the model)** cannot be a key allowlist, because the planner needs
to *see* the page to act on it. So it is a proof obligation on rendered strings:
a string is CONTENT unless proven SCHEMA by one of three proofs —

1. it is a server-authored identifier (`dom_id` / `dom_name` / `structural_path`);
2. it is a label that *differs* from the element's own text;
3. it echoes a caller-supplied value — and a `restricted` input is never
   echoable, even though it came from the caller.

**The asymmetry is the argument.** Evidence can afford to be strict because
nothing downstream needs to read it in order to act; the model cannot, because
blinding it defeats the purpose. Same principle, opposite default, because the
consumers differ.

Two consequences worth stating plainly rather than hiding:

- **Capability cost.** On a list of thirty customers the planner sees one — the
  one the caller named. Other rows are `[redacted-rendered-content]`. That is a
  real reduction in what discovery can do and it is the correct trade.
- **Evidence is too redacted to recompile from.** `transcript.json` drops
  `observedText`, which is precisely what the stability classifier compares
  against to catch a `value_derived` signal. So a compiler fix cannot be applied
  to an existing run without re-running it live. Recompile-without-rerun is a
  capability worth having and capture-time redaction currently forecloses it.
  This is a genuine design tension, not an oversight, and the report is better
  for naming it.

**No hashing.** Change detection by hash was rejected outright: low-entropy
fields (a customer code, a town, a status) are brute-forceable straight back to
the value, so a hash is a reversible encoding wearing a one-way function's name.

Evidence: NOTES.md §11.1–§11.2, `src/domain/redaction.ts`,
`test/redaction.test.ts`, `test/outbound.test.ts`.

---

### 6.2 Metadata is content until proven otherwise

**Status: SOLID. Four instances, and the fourth is structurally different from
the first three.**

Every leak found in this project was in a field that did not look like data.
None were found by design; **all four were found by grepping the output for
values that should not be there.**

| # | looked like metadata | was content because |
|---|---|---|
| 1 | `ax_role_name.name` | select2 names a combobox by its CURRENT VALUE |
| 2 | `label_proximity.labelText` on a list row | the sibling-cell heuristic reads the first cell, which in a LIST is data |
| 3 | the page `<title>` | Dolibarr titles an invoice card `(PROV466) - Card` |
| 4 | **the recorded URL** | `/societe/card.php?socid=32` — the path is a screen, the query value is a primary key |

The fourth got furthest before being caught, and the reason is worth the space:
**a URL is the first *mixed* case.** Instances 1–3 were fields that turned out to
be content; a URL is partly schema and partly content *in the same string*, so no
per-field allowlist decision could ever have been right for it.

`redactUrl()` splits it on the same proof the signal rules use — path is schema,
parameter *name* is schema (server-authored, exactly as `dom_name` is), parameter
*value* is content, always. **No exceptions is the design.** The tempting version
keeps values that look structural (`action=create`, `limit=1`) and redacts ones
that look like keys, which is a denylist wearing a heuristic's clothes and fails
the first time an app names a record `create`.

The same rule replaced the compiler's `urlPattern()`, which had been
parameterising `facid|socid|id` — a three-name denylist that happened to cover
the flows we had. A filtered-list URL carrying `search_nom=aaa` would have baked
the caller's own search term into a shared artifact, and no name-based list would
have caught it.

**Fifth instance, arriving from the same direction, in our own repository:** the
pre-commit sweep found a *real* per-install session-cookie hash inside
`test/redaction.test.ts` — the test that proves we never leak an install
fingerprint was carrying one, pasted from a live spike capture because it made
the fixture realistic. Knowing a rule, encoding it, and testing it turn out to be
three different things from applying it to your own working material. If the
report has room for one self-critical anecdote, this is the one.

Evidence: NOTES.md §11.2, §11.2.1, §16.

---

### 6.3 Risk, approval, and one door

**Status: SOLID.**

Three risk classes. The rule that carries the section:

> **`irreversible` can NEVER replay unattended — and approval state is
> explicitly irrelevant.**

The refusal message says so in those words, specifically so that approval is not
mistaken for a workaround by someone reading a log. `reversible_write` runs
unattended only when `approval === "approved"`; `read` always may.

This is not a unit-test claim. A capability *being discovered* has approval
`draft` by definition — it does not exist yet — so unattended discovery of a
write is structurally impossible, and `evidence/policy-refusals.json` records
that refusal firing on a live run, every run, across four runs and three
different failure modes.

Enforced at one chokepoint shared by replay and discovery, so the guarantee
cannot be weakened by adding a caller.

---

## 7. Cuts

*Brief: what was cut and why. The richest section — it should read as decisions, not apologies.*


### 7.1 Open findings, stated as gaps

**Status: OPEN by definition. The report must carry these, not bury them.**

- **A record id is baked into a navigate step.**
  `create_draft_invoice` → `steps[6].action.path` is
  `/compta/facture/card.php?facid=471`. This is not merely a leak: **replaying
  the capability navigates to invoice 471 regardless of which invoice that run
  created**, so the flow is wrong. No integrity rule catches it. Redaction is the
  wrong fix — the compiler needs to recognise the id was produced by the commit
  at step 1 and parameterise the navigation against it. That is dataflow work.
- **`get_customer_summary`'s artifact still carries 2 `UNKNOWN_OUTPUT_REF`
  errors** — compiled before the fix, and not re-runnable from its own redacted
  transcript (§5). Treat as not replayable until re-run.
- **`socid=32` remains in that goal's evidence**, predating `redactUrl()`.
- **Discovery of a write capability is itself a write.** 14 real draft invoices,
  ids 458–471, accumulated across run attempts and deliberately not cleaned up.
  There is no way to learn "how to create an invoice" without creating invoices,
  and every attempt that reached the commit control committed — including the
  three runs that then failed. The policy layer refuses an unattended
  `reversible_write` at approval `draft` (recorded live in
  `policy-refusals.json` every run) but has no notion of cleanup or reservation.
  This is the strongest argument found for a `compensate?: Step[]` alongside
  `recovery`, recorded as a gap rather than added — **a rollback path that has
  never been executed is a claim, not a capability.**
- **Session handoff is designed but not enforced.** spike-handoff proved nothing
  prevents automation acting while a human holds the session — it wrote into a
  field mid-edit, successfully, in 15ms — and that `isTrusted` does not
  distinguish automation from human. The ownership state machine encodes the
  right rules (notably: no `HUMAN_IDLE → AUTOMATION` edge, because idle is not
  done) and the chokepoint enforces them for *our* executor. It cannot enforce
  them against a second automation on the same session.

---

### 7.2 Deliberate cuts — decisions, not TODOs

**Status: SOLID. Each was weighed; each names what would change the answer.**

- **Watcher step-scoping.** `watchers` is global: every watcher is evaluated
  after every action, with no way to say "this `NOT_FOUND` detector only means
  something right after the search step". Cut because scoping adds a dimension to
  *every* watcher including the majority that genuinely are global — session
  expiry and 5xx really can happen anywhere, and they are the highest-value ones.
  Making the common case carry syntax for the uncommon one is the wrong trade at
  this size. The failure mode is bounded and loud: a noisier detector, handled by
  making `detect` more specific — work that is useful anyway, since a detector
  that can only fire in one place is usually under-specified. **What changes my
  mind:** a capability where the same condition is a business outcome at one step
  and normal at another. That is not expressible today at all.
- **Patches reaching signals inside checkpoints and watchers** (§4.2). Needs a
  general target-addressing path language; a design in its own right.
- **No overlay applier**, **no `Store` or `Planner` fakes**, **no screenshot
  capture** (§5.3). Each has a stated reason; none is an oversight.
- **Schema v1.1 is not additive, and the schema literal still says `v1`.** Three
  required fields were added and `onFail: "retry"` removed, so a v1 artifact
  fails v1.1 validation — which contradicts the schema's own stated
  additive-only rule. Recorded in the schema header rather than quietly fixed,
  because the right resolution (bump the literal, or make the three optional with
  documented defaults) is a decision to take before real artifacts exist, not
  after.

### 7.3 What the failures were worth

**Status: SOLID — arguably the most honest thing in the submission.**

Four live runs. The first three failed. Every one of them failed for a reason
that was mine, and every one produced a mechanism that now exists because of it:

| run | failed on | what it bought |
|---|---|---|
| 1 | `max_tokens` truncation read as `dead_end` | `planner_truncated` as a distinct stop reason; `cost.json` proving its own worth as a debugging tool |
| 2 | 120-element window read as `timeout` | chrome exclusion + actionability ranking; `perception-report.json` |
| 3 | schema drift read as `dead_end` | the JSON Schema derived from the zod mirror; a dual-verdict agreement test |
| 4 | — | both goals `goal_met` |

The pattern across all three is §3.2, and it is the single most transferable
thing here: **a harness bug and a discovery finding are indistinguishable from a
transcript.** Everything else in this project is a technique; that one is a
property of building agent systems at all.

---

### 7.4 What I would do next, in order

**Status: PARTIAL — needs pruning to three items for the report.**

1. **Dataflow in the compiler**, to fix the baked `facid` and to parameterise any
   value produced by an earlier step. Highest value: it is the only open finding
   that breaks correctness rather than hygiene.
2. **Observation paging as a port operation.** The cap is still exceeded on every
   page; ranking bought the current goals what they need and did not remove the
   limit.
3. **Distinct stop-reason vocabulary for harness faults** (§4) — extend what
   `planner_truncated` started to `timeout` and `dead_end`.
4. Watcher step-scoping (NOTES.md §7.1 — already identified as the first schema
   gap worth closing).
5. Prompt caching. Input tokens dominate cost (~112k in vs ~1k out per goal) and
   the observation prefix is highly repetitive; cache reads are 0.1x.
