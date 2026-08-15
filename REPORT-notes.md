# REPORT-notes

Running capture of design reasoning. **This is the source REPORT.md is assembled
from, not REPORT.md itself** — it is allowed to be long, repetitive, and to keep
arguments that may not survive the edit.

Each section is one intended REPORT.md heading. Where an argument is already
made in full in NOTES.md, this file carries the *compressed* version plus a
pointer, so that assembling the report is an editing job rather than a
re-derivation.

> **Headings are provisional.** The brief's own report structure has not been
> supplied to this working copy, so the headings below are grouped by argument
> rather than mapped to a required outline. When the brief's Section 3 and the
> REPORT.md heading list arrive, these sections get re-bucketed — the arguments
> do not change, only which heading they sit under.

Status key: **SOLID** = measured, evidenced, ready to write up. **PARTIAL** =
argument is sound but the evidence is thin or the work is unfinished.
**OPEN** = known gap, must be stated as a gap in the report.

---

## 1. What was built, and what "done" means here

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

## 2. Targeting: why not the accessibility tree

**Status: SOLID — this is the strongest measured result in the project.**

The obvious design is "use the AX tree as the primary targeting signal". A
one-hour spike (`~/spike-ax`) measured it on the actual application and the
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

Evidence: `~/spike-ax/FINDINGS.md`, NOTES.md §9,
`evidence/*/signal-provenance.json`, `evidence/*/compile-report.md`.

Report note: resist presenting this as "the AX tree is bad". It is bad *as a
primary signal on this class of application*. It is retained as a scored
candidate family at weight 0.35, because on a page that does supply real names
(the login form) it is genuinely useful.

---

## 3. Perception is a summarisation problem, not a dump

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
   on server-authored identity (see §2) before DOM order.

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

## 4. A harness bug and a discovery finding are indistinguishable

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

## 5. Redaction: the capture/outbound asymmetry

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

## 6. Metadata is content until proven otherwise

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

## 7. The artifact is the deliverable: reviewable, not just runnable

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

## 8. Open findings, stated as gaps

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

## 9. What I would do next, in order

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
