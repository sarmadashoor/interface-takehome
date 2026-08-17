# NOTES

> **The engineering log kept during the build.** `REPORT.md` is the deliverable;
> this is the reasoning trail behind it — every ambiguity, every defect found and
> what it cost, every decision reversed. It is the largest file in the repo and
> it is deliberately unpolished. Read it as working notes, not as final thinking.


Domain core for the interface.ai computer-use take-home, plus the adapters and
the discovery slice built on top of it. §§1–8 were written when the scope was
domain-only (no Playwright, no LLM calls); §9 onward extends past that line and
says so. Still no CLI, no operator UI, no compose.

Schema is at **v1.1**. `npm run check` → lint (dependency-cruiser, 48 modules /
150 dependencies, 0 violations) + typecheck (both projects) + **218 tests**. All
green. Nothing committed; `git init` only, no remote.

---

## 1. DECIDED — extract semantics (three paths)

`extractMissPolicy` is **removed**. The behaviour is now fixed:

| case | arm |
|---|---|
| absent + `required: false` | **success**, output omitted from the map |
| absent + `required: true` | **failure**, `expected`/`observed` populated |
| unparseable (either) | **failure**, always |

Governing principle, in the code as a comment on the extract block: **business
meaning is DECLARED explicitly, never inferred from missing data.** A meaningful
absence ("no credit line on file") must be modelled as a **watcher with an
`outcomeCode`**, never smuggled in through extract semantics — that keeps the
outcome vocabulary readable straight off `contract.outcomes`, with nothing a
caller must handle hiding anywhere else. A test asserts an absence is *never*
reported as `outcome`, in either `required` direction.

Note the omission is a genuine omission: `"town" in outputs === false`, not
`null` or `""`. The caller sees absence as absence without having to know a
sentinel.

`unparseable` stays a failure regardless of `required`, because a value that is
*present but unreadable* is evidence our model of the page is wrong. That is
drift, not an empty field — a different thing from the field being blank.

## 2. DECIDED — the resolver's two failure modes land in different arms

**AMBIGUITY IS HUMAN-RESOLVABLE; ABSENCE IS A DRIFT BUG.** Encoded as
`dispositionOf()` in `resolver.ts` and applied at one place in the executor.

| refusal | disposition | arm | why |
|---|---|---|---|
| `no_candidates_matched` | `drift` | **failure** | The UI changed. A human taking over cannot fix it; re-recording can. Escalating would page an operator for a problem they have no way to solve. |
| `below_min_confidence` | `ambiguity` | **escalated** | "We could not tell." A human resolves it in seconds. |
| `no_consensus` | `ambiguity` | **escalated** | Same class: something matched, we declined to commit. |
| `ambiguous_tie` | `ambiguity` | **escalated** | Same class. |

`no_consensus` and `ambiguous_tie` were not named in the brief; I grouped them
with `below_min_confidence` because they are the same statement — *something
matched and we declined to commit* — and splitting them would put two identical
situations in different arms. Flagging in case you want them separated.

This also applies to **checkpoints**: an inconclusive checkpoint now escalates
rather than reporting a bug (`checkpoint inconclusive: …`). `Step.onFail:
"escalate"` still wins over disposition — an explicit author choice outranks an
inferred one.

### The inversion, now pinned by a regression test

`test/assertions.test.ts` → *"REGRESSION: lowering confidence must NOT make an
absence check pass more often"*. Same page, same element present, only the
target's `minConfidence` changes:

- bar 0.1 → resolves → `element_absent` correctly **fails**
- bar 0.8 → refuses on confidence → must **not** be upgraded to `pass`

Collapsing the two verdicts would mean a **sloppier, less trustworthy target
looks MORE correct**, silently. The test asserts the timid look is
`inconclusive` with disposition `ambiguity`, so it routes to a human rather than
either passing or filing a bug.

## 3. Schema v1.1 — what changed, and what it did to the original eleven

Five fixes applied. Of the eleven friction items from the v1 review, **five are
dead, six survive** (three of those deliberately deferred, three still open).

### 3.1 Status of the original eleven

| # | v1 friction | status |
|---|---|---|
| 3.1 | `recoverable` cannot escalate on exhaustion | **DEAD** — `recovery.onExhausted: "fail" \| "escalate"`, required |
| 3.2 | Watchers cannot be scoped to steps | **SURVIVES — deliberately cut**, see §7 |
| 3.3 | Three overlapping retry mechanisms | **DEAD** — two, with documented roles; `onFail: "retry"` removed |
| 3.3b | Step retry has no idempotency marker | **DEAD** — `Step.idempotent` required, gates `retry` |
| 3.4 | `replace_signal` keyed by family alone | **DEAD** — keyed on `signalId`; `PATCH_AMBIGUOUS_SIGNAL` deleted as unreachable |
| 3.4b | Patches cannot reach checkpoint/watcher signals | **SURVIVES — deliberately cut**, see §7 |
| 3.5 | `confidence` unbounded | **DEAD** — bounded 0..1 in zod *and* integrity |
| 3.6 | `coerce` has no locale hint | **DEAD** — `locale?: NumberLocale`; undecidable input now refuses |
| 3.7 | `Step.index` duplicates array position | **SURVIVES** — untouched; still an integrity error only |
| 3.8 | Nothing links `outcomeCode` to `contract.outcomes` | **SURVIVES** — still integrity-only, not structural |
| 3.9 | `status: "outcome"` carries no outputs | **SURVIVES** — partial results still discarded |
| 3.10 | `variant` appears in two places | **SURVIVES** — no precedence stated |
| 3.11 | Minor (EvidenceRef timing, `Provenance.model`, `waitFor` timeout) | **SURVIVES** — cosmetic |

### 3.2 New friction the five fixes created

Three, one of which I think matters.

**(a) `SignalBase.id` is meaningless on the perception side.** This is the real
one. `Signal` is used for two different jobs: stored candidates in a `Target`
(where an id is an *address* a patch can name) and elements the `Surface`
perceives (where there is nothing to address — the adapter is describing what it
sees). Making `id` required forces every adapter to mint a synthetic id per
observed signal purely to satisfy the type. `FakeSurface.sig()` does exactly
that, with a comment. It is harmless only because `signalsMatch` deliberately
ignores `id` and compares family + content.

The clean fix is to split the type: `Signal` (artifact, carries `id`) versus a
`SignalValue` (perception, does not). I did **not** do it — it touches the port
contract and was not in scope. Recommend for v1.2.

**(b) The three required additions make v1.1 non-additive, which breaks the
schema's own stated rule.** `SignalBase.id`, `Step.idempotent` and
`recovery.onExhausted` are all required, and `onFail: "retry"` was removed, so a
v1 artifact **fails v1.1 validation**. The header rule says "additive-only
evolution (readers tolerate unknown fields)". Adding *optional* fields is
additive; adding *required* ones is not. I left the `schema` literal as
`"capability/v1"` because changing it was not in scope, and recorded the conflict
in the schema header. This needs settling before real artifacts exist — either
bump the literal to `capability/v1.1`, or make the three fields optional with
documented defaults. Right now the discriminator says v1 but the shape is v1.1.

**(c) `idempotent` is required on every step, including steps where it is
obvious.** Ten of the eleven `create_draft_invoice` steps and all eight
`get_customer_summary` steps are trivially idempotent; the flag earns its keep on
exactly two. That is the correct trade (the cost of a wrong default here is a
duplicate invoice) but it is real authoring noise, and a compiler emitting these
will get it wrong by rote unless it is prompted specifically.

### 3.3 What the fixtures revealed

Neither fixture became *invalid* — but declaring `idempotent` forced a judgement
that the v1 shape never asked for, and the answer was not uniform:

```
create_draft_invoice
  step  2  "Submit the form to create the draft"   idempotent: false
  step  5  "Add the line to the invoice"           idempotent: false
  all others                                       idempotent: true
get_customer_summary
  all steps                                        idempotent: true   (read-only)
```

**The signal: in v1 those two steps were protected only by accident.** They
happened to carry `onFail: "fail"`, so they were never retried — but nothing in
the schema would have stopped an author or a compiler from writing `onFail:
"retry"` on them, and the result would have been a second invoice or a duplicate
line. Worse, the duplicate line would have *passed* the checkpoint, because
`count_at_least: 1` is satisfied by two lines just as well as by one. That is a
silent data-corruption path that the v1 artifact was one field away from, and
`RETRY_ON_NON_IDEMPOTENT_STEP` now closes it. There is a test that sets `retry`
on step 2 specifically and asserts the error.

Two other fixture changes worth naming:

- **The money extracts now declare `locale: "dot_decimal"`** (`outstandingHT`,
  `totalHT`) — spike-ax observed this install rendering `0.00 €`. Declaring it
  removes the inference entirely for exactly the fields where a wrong separator
  silently changes an amount by 1000×.
- **Signal ids are addresses, not descriptions** — `dom_name_1`, not
  `domname_search_nom`. The v21 overlay swaps `search_nom` → `sall` while keeping
  `signalId: "dom_name_1"`, so a value change does not force an id change and
  later patches keep resolving. `PATCH_RENAMES_SIGNAL` warns when a patch changes
  an id, since that silently orphans any patch addressing the old one.

### 3.4 Surviving items, briefly

- **`Step.index` duplicates array position** (3.7) — executor sorts by `index`;
  duplicates are an integrity error. Untouched.
- **`outcomeCode` ↔ `contract.outcomes` is not structural** (3.8) — still a free
  string on both sides, caught by `UNDECLARED_OUTCOME` only. Now more load-bearing
  than before: §1 makes watchers the *only* sanctioned way to express a meaningful
  absence, so the outcome vocabulary matters more and enforcing it in the shape
  would be worth more.
- **`status: "outcome"` carries no outputs** (3.9) — a capability that reads the
  name and town then hits `PERMISSION_DENIED` still discards both.
- **`variant` in two places** (3.10) — no precedence stated.

## 4. Ambiguities I resolved, and how

| # | Ambiguity | Choice | Why |
|---|---|---|---|
| 1 | Schema defines no `Observation` / `ActionResult`, but `Surface` needs them | Authored in `ports.ts`; `ObservedElement.signals` reuses the artifact's `Signal` union | One vocabulary for stored candidates and perceived elements means no translation layer to drift |
| 2 | How zod and TS avoid drift | Mutual-assignability assertions checked by `tsc` | Strict nominal equality fails on `SignalBase & {...}` vs a flattened object — a TS representation artifact, not drift. Mutual assignability still catches every real drift; verified against three divergence classes (extra field, required→optional, dropped union member) |
| 3 | What "watchers run after every action" means for a step with no action | N/A — every step has exactly one action | The schema makes `action` required |
| 4 | Should an *inconclusive* watcher `detect` fire the watcher? | No — only `pass` fires | A watcher that cannot tell whether its condition holds must not manufacture an outcome |
| 5 | Scoring across multiple matching candidates | `max`, not sum | Summing lets three weak positional signals outvote one stable `dom_id` |
| 6 | What `require_consensus` means | ≥2 **distinct families** on one element | Two positional signals agreeing is the same fragile evidence counted twice, not corroboration |
| 7 | Exact tie at the top score | Refuse (`ambiguous_tie`) | spike-ax: `Open` ×23, `C` ×23 on one page. A tie is ambiguity, and the schema's whole stance is refuse-don't-guess |
| 8 | Downweight factors | `stable` 1.0, `value_derived` 0.3, `positional` 0.2 | Arbitrary magnitudes; only the ordering is load-bearing. Tuning is a compiler concern |
| 9 | Is a cookie *name* safe to log? | No — allowlist, drop unknown keys entirely | spike-handoff §7: `DOLSESSID_<per-install hash>`. Declared contract keys are safe to *name* (they are authored); harvested keys are not |
| 10 | `path_matches` pattern language | `:param` → one segment, rest literal, substring match | `AppIdentity.entryPath` is relative and the base URL is config; full-match would bake in a host |
| 11 | Where policy is checked | Up front **and** at the chokepoint | Mode could be narrowed between steps; the chokepoint is the only place that cannot be bypassed |
| 12 | Ownership: is `PENDING_HANDBACK` safe to act in? | No | The human signalled done; automation has not accepted. Only `AUTOMATION` acts |
| 13 | Fixture `approval` | Both `approved` | So tests can exercise unattended replay; the draft path is tested by mutating in `policy.test.ts` |
| 14 | v1.1: do `no_consensus` / `ambiguous_tie` escalate too? | Yes — grouped with `below_min_confidence` | All three are "something matched, we declined to commit". Splitting them would put identical situations in different arms. Flagged in §2 |
| 15 | v1.1: shape of the locale hint | Closed union `dot_decimal` / `comma_decimal`, not BCP-47 | Resolving a real locale tag needs a locale database, which `src/domain` may not import. These are the two conventions that actually disambiguate |
| 16 | v1.1: what makes a number "ambiguous"? | A single separator followed by **exactly three** digits | A grouping run is always exactly three, so `1.234` is undecidable and any other tail is not. Narrow enough to refuse rarely |
| 17 | v1.1: signal id naming | Family + ordinal (`dom_name_1`), an ADDRESS not a description | A patch that changes a signal's *value* must not have to change its *id*, or every patch orphans later ones |
| 18 | v1.1: does `onFail: "escalate"` outrank disposition? | Yes | An explicit author choice outranks an inferred one |

---

## 5. How the required invariants are enforced

| Invariant | Where | Test |
|---|---|---|
| Watchers after every action, before postconditions | `executor.ts` step loop; `trace` phases | `executor.test.ts` — asserts `["action","watchers","postcondition"]` per step, and that a business outcome short-circuits before a postcondition that *would* have failed |
| `business_outcome` requires `outcomeCode` | `WatcherZ.superRefine` | rejects missing **and** empty-string |
| `recoverable` requires finite `maxAttempts` | `WatcherZ.superRefine` | rejects `0`, `-1`, `2.5`, `Infinity` |
| Resolver refuses below `minConfidence` | `resolver.ts` | asserts the element *was* found (`considered: 1`) and still refused; and that nothing dispatched |
| **Refusal disposition splits the arms** | `resolver.dispositionOf` | `no_candidates_matched` → failure with no intervention; `below_min_confidence` → escalated with one |
| **Absence-check inversion** | `assertions.ts` | regression test: lowering confidence must not make `element_absent` pass |
| **extract: three paths** | `executor.ts` | absent+optional omits the key; absent+required fails; unparseable fails either way; never an `outcome` |
| **Ambiguous number refuses** | `coerce()` | `"1.234"` with no locale → `ambiguous` → failure naming `action.locale` |
| **retry ⇒ idempotent** | `integrity.ts` | `retry` on `create_draft_invoice` step 2 (the submit) is an error |
| **Signal ids unique per target** | `integrity.ts` | duplicate id → `DUPLICATE_SIGNAL_ID` |
| **`recovery.onExhausted`** | `executor.ts` | `"escalate"` raises an intervention instead of failing |
| `value_derived` / `positional` downweighted regardless of family | `STABILITY_WEIGHT` | a 0.99 `value_derived` `ax_role_name` loses to a 0.8 stable `dom_id` |
| `irreversible` never unattended | `policy.ts` | asserts for **both** approval values, and that nothing dispatched |
| Restricted values never reach evidence | `redaction.ts` allowlist | plus: two different restricted values produce byte-identical output (proves no hashing) |
| Automation refused while `HUMAN_*` | single chokepoint in `executor.ts` | all three states; asserts `surface.acted` is empty |
| Idle does not auto-resume | no `HUMAN_IDLE → AUTOMATION` edge | transition throws; guard reason reads "idle is not done" |
| Replay cannot reach the Planner | dependency-cruiser | verified failing: exit 1 |

**Architecture rules verified by deliberately breaking them** (each exits 1, then
restored to green):

```
domain-no-node-builtins      src/domain/__violation.ts → fs
domain-no-npm-except-zod     src/domain/__violation.ts → node_modules/typescript
replay-cannot-reach-planner  src/domain/replay/executor.ts → src/domain/ports.discovery.ts
```

---

## 6. Deliberate non-goals

- **No overlay applier.** The brief asked for an overlay *fixture*; `Store` loads
  and saves overlays but nothing merges them yet. `checkOverlayIntegrity` validates
  a patch set against a base, which is the part that surfaces the §3.4 gaps.
- **No discovery runner.** `ports.discovery.ts` is therefore an orphan module —
  expected, and downgraded to a warning in the cruiser config. Its isolation is
  the point.
- **`Store` and `Planner` have no fakes.** Nothing in scope exercises them.
  `Surface`, `Evidence`, and `Operator` have fakes because the executor needs them.
- **No screenshot/blob capture in the executor.** `Evidence.capture` exists as a
  port. spike-handoff §7 established screenshots are unredactable, so the decision
  about when it is safe to capture belongs with the ownership state, and I would
  rather design that with the operator UI than guess now.

---

## 7. Deliberate cuts

Two real gaps, consciously not built. These are decisions, not TODOs — each was
weighed and the cost of closing it exceeded the cost of living with it *for the
scope this system currently has*. Both would be reconsidered on different
evidence, stated below.

### 7.1 Watcher step-scoping — the first thing I would add next

**The gap.** `watchers: Watcher[]` is global: every watcher is evaluated after
every action. There is no `steps?: number[]` to say "this `NOT_FOUND` detector is
only meaningful right after the search step".

**Why cut.** Scoping adds a dimension to *every* watcher, including the large
majority that genuinely are global — session expiry and 5xx really can happen at
any step, and they are the watchers whose value is highest. Making the common
case carry syntax for the uncommon one is the wrong trade at this size. The cost
of not having it is bounded and visible: a `NOT_FOUND` detector that is slightly
noisier than it needs to be, which authors handle by making the `detect` pattern
more specific — work that is useful anyway, because a detector that can only fire
in one place is usually under-specified. Nothing silently corrupts; the failure
mode is a false `outcome`, which is loud.

**What would change my mind.** A capability where the *same* condition is a
business outcome at one step and normal at another — e.g. an empty search result
that means NOT_FOUND during lookup but is expected on a fresh form. That is not
expressible today at all, and the moment one appears the cut is wrong. Also:
watcher count × step count is O(n·m) resolutions per run, so a long capability
with many watchers will feel it before correctness does.

### 7.2 Patches reaching signals inside checkpoints and watchers

**The gap.** `Patch` addresses `stepIndex`, so `replace_signal` can only reach
`steps[i].target`. But `Target` also appears inside every non-`path_matches`
assertion — preconditions, postconditions, `checkpoint`, and `watcher.detect` /
`watcher.recovery`. A tenant whose error banner uses a different id therefore
cannot be patched; they need a forked artifact, which is exactly what overlays
exist to prevent.

**Why cut.** Closing it properly requires a **general target-addressing scheme** —
a path language that can name `checkpoint[1].target.candidates[id=dom_id_1]` and
`watchers[name=session_expired].detect.target`, plus rules for what happens when
the addressed node moves. That is a design in its own right, with its own
validation and its own failure modes, and it is larger than the multi-tenant demo
requires. Doing it badly (say, a second ad-hoc `checkpointIndex` patch op) would
be worse than not doing it: it multiplies patch ops per container and still
misses `watcher.recovery.target`.

`add_watcher` is a partial escape hatch — a tenant can *add* a correct watcher
even if they cannot amend the base one — which lowers the urgency further.

**What would change my mind.** A second tenant needing a different error-banner
id, which is the likeliest concrete trigger. At that point the right move is the
general addressing scheme, not another patch op. The signal to watch for is the
first request to fork an artifact rather than overlay it.

---

## 8. Schema v1.1 continued — Signal/SignalValue split, count_equals

### 8.1 The split removed the synthetic-id problem completely

`SignalValue` (family + payload) is what a surface perceives; `Signal`
(`SignalBase & SignalValue`) is what an artifact stores. `signalsMatch` compares
SignalValues only, so a candidate's `id`, `confidence`, `stability` and `note`
play no part in matching — which is precisely why perception never needs them.

Verified rather than asserted: `PlaywrightSurface` constructs no `id` field
anywhere (`grep "id:"` in the adapter returns only `domId`/`backendNodeId`), and
it could not if it tried, because `ObservedElement.signals` is `SignalValue[]`
and that type has nowhere to put one. `FakeSurface` lost its `synthetic` counter
entirely.

The split cost one thing worth naming: `sig()` and `sv()` are now separate test
builders, and 56 call sites had to move from one to the other. Cheap now, with a
single adapter; it would not have been after three.

### 8.2 count_equals

Additive. `count_at_least(1)` is satisfied by two lines exactly as well as by
one, so the checkpoint that exists to catch a double-submit was satisfied *by
the double-submit*. `create_draft_invoice` now uses `count_equals` in both its
checkpoint and step 5's postcondition. A regression test asserts the asymmetry
directly: with two rows present, `count_at_least(1)` passes and
`count_equals(1)` fails.

`Step.idempotent` closed the door that let retry duplicate a line; this closes
the door that let the duplicate go unnoticed. They are the same bug at two
different layers, and both needed shutting.

### 8.3 Policy: when additive-only starts applying

Recorded as decided: **the additive-only rule governs RELEASED schema versions.**
v1 has never been released — zero artifacts exist outside this repo's own
fixtures — so v1.1's required additions (`id`, `idempotent`, `onExhausted`) and
the `onFail` narrowing did not violate it. **The schema freezes at the first real
discovery run**; from that moment additive-only applies without exception. The
`schema` literal stays `"capability/v1"` deliberately: it names the released
line, and nothing has been released. This supersedes §3.2(b), which flagged the
conflict as unresolved.

---

## 9. Playwright adapter + the live fixture validation

### 9.1 The headline: a minority of hand-authored targets resolve

> **Number corrected, 2026-08-15.** This section was written as "6 of 27". On a
> freshly seeded database the same command prints **3/27**. The tool navigates
> to `.first()` invoice link on the list page, and a *validated* invoice's card
> carries a different element set than a *draft*'s — so the count moves with
> whatever the database happens to contain. The finding survives the variance
> and is the point; the specific number does not, and quoting it as though it
> were stable was wrong. The analysis below is unchanged.

Both fixtures were written blind from spike-ax notes. Resolved against the
running Dolibarr 23.0.3, using the adapter's declared weights:

| capability | target | page | result | score |
|---|---|---|---|---|
| get_customer_summary | step 1 action:fill | list.php | **resolved** | 0.902 |
| get_customer_summary | step 2 action:click | list.php | `no_candidates_matched` | — |
| get_customer_summary | step 3 action:click | card.php?socid=32 | `no_candidates_matched` | — |
| get_customer_summary | step 4 action:extract | card.php?socid=32 | `no_candidates_matched` | — |
| get_customer_summary | step 5 action:extract | card.php?socid=32 | `no_candidates_matched` | — |
| get_customer_summary | step 6 action:extract | card.php?socid=32 | `no_candidates_matched` | — |
| get_customer_summary | step 7 action:extract | card.php?socid=32 | `no_candidates_matched` | — |
| get_customer_summary | checkpoint[1] element_present | card.php?socid=32 | `no_candidates_matched` | — |
| get_customer_summary | watcher no_matching_third_party detect | card.php?socid=32 | `no_candidates_matched` | — |
| get_customer_summary | watcher permission_denied detect | card.php?socid=32 | `no_candidates_matched` | — |
| get_customer_summary | watcher transient_server_error detect | card.php?socid=32 | `no_candidates_matched` | — |
| create_draft_invoice | step 1 action:select | card.php?action=create | **resolved** | 0.95 |
| create_draft_invoice | step 2 action:click | card.php?action=create | **resolved** | 0.902 |
| create_draft_invoice | step 3 action:select | card.php?facid=460 | **resolved** | 0.92 |
| create_draft_invoice | step 4 action:fill | card.php?facid=460 | **resolved** | 0.93 |
| create_draft_invoice | step 5 action:click | card.php?facid=460 | **resolved** | 0.893 |
| create_draft_invoice | step 5 postcondition[1] count_equals | card.php?facid=460 | `no_candidates_matched` | — |
| create_draft_invoice | step 6 action:extract | card.php?facid=460 | `no_candidates_matched` | — |
| create_draft_invoice | step 7 action:extract | card.php?facid=460 | `no_candidates_matched` | — |
| create_draft_invoice | step 8 action:extract | card.php?facid=460 | `no_candidates_matched` | — |
| create_draft_invoice | step 9 action:extract | card.php?facid=460 | `below_min_confidence` | 0.39 |
| create_draft_invoice | step 10 action:extract | card.php?facid=460 | `no_candidates_matched` | — |
| create_draft_invoice | checkpoint[1] text_matches | card.php?facid=460 | `no_candidates_matched` | — |
| create_draft_invoice | checkpoint[2] count_equals | card.php?facid=460 | `no_candidates_matched` | — |
| create_draft_invoice | watcher reference_not_found detect | card.php?facid=460 | `no_candidates_matched` | — |
| create_draft_invoice | watcher permission_denied detect | card.php?facid=460 | `no_candidates_matched` | — |
| create_draft_invoice | watcher transient_server_error detect | card.php?facid=460 | `no_candidates_matched` | — |

**Nothing was rewritten to make it pass.** The failures are the deliverable.

### 9.2 What was fiction, and why

**Every `extract` target was fiction — 9 of 9.** `thirdpartyname`, `town`,
`customer_open_invoices_count`, `customer_outstanding_ht`, `invoiceref`,
`facid`, `invoicestatus`, `total_ht`, `linecount`. None exist. The page offers
nothing similar: `dom_id:"town"` → *(nothing similar on page)*,
`dom_id:"facid"` → *(nothing similar on page)*.

The root cause is a **generalisation error I made, and it is worth stating
precisely**: spike-ax measured that 0 of ~400 *interactive* elements had a
generated identifier, and every one was hand-written and server-rendered. I
generalised that to *all* elements. It does not hold. Dolibarr gives **form
controls** stable ids (`socid`, `search_idprod`, `qty`, `addline` — all of which
resolved, at 0.89–0.95) and gives **read-only display cells no id at all**. The
invoice reference, status badge, town and totals are plain `<td>` text. So the
fixtures' *action* targets are largely sound and their *extract* targets are
uniformly imaginary — a split that maps exactly onto interactive-vs-display, and
one no amount of re-reading spike-ax would have revealed, because spike-ax never
sampled display cells.

**`structural_path` never matched, 0 for 4.** Hand-authored paths cannot match
generated ones unless the same code writes both. The closest miss is instructive:

```
authored:  table#tablelines > tr.oddeven
actual:    table#tablelines > tbody > tr.pair:nth-of-type(2)
```

`table#tablelines` is real. The path is wrong on three independent counts —
missing `tbody`, class is `pair` not `oddeven`, and the generator appends
`:nth-of-type`. That last one is not a fixture bug but a **schema gap**: a
`count_*` assertion wants a path *pattern* matching many rows, while
`structural_path` is a single-element address. Counting rows is currently
inexpressible through this family, which is why both `count_equals` targets
failed. Naming it rather than fixing it — the fix is an addressing scheme, the
same one §7.2 deferred.

**All 6 watcher `detect` targets failed**, and this one is my fault twice over:
they were authored against *error states I never reproduced*. `errordiv`,
`list_empty_row`, `body > h1` are guesses at pages I never made Dolibarr render.
A watcher can only be authored from a page that was actually observed in that
state — which is an argument that discovery must deliberately *provoke* error
states, not just record happy paths.

**One near miss, and the resolver behaved correctly.** Step 9 (`totalHT`)
returned `below_min_confidence` at 0.39, not `no_candidates_matched`: the label
`"Amount (excl. tax)"` **does** exist on the page. Authored confidence 0.65 ×
label_proximity weight 0.6 = 0.39, against a `minConfidence` of 0.6. The right
handle was found and correctly refused as too weak — and under §2's triage this
escalates to a human rather than failing as drift, which is the correct call for
a target that is nearly right.

### 9.3 Family coverage on the live pages

Across 1,566 observed elements on four real pages:

| family | elements offering it | note |
|---|---|---|
| `structural_path` | 1566 (100%) | always obtainable, rarely useful — see above |
| `coordinates` | 1007 (64%) | the rest are not visible |
| `dom_id` | 725 (46%) | matches spike-ax's 45–51% almost exactly |
| `ax_role_name` | 460 (29%) | matches spike-ax's ~32% usable-name figure |
| `label_proximity` | 407 (26%) | |
| `dom_name` | 241 (15%) | |

**No family proved unobtainable**, so `SurfaceProfile.unobtainable` stays empty.
The live `ax_role_name` values reproduce the spike-ax finding directly — the
nearest offers for `link/aaa` came back as `"link/"`, `"link/Home"`, `"link/"`:
empty-named links, the Font Awesome private-use glyphs, still there.

### 9.4 Did the adapter/resolver seam hold?

**Yes, with nothing Playwright-shaped in the resolver.** `resolver.ts` imports
exactly two things, both type-only:

```ts
import type { Signal, SignalFamily, SignalStability, SignalValue, Target } from "./schema";
import type { FamilyWeights, ObservedElement, Observation } from "./ports";
```

The adapter declares `DOLIBARR_FAMILY_WEIGHTS` (dom_id 1.0, dom_name 0.95,
label_proximity 0.6, structural_path 0.5, ax_role_name 0.35, coordinates 0.15,
each justified with the spike-ax number); the resolver multiplies confidence ×
stability weight × family weight and knows nothing about where any of it came
from. `test/weighting.test.ts` proves the seam changes behaviour, not just
arithmetic: the same target and the same observation resolve to a *different
element* under neutral weights than under the adapter's.

One thing worth noting as a genuine judgement call: `label_proximity` (0.6)
outranks `ax_role_name` (0.35), which inverts the usual accessibility-first
intuition. That is not a preference — it is what spike-ax measured on this app,
where 16 of 23 form inputs have no accessible name but every one has a visible
label in the adjacent `<td>`.

**Two leaks I had to actively prevent**, both worth recording:

1. `page.evaluate` callbacks need DOM typings, and `lib` is per-project, so
   adding `"DOM"` would have let `src/domain` name `document`. Split into
   `tsconfig.json` (no DOM, `"types": []`) and `tsconfig.adapters.json`
   (`"lib": [..., "DOM"]`, `"types": ["node"]`). Verified: a `document.title`
   reference inside `src/domain` now fails typecheck. That is a second,
   independent guard — dependency-cruiser checks imports, this checks globals.
2. tsx sets esbuild's `keepNames`, which rewrites named inner functions to
   `__name(fn, "fn")` — a helper that does not exist in the page. The first live
   run died with `ReferenceError: __name is not defined`. The perception script
   is now a source string (`perceive-script.ts`), which also means the adapter's
   own TypeScript never gains DOM types either.

### 9.5 Adapter design notes

- **Capture is installed at context creation, and cannot be skipped.**
  `PlaywrightSurface.create()` builds the context, registers `exposeBinding` +
  `addInitScript`, and only then opens a page. The constructor is private, so
  there is no way to obtain a surface without capture. spike-handoff §3 proved a
  `page.evaluate` listener dies on navigation, so bolting this on when
  escalation fires would lose everything the human does after their first click.
- **`waitFor` never sleeps** — `waitForLoadState('load'|'networkidle')` or
  `locator.waitFor({state:'visible'})`, always with the caller's timeout.
- **The adapter reports, the resolver scores.** `perceive()` emits every family
  obtainable for an element, so a target keyed on `label_proximity` and one keyed
  on `dom_id` can both resolve against the same observation.
- **Handles are opaque.** A `data-ph` attribute stamped per perceive-generation;
  the domain passes it back and never parses it, so no CSS or AX node id leaks
  into the core.
- **AX names come from the real CDP tree**, not a JS approximation. Approximating
  would have flattered `ax_role_name` and quietly invalidated the weighting the
  whole adapter is built on.

### 9.6 What I would do with this

Not proposing to act now, but the validation points somewhere specific: the
fixtures should be **regenerated by discovery against the live app**, not
hand-corrected. Correcting 21 targets by hand would produce artifacts that pass
because I tuned them to, which is the same fiction one layer down. The useful
output of this exercise is that the *action* vocabulary is sound and the
*extract* and *watcher* vocabularies need a discovery run that visits display
pages and provokes error states.

---

## 10. Discovery runner, flow compiler, app profile, evidence

`npm run check` → lint + typecheck + **183 tests**. Both goals ran end to end
against live Dolibarr 23.0.3 and compiled to validated artifacts in `store/`.

### 10.1 Steps per goal, and where it got stuck

| Goal | Risk | Mode | Steps | Stop | Artifact |
|---|---|---|---|---|---|
| `get_customer_summary` (first, read-only) | read | unattended | 6 / 14 | `goal_met` | 6 steps, 11 signals, 0 integrity errors |
| `create_draft_invoice` | reversible_write | attended | 6 / 12 | `goal_met` | 6 steps, 13 signals, 0 integrity errors |

Both reached `goal_met`, but **only after four genuine dead ends**, each of which
was a real defect the loop surfaced rather than papered over:

1. **Clicked a `<td>` instead of the `<a>`.** The result-row find matched the
   cell, the click did nothing, the flow stayed on the list, and every
   card-gated step was skipped. Fixed by targeting the anchor.
2. **`select` on `#socid` returned `ok:false`.** Dolibarr renders a third party
   as `aaa (Customer, Prospect)`, so an exact-label match never lands. The
   adapter now falls back to the first option whose label *starts with* the
   requested value. **This is an ERP-shaped problem, not a Dolibarr one** —
   decorated option labels are the norm.
3. **The customer's registered name is not a discrete element.** On the customer
   card it is rendered inside the header block; the only elements whose text
   contains it are an unrelated menu entry and event-log rows.
4. **`town` is unreachable by the label heuristic.** The sibling-cell labeller
   works on the invoice card (a clean two-column table) and produces garbage on
   the customer card, where the address is a free-form block — it returned
   labels like `"1727"` (an event-log id) paired with a timestamp.

`name` and `town` stayed in the goal's requested outputs deliberately. The
compiler records *"Output `town` was requested by the goal but no extract step
ran for it; it is omitted from the contract rather than declared and never
produced."* An artifact that admits what it could not read is worth more than one
that quietly narrows its own contract.

**The most instructive loop was the one that did not happen.** The first run
reported `goal_met` on both goals while silently skipping every extract, because
the scripted planner treated "ran out of steps" as success. It now throws when
steps were skipped, and the runner records a `dead_end`. A planner that reports
success it did not achieve is the single most dangerous component in this system.

### 10.2 Which families the compiler chose for extract targets

Given that display cells carry no ids, this is the load-bearing question:

| | `get_customer_summary` | `create_draft_invoice` |
|---|---|---|
| **Extract-step families** | `label_proximity` 2, `structural_path` 2 | `label_proximity` 2, `structural_path` 3, `dom_id` 1 |
| All steps | `dom_name` 2, `structural_path` 5, `ax_role_name` 2, `label_proximity` 2 | `dom_id` 2, `dom_name` 2, `label_proximity` 3, `structural_path` 5, `ax_role_name` 1 |
| Stabilities | stable 6, positional 5 | stable 8, positional 5 |

**`label_proximity` carried every extract that a `dom_id` did not** — exactly the
inversion §9 predicted. The one `dom_id` on an extract is the invoice-ref header,
which happens to sit in an id-bearing container. Not one extract target uses
`ax_role_name`, and not one stored signal anywhere is `value_derived` — the
compiler drops those (§10.4).

This also required an adapter change to be possible at all: `td` was not in the
`ADDRESSABLE` selector, so **display cells were not merely unidentified, they
were not perceived**. Part of the §9 "every extract target was fiction" result
was that the runner could not have seen them even if the ids had existed.

### 10.3 Was any proposed action refused by policy?

**Yes — one, recorded in `evidence/policy-refusals.json`:**

```
create_draft_invoice, unattended, iteration 0, navigate
  policy: risk "reversible_write" requires approval === "approved"
          for unattended operation (is "draft")
```

This is not a unit test. The tool deliberately attempts the write goal unattended
before running it attended, and the chokepoint refuses at the first action. The
reasoning is worth stating: **a capability being discovered cannot be approved,
because it does not exist yet.** Discovery of a `reversible_write` is therefore
attended-only, and of an `irreversible`, impossible — which falls out of the
existing policy without a special case.

Discovery calls `checkDispatchAllowed` — the *same function* replay calls, now
extracted to `src/domain/chokepoint.ts` and imported by both. Having two guards
would mean having one guard, eventually.

### 10.4 Redaction: three leaks found by auditing the output, not by design

Grepping the emitted artifacts and evidence for live values found three, and each
is a different mechanism:

1. **`ax_role_name` payloads are live data.** The select2 case again: when the
   accessible name *is* the field's value, storing that signal bakes one tenant's
   customer name into an artifact meant to be shared across tenants. Now dropped
   at compile time — worthless for targeting *and* a data leak, either reason
   sufficient.
2. **A "label" can be a data cell.** On a list row the sibling-cell heuristic
   reads the row's own name as the "label". Same test, same fix.
3. **A page title carries a record reference.** Dolibarr titles an invoice card
   `(PROV466) - Card`. `title` was in `AMBIENT_KEY_ALLOWLIST` — it *looks* like
   metadata. Removed.

That is the third time in this project that a key reading as metadata turned out
to carry content, after the `DOLSESSID_<hash>` cookie name and the signal
payloads above. **The lesson is not "allowlist" — we had one. It is that an
allowlist has to be re-audited against real output, because the failure mode is
always a key nobody thought of as content.**

One fix needed the spike-ax finding directly: the accessible name came back as
`"\uf1ad aaa"` — a Font Awesome private-use glyph prefixing the value — so a
naive equality test missed it and stored the data. `normaliseRendered()` strips
the PUA range before comparing. Final audit: `aaa`, `CU2212…`, `PROV4…`,
`Gutenberg`, `Due Upon Receipt`, and the admin password are all absent from every
file under `evidence/` and `store/`.

### 10.5 Manifest as produced vs as manifested

`evidence/MANIFEST.md` was written **before** the runner. All 19 manifested files
are produced — 7 per goal, 3 cross-cutting, 2 artifacts — verified by a script
that reads the manifest's list rather than the directory.

The one gap is the one the manifest itself declared in §4: **`ANTHROPIC_API_KEY`
is not set in this environment.** `AnthropicPlanner` is built, typechecked, and
wired to the Planner port using `claude-opus-5` with `output_config.format`
constraining output to the proposal schema, but it has never made a request.
Discovery ran on `ScriptedPlanner` over the same port.

What that does and does not compromise:

- **Genuinely exercised:** the loop, the zod boundary, the chokepoint, all four
  stopping conditions, the transcript, the compiler, the evidence, and every
  finding in §10.1–§10.4. Those came from a real browser driving a real ERP.
- **Not exercised:** whether a model picks sensible handles. The scripted planner
  names elements by *predicate* over observed signals and resolves against the
  live page, so it fails the same way a hallucinated handle does — but it does
  not have a model's judgement or its failure modes.
- `Provenance.model` records `scripted:<goal>` verbatim. It never claims a model
  string that did not run.

Re-run with a key: `ANTHROPIC_API_KEY=sk-… PLANNER=anthropic npx tsx tools/discover.ts`

### 10.6 The app profile

`profiles/dolibarr.json` — five product-level watchers, injected into every
artifact by the compiler. `Capability.watchers` is unchanged; by the time an
artifact exists the injected watchers are ordinary watchers and replay cannot
tell them apart.

The reason this belongs at product level is not only duplicated effort. Two
capabilities discovered on different days end up with differently-worded
detectors for the same condition, and a fix to one never reaches the other.

Three of the five were authored from **live observation**, and one corrects the
hand-authored fixture outright:

- **`session_expired` detects the login FORM, not the URL.** Dolibarr does not
  change the URL when a session lapses — a request to `/societe/list.php` while
  logged out still shows that URL and silently renders the login form. The
  fixture's `path_matches "index.php?mainmenu=login"` would never have fired.
- **`no_matching_record`** was authored by filtering the list to a nonsense name
  and observing the empty-state row. It is the weakest watcher in the profile
  (positional path, no id) and the first that will break.
- **`transient_server_error`** forced an adapter change: a 5xx page is served by
  Apache, carries no Dolibarr chrome and no ids, so `body` had to be added to the
  `ADDRESSABLE` selector for the watcher to be evaluable at all.
- **`permission_denied`** is the one I could not provoke without changing
  permissions, so it is authored from knowledge and **unvalidated**. Flagged here
  rather than presented as observed.

A compiler bug fell out of this, caught by a test: injected watchers emit
`PERMISSION_DENIED`, and a goal that never mentions it produced an artifact whose
contract omitted it — `UNDECLARED_OUTCOME`. The contract now declares the union
of what the injected watchers can emit, with descriptions authored once on the
profile.

**Deliberately not built: a first-class `profileRef` on `Capability`.** Injection
copies the watchers at compile time, so a profile fix does not reach artifacts
already compiled — they must be recompiled. A schema reference resolved at replay
time would fix that, and would also make "which watchers are product-level" a
property of the artifact rather than of the compile report. It is a v2 item: it
changes the replay path (the executor would need the Store to resolve a profile),
and this task was explicitly a vertical slice.

### 10.7 New friction

- **`navigate.path` cannot be parameterised.** `Action.navigate` takes a plain
  `string`, not a `ValueRef`, so a flow whose URL depends on an input is
  inexpressible. Discovery worked around it by filling a form field instead, but
  a capability that must go straight to `/card.php?id=<input>` cannot be
  compiled. This is the same shape as the `count_*`-needs-a-path-pattern gap
  from §3.
- **The compiler's family priors and the adapter's family weights are separate
  tables that both encode spike-ax.** That is defensible — one is "how much to
  trust this when storing", the other "how much it is worth when resolving" —
  but they can drift, and nothing checks that they stay ordered the same way.
- **`decideIdempotence` needed the capability's risk, which I did not anticipate.**
  A `read` capability cannot commit, so opening a record from a list is not
  creation — but the URL-identity rule flagged it as such, because navigating to
  a card adds `socid=`. Caught by reading the compiler's own output. The rule is
  now risk-aware, and `get_customer_summary` correctly has zero non-idempotent
  steps while `create_draft_invoice` has exactly one: the submit, identified from
  its server-rendered name `save`.

---

## 11. Outbound redaction and cost accounting

`npm run check` → lint + typecheck + **198 tests**.

### 11.1 Outbound redaction was a hole. It is now closed.

**It was not applied at all.** `AnthropicPlanner` imported nothing from
`redaction.ts`; its `summarise()` copied `axName`, `label`, and element `text`
straight out of the observation, and the page title went out in the prompt
header. Every one of the three leak classes already found by inspection would
have ridden out on the first request — and unlike the evidence path, nothing
downstream would ever have shown it, because an outbound payload leaves no
artifact behind.

That asymmetry is the reason this was worth auditing separately: capture-time
redaction protects what we *keep*, and does nothing about what we *send*. The
observation never passes through an evidence event, so a reviewer checking
`redaction-report.json` would have seen a clean run.

`redactObservationForPlanner` now sits in the domain (shared, testable, no SDK)
and is applied in `buildRequest` before anything else touches the observation.
`OutboundPolicy` is a **required** constructor argument with no default —
defaulting would hand the permissive behaviour to whoever forgot to think about
disclosure, and on this path that is a page of customer records leaving the
building.

All three classes verified against the real request body:

| Leak class | Before | After |
|---|---|---|
| `ax_role_name` payload is the field's current value (select2) | sent raw | name redacted, `role` kept — role is schema |
| a "label" that is a data cell on a list row | sent raw | data-cell test (label == element's own text) → redacted |
| page title carrying a record ref, `(PROV466) - Card` | sent raw in the prompt header | redacted |

The tests assert on `buildRequest(...)` — the actual object handed to the SDK,
not a helper — so they prove what would cross the boundary. No key, no network.

**The rule, and what it costs.** A rendered string is content unless something
proves it is schema, and exactly three proofs are accepted: it is a
server-authored identifier (`dom_id`, `dom_name`, `structural_path`); it is a
label that differs from the element's own text; or it echoes a value the *caller
already supplied*. Handing the caller's own input back to a planner acting on
their behalf is not a disclosure — a `restricted` input is never echoable
regardless, and that is tested.

The consequence is real and worth stating rather than hiding: **on a list of
thirty customers the planner now sees one — the one the caller named.** Every
other row reads `[redacted-rendered-content]`. That is a genuine capability cost.
It also means a planner cannot pick a record it was never given, which on
reflection is the correct behaviour rather than a regression.

One fix reused a spike-ax finding directly: the caller's own value came back as
`" aaa"` — a Font Awesome private-use glyph prefixing the text — so a naive
comparison would have redacted the one value that was safe to echo, blinding the
planner. `normaliseRendered()` strips the PUA range on both sides of every
comparison.

### 11.2 METADATA IS CONTENT UNTIL PROVEN OTHERWISE

Three times now, a key that reads as metadata turned out to carry record content:

1. `DOLSESSID_<40-hex per-install hash>` — a cookie **name** that fingerprints the
   installation (spike-handoff §7).
2. Signal **payloads** — an `ax_role_name` whose name is the field's value, and a
   `label_proximity` whose "label" is a list row's own data (§10.4).
3. A page **title** — `(PROV466) - Card` — which sat in `AMBIENT_KEY_ALLOWLIST`
   precisely because a title reads as chrome (§10.4).

Each was found by inspecting real output, never by reasoning about the design in
advance. That is the one-line argument for allowlist over denylist: a denylist
can only exclude what someone already thought of as content, and in all three
cases nobody had. An allowlist fails closed on the category nobody anticipated —
and it still has to be re-audited against real output, because the failure mode
is always a key that looks like metadata.

#### 11.2.1 The four instances, and what they have in common

Recorded as a running list because each one arrived from a direction the
previous one did not cover, and the pattern is the useful part.

| # | What looked like metadata | Why it was content |
|---|---|---|
| 1 | `ax_role_name.name` | select2 names a combobox by its CURRENT VALUE, so the "role and name" pair carries the customer's name |
| 2 | `label_proximity.labelText` on a list row | the sibling-cell heuristic reads the first cell, which in a LIST is data, not a label |
| 3 | the page `<title>` | Dolibarr titles an invoice card `(PROV466) - Card` — the record reference is in the window title |
| 4 | **the recorded URL** | `/societe/card.php?socid=32` — the path is a screen, the query value is a primary key |

The fourth is the one that got furthest before being caught, and the reason is
instructive: a URL is **mixed**. Instances 1–3 were fields that turned out to be
content; a URL is a field that is *partly* schema and partly content in the same
string, so no per-field allowlist decision could ever have been right for it.

`redactUrl()` splits it on the same proof the signal rules use:

- the **path** (`/societe/card.php`) is schema — a developer wrote it in PHP, it
  identifies a screen rather than a record, and it is identical for every tenant;
- a **parameter name** (`socid`) is schema, for exactly the reason `dom_name` is:
  server-authored, hand-written, tenant-independent;
- a **parameter value** is content. Always.

That last line is the design. The tempting version keeps values that look
structural (`action=create`, `limit=1`) and redacts ones that look like keys
(`socid=32`) — which is a denylist wearing a heuristic's clothes, and it fails
the first time an application names a record `create`. Redacting every value
costs `action=create` in the transcript and buys a rule with no edge cases. A
reader still sees `card.php?action=[…]&socid=[…]`, which is enough to follow the
flow.

The same change went into the compiler's `urlPattern()`, which built
postcondition patterns and had been parameterising `facid|socid|id` — a denylist
of three names that happened to cover the two flows we had. A filtered-list URL
carrying `search_nom=aaa` would have baked the caller's own search term into a
shared artifact, and no name-based list would have caught it.

### 11.3 Cost accounting

`src/domain/cost.ts` is the only place rates appear, marked
`⚠️ POINT-IN-TIME FIGURES — captured 2026-08-14`, with `RATE_TABLE_CAPTURED_AT`
emitted into every `cost.json` so a stale figure is visible in the evidence
rather than inferred. Claude Opus 5 at $5/$25 per MTok; cache write 1.25x input,
cache read 0.1x.

Two deliberate choices:

- **An unknown model prices as `null`, never as zero.** `rateKnown: false` and a
  null total. A model missing from the table is an unpriced run, not a free one,
  and silently reporting `$0.00` would corrupt exactly the comparison this file
  exists to make.
- **Replay records the same fields, always, in the same shape** — including on
  runs where no model was involved. Replay's zero is *structural*:
  `.dependency-cruiser.cjs` forbids `src/domain/replay/**` from importing the
  Planner port, so a replay run cannot reach a model even by mistake. The zeros
  are a consequence of the build, which is what makes them worth recording beside
  discovery's real numbers rather than asserting in prose.

`evidence/MANIFEST.md` was amended to add `cost.json`, and the amendment is
recorded in the manifest itself rather than back-dated. A manifest that silently
grows to match the output is not a manifest.

### 11.4 Part C — was blocked, now unblocked and run

> **Superseded.** This section originally recorded Part C as blocked on
> credentials. It is no longer blocked: the key was supplied, the live run
> executed twice, and §12 records what it did. The original text is kept below
> because the *reason* it was blocked turned out to be a real finding.

`ANTHROPIC_API_KEY` was not reachable from this session's shell. Checked without
printing any value: no `ANTHROPIC_*` environment variables, no `ant` CLI, no
OAuth profile under `~/.config/anthropic`.

The cause was worth writing down. The key was exported from `~/.zshrc`, and
`~/.zshrc` is **only read by interactive zsh**. Every shell this harness spawns
is non-interactive, so the export was invisible to it while being perfectly
visible to a human in a terminal — an environment difference that looks like a
missing key and is not one. Fixed by moving the export hook to `~/.zshenv`,
which zsh reads for *every* invocation, and verified with a one-token live call
rather than by inspecting the variable.

The key itself lives in `~/.anthropic-env`, mode 600, outside the repository. It
is not in `.env`, not in any file under `~/interface-takehome`, and does not
appear in any evidence artifact — re-verified by grep in §12.5.

`.gitignore` covers `.env`, `.env.*`, `*.key`, and `*.pem`.

Everything Part C needs is built and tested: the planner is pinned to
`claude-opus-5`, records `anthropic:claude-opus-5` into `Provenance.model`,
accumulates real token usage into `cost.json`, and sends only the redacted
observation. The independent checkpoint guard — the runner's own stopping
conditions and the compiler's record of which outputs were actually produced —
is unchanged and does not consult the planner's `done` claim when deciding what
went into the contract.

---

## 12. The live LLM discovery run

Two runs happened. The first died on a harness bug; the second completed the
loop and **neither goal reached `goal_met`**. Both are recorded, because the
second one's failure is the more informative of the two.

### 12.1 Run 1 — truncation. A harness bug, fixed.

Both goals died identically at `stop_reason: "max_tokens"`, surfacing as
"planner returned no text block". `max_tokens` was 4096.

The diagnosis came out of `cost.json`, which is the first time the cost
accounting paid for itself as a debugging tool rather than as a reporting one:
measured output averaged **1059 tokens/request** on `get_customer_summary` and
**1515 tokens/request** on `create_draft_invoice`, against a visible structured
action that is well under 200 tokens. On Claude Opus 5 adaptive thinking is ON
BY DEFAULT and `max_tokens` caps thinking + visible text **together**, so ~85%
of the budget was going to thinking and on the deepest step it consumed the
entire ceiling before the model reached the answer.

Three changes, all in the harness, none in the goals, the loop or the prompt:

- `max_tokens` 4096 → **16,000**.
- A typed `PlannerTruncatedError` thrown *before* the text-block check, carrying
  the budget it blew and the model name.
- A distinct `planner_truncated` stop reason in the runner.

The third one is the point. **A truncation is not a dead end.** Recording it as
one would say "the model could not find a way forward on this application" when
what actually happened was "the harness hung up on the model mid-sentence" — a
false negative about the *app*, produced by a bug in *my* code, written into an
artifact that a human would later read as evidence about Dolibarr. Two
regression tests pin it.

**I deliberately did not disable thinking to fit the budget.** With thinking off
this model is documented to leak `<thinking>` tags into the visible response,
which would corrupt exactly the JSON this planner has to parse. The fix for
"not enough room" is room.

### 12.2 Run 2 — dropping to `effort: "medium"`

Rationale, recorded before the run rather than after it:

> Measured token distribution showed **~85% of output tokens went to thinking
> while the visible structured action stayed under 200 tokens.** Per-turn action
> selection from a perceived element list is not a reasoning-intensive task; the
> judgement in this system lives in the artifact schema and the compiler, not in
> the planner's per-step choice. Medium is also the more defensible production
> setting.
>
> `max_tokens` stays at **16,000** — that is headroom, not an ask, and **it is
> what makes the truncation guard a guard rather than a limit.** A guard that
> fires in normal operation is a limit wearing a guard's clothes; this one
> should now only ever fire when something has genuinely gone wrong.

Measured effect — output tokens per request, `high` → `medium`:

| Goal | run 1 (`high`) | run 2 (`medium`) | change |
|---|---|---|---|
| `get_customer_summary` | 1059 /req | **471 /req** | −56% |
| `create_draft_invoice` | 1515 /req | **664 /req** | −56% |

A clean 56% cut on both goals, and **zero truncations** — the guard did not fire
once. Per-request cost fell from $0.0840 to $0.0701 and from $0.0971 to $0.0759.
Total spend went *up* ($1.13 → $1.30) purely because the run survived longer and
therefore made more requests; that is the fix working, not the fix failing.

### 12.3 What actually happened — and the real bottleneck

| | `get_customer_summary` | `create_draft_invoice` |
|---|---|---|
| risk / mode | read / unattended | reversible_write / attended |
| steps dispatched | 12 (max 14) | 6 (max 12) |
| stop | **`timeout`** @12, 120,000ms | **`timeout`** @6, 120,000ms |
| requests | 12 | 6 |
| tokens in / out | 139,905 / 5,657 | 71,207 / 3,985 |
| USD | **$0.8409** | **$0.4557** |
| extracts run | **0** | **0** |
| outputs in contract | **0 of 4 requested** | **0 of 3 requested** |
| proposals rejected by zod | 0 | 0 |
| artifact | zod VALID, 0 integrity errors | zod VALID, 0 integrity errors |

Neither goal reached `goal_met`, and per the brief I stopped rather than tuning
until one did.

**The bottleneck is `maxElements: 120` in my own adapter, not the model.** The
planner says so itself, in its own rationales, unprompted:

- *"The list page's search fields are **beyond the 120 shown elements**"*
- *"Hiding the top/left menus should remove the ~120 menu elements so the list
  page's name search field becomes visible in the observation"*
- *"The invoice creation form fields (customer selector, dates) are **beyond the
  120 shown elements**"*

Observed element counts per turn were **169–501**. Every single observation in
both runs was truncated, and `summarise()` slices the *first* 120 in DOM order —
which on Dolibarr is the top and left navigation menus. The planner was
systematically shown the chrome and denied the form.

It then did something genuinely competent with that: it independently discovered
`dol_hide_topmenu=1&dol_hide_leftmenu=1` to drop the page to 169 elements, got
the search field into the window, and filled it correctly. Later it found
`optioncss=print` as a menu-free layout. Both are real Dolibarr URL parameters
it was never told about.

And then it lost, to a mechanism worth naming precisely: **hiding the menus is a
GET navigation, and the search filter is POST state, so every attempt to make
the result row visible discarded the filter that produced it.** Steps 5→11 are
that loop three times — navigate menu-free (filter lost), re-fill, submit (menus
return, row invisible), navigate menu-free again. The model was not confused; it
was trapped between two constraints, one of which I imposed.

`create_draft_invoice` failed the same way from the other side: three `waitFor`s
trying to "advance the element window" — an operation the port does not offer,
because I never gave the planner any way to page through a truncated
observation. It correctly selected the customer at step 4 (a real
`select` on `#socid`, the one substantive action of that run) and then stalled
again looking for the Create button.

**This is a harness limitation and I am recording it as one rather than raising
the cap and re-running until the numbers look better.** The honest fix is not a
bigger number — 501 elements of Dolibarr nav is not a better prompt than 120. It
is either observation paging as a first-class port operation, or perceiving
relevance-ranked elements instead of DOM-ordered ones. Both are design work, not
a constant.

### 12.4 Which signal families the compiler chose for extract targets

**None, on this run — there were no extract steps to choose for.** Recording the
absence rather than substituting the scripted run's answer, which would be
reporting a different experiment's result.

The compiler handled the shortfall the way it was built to: all seven requested
outputs were **omitted from the contract, with a note each**, e.g.
*"Output `customerCode` was requested by the goal but no extract step ran for
it. It is omitted from the contract rather than declared and never produced."*
Both artifacts declare zero outputs and pass integrity with zero errors — a
capability that promises nothing is honest; one that declares four outputs it
never reads is a lie that replay would discover in production.

The planner *did* claim progress along the way. The independent checkpoint —
"did an extract actually run and bind a value" — is what kept those claims out
of the contract, and it never consults the planner's own `done` flag. On this
run it was load-bearing.

For the families the compiler chose on the 18 + 12 signals it *did* mint (all
for click/fill/select/waitFor targets): `dom_id` @ 0.95 stable and `dom_name` @
0.95 stable where present, `label_proximity` and `structural_path` @ 0.55
positional as fallbacks, `coordinates` dropped every time.

### 12.5 Evidence — produced vs manifested

All 20 manifested files were produced, none extra:

- per goal ×2: `transcript.json`, `proposals.jsonl`, `steps.md`, `stop.json`,
  `redaction-report.json`, `cost.json`, `compile-report.md`,
  `signal-provenance.json`
- cross-cutting: `app-profile-injection.json`, `policy-refusals.json`,
  `run-summary.md`, `MANIFEST.md`
- `store/dolibarr.get_customer_summary.v1.json`,
  `store/dolibarr.create_draft_invoice.v1.json`

`MANIFEST.md` §4 previously said the key was unavailable and the run was driven
by `ScriptedPlanner`. That is now stale and has been rewritten in place — the
manifest's job is to be accurate about what shipped, and this is the one edit
where updating beats appending.

`policy-refusals.json` is **not empty**, which matters. The write goal was
probed unattended first and refused at iteration 0:

> `risk "reversible_write" requires approval === "approved" for unattended
> operation (is "draft")`

A capability being discovered is by definition a draft, so unattended discovery
of a write is structurally impossible — and that is a recorded refusal on a live
run, not a unit test.

Redaction re-audit on the fresh output — `PROV`, `CU2212`, `Euros`, `crabe`,
`adminpass`, `sk-ant`, `DOLSESSID` all **clean**, and the caller's own value
`aaa` does not appear either (it is echoable *outbound*, but never *stored*).
Model-authored rationales are now in evidence and are a new leak surface — the
model could name a record in its own reasoning text. It did not here, but I would
not call that a control.

### 12.6 One real defect the audit found

`store/dolibarr.get_customer_summary.v1.json` carries three target candidates
whose `ax_role_name.name` is `""` — the Font Awesome magnifying-glass
private-use glyph on the search button. Exactly the spike-ax finding (194/109
nodes named by PUA glyphs), now inside a shipped artifact.

`normaliseRendered()` strips PUA, but `compileFlow.ts` only calls it for the
*comparison* inside the drop heuristics (lines 140–156) — the signal payload is
stored verbatim. So a replay-time locator can be keyed on an unrenderable
codepoint, and any review UI shows mojibake.

Not fixed here: fixing it means re-running discovery to regenerate the artifact,
and the brief says stop and report rather than keep re-running. It is a one-line
change at the mint site in `compileFlow.ts`, and it should also drop the signal
entirely rather than normalise it — a name that is *only* a PUA glyph carries no
identity, so it should be refused like `coordinates` is, not cleaned up.

---

## 13. Perception is a summarisation problem, not a dump

This is the design change §12 was pointing at, written up as a principle because
the bug was a principle-level bug rather than a wrong constant.

### 13.1 What the adapter was actually doing

`perceive()` collected every element matching an addressable selector, in DOM
order, and handed the list on. Somewhere downstream a consumer with a context
budget took the first N. Nobody chose which N — DOM order chose, and DOM order
on a web application means *the markup the designer put at the top of the file*,
which is the masthead and the nav.

Measured on Dolibarr 23.0.3, and the number is almost too neat:

| region | addressable elements |
|---|---|
| `<header id="id-top">` on `/societe/list.php` | **120** |
| `<header id="id-top">` on `/compta/facture/card.php?action=create` | **120** |
| planner's cap | **120** |

The planner's entire observation budget was the header. Not mostly — exactly.
On both pages. It never saw a form control on either.

### 13.2 The model was solving our problem through the application

The strongest evidence that perception was under-serving the planner is not in
any metric, it is in the planner's own rationales:

> *"Hiding the top/left menus should remove the ~120 menu elements so the list
> page's name search field becomes visible in the observation."*

It found `dol_hide_topmenu=1&dol_hide_leftmenu=1`, and later `optioncss=print`,
both real Dolibarr URL parameters it was never told about, and used them to make
the *application* render fewer menus so that *our* truncation would stop cutting
off the form.

That is a model doing our job for us, badly, from the wrong side of the wall —
and paying for it: hiding the menus is a GET navigation while the search filter
is POST state, so every attempt cost it the filter it had just set. Steps 5→11
of run 2 are that trade made three times.

When a capable agent starts routing around your abstraction, the abstraction is
the bug. Raising the cap would not have fixed it. 501 elements of navigation
chrome is not a better prompt than 120 elements of navigation chrome; it is the
same mistake with a larger bill.

### 13.3 The fix, in two deterministic steps

**Step 1 — chrome exclusion, structurally, before any cap can apply.**
`rank.ts` → `CHROME_REGIONS`, applied page-side via `closest()` so an entire nav
subtree leaves at once and no element is judged on its own appearance.

The principle is general, not a Dolibarr hack. Every enterprise UI has furniture
that exists to move you *between* capabilities rather than to perform one — a
masthead, a nav rail, a footer, a toolbar — and a capability's steps act on the
content region. The same split exists on a legacy frameset (the menu frame) and
in a desktop window (the menu bar, the status bar); an adapter for either draws
the same line in its own vocabulary. So the list is written in **ARIA landmarks
and HTML sectioning elements** — the vocabulary the platform already defines for
exactly this question — and not in class names.

Two things are deliberately *not* excluded, and both are load-bearing:

- **`[aria-hidden="true"]`.** It reads like "inert, skip it". On this application
  it is a trap: select2 sets `aria-hidden` on the native `<select>` it replaces,
  and the native `<select>` is exactly what automation must drive — it is why
  `PlaywrightSurface#select` passes `force: true`. Measured: adding this rule
  removed `#socid`, the customer selector, which is the one control the invoice
  goal cannot proceed without. **`aria-hidden` means "not for assistive
  technology", not "not for automation", and on a widget-heavy ERP those differ.**
  A test pins the absence so nobody re-adds it as an obvious improvement.
- **`[role="search"]`.** A search form is content. On a list page it is usually
  the first thing a capability touches.

**Step 2 — rank what remains by likely actionability.** Deterministic, total,
no model involved. The question the tiers answer is "if the observation must be
truncated, what would a human automating this app want to still be looking at?"

| tier | what | why here |
|---|---|---|
| 0 | `body` | On a bare 5xx page it is the *only* addressable element, and the profile's `transient_server_error` watcher reads it. One element, kept unconditionally. |
| 1 | select, textarea, text-ish input | The fields a capability fills. |
| 2 | button, submit-ish input, `[role=button]` | The control that commits. |
| 3 | link inside a table row | On a list page, how a record is opened. |
| 4 | checkbox, radio | Real controls, but there is one per row — 57 of them on the list page. They flood the budget while rarely being the target. |
| 5 | `<td>` the label heuristic could name | Where `extract` reads from. |
| 6 | anonymous `<td>`/`<tr>` | |
| 7 | link outside a table | |
| 8 | everything else, incl. hidden inputs | Form state, not something to act on. |

Ties break on **server-authored identity before DOM order**: spike-ax measured
0 of ~400 interactive elements carrying a generated or positional id on this
product, so an `id` or `name` present was hand-written by a developer. That is
the cheapest available proxy for *"someone expected this to be automated"*.

`rank.ts` is pure and DOM-free on purpose. The classification is the part worth
testing and it cannot be tested inside a `page.evaluate` source string; 16 tests
pin the ordering, including the checkbox demotion and the `aria-hidden`
exclusion-of-the-exclusion.

**Ranking does not truncate.** The cap stays with the consumer that has the
context budget. Perception's job is to make the first N the right N, not to
decide what N is.

### 13.4 The cap is still exceeded, and that is reported, not hidden

Chrome exclusion removes ~130 elements. It does not get either page under 120,
and `evidence/perception-report.json` says so per URL with an explicit
`stillExceedsCap` flag. Numbers in §14.

The reason to record it rather than raise the cap: a record card legitimately
*has* more than 120 addressable cells, and the honest next step is either
observation paging as a first-class port operation or relevance-ranked
perception with a query, not a bigger constant. Ranking buys the goals what they
need today; it does not make the underlying limit go away, and an artifact that
implied otherwise would be the more expensive mistake.

### 13.5 Two other changes in the same pass

**Wall-clock timeout 120s → 600s.** Both goals in run 2 stopped on `timeout`,
not `max_steps`, so the step budget — the bound that actually expresses "this
capability should be reachable in N actions" — was never the thing that fired. A
wall-clock bound that pre-empts the step bound measures the network and the
model's latency, not the application. 600s is a hang backstop, not a budget.

**A private-use glyph is now REFUSED at mint time, like coordinates.**
`` (the Font Awesome magnifier on Dolibarr's search button) had reached a
shipped artifact as a target candidate. It is not a weak identifier; it is not an
identifier. Every icon button on the page draws from the same small glyph set so
it cannot discriminate, and it dies on any icon-library change — a routine
upgrade. Refused rather than normalised: stripping the glyph leaves `""`, and
storing an empty accessible name as evidence is worse than storing no signal.
The element keeps its other signals, so refusing one candidate never costs the
target.

---

## 14. Run 3 — perception fixed. One goal met, one new harness bug.

Same goals, same loop, same prompt, same `effort: "medium"`, same `max_tokens`.
The only changes are the ones in §13.

### 14.1 Element counts, before and after

`evidence/perception-report.json`, per URL actually observed:

| page | addressable | excluded as chrome | kept | still over the 120 cap? |
|---|---|---|---|---|
| `/index.php` (home) | 374 | 120 | 254 | **yes** |
| `/societe/list.php` | 501 | 120 | 381 | **yes** |
| `/societe/card.php?socid=…` | 445 | 120 | 325 | **yes** |
| `/compta/facture/card.php?action=create` | 288 | 120 | 168 | **yes** |
| `/compta/facture/card.php` (saved) | 304 | 120 | 184 | **yes** |

**Exactly 120 elements excluded on every page**, which is the header measured in
§13.1 doing precisely what it did before — the difference is that it is now
being removed rather than being the entire observation.

**The content region still exceeds the cap on all five pages, and that is stated
rather than fixed by raising the cap.** Saying so is the point of the file. What
changed is not the count, it is the *order*: with ranking, the 120 the planner
sees are 1 body + 20 input controls + 5 commit controls + 49 row links on the
list page, instead of 120 menu items.

Verified against the two goals' actual needs before implementing, not after:
`search_nom`, `button_search_x`, the first result-row link, `#socid`, `save`, and
the `Customer Code` / `Currency` / `Type` / `Invoice date` label cells are all in
the top 120 of their page. Measured, on the live app, with the ranking applied.

### 14.2 What the goals did

| | `get_customer_summary` | `create_draft_invoice` |
|---|---|---|
| stop | **`goal_met`** @7 | **`dead_end`** @2 |
| steps | **7** (max 14) — was 12 | **2** (max 12) — was 6 |
| extracts run | **3** — was 0 | 0 (died before the first) |
| requests | 8 | 3 |
| tokens in / out | 112,130 / 978 | 35,823 / 429 |
| **USD** | **$0.5851** | **$0.1898** |
| artifact | zod VALID, **2 integrity errors** | zod VALID, 0 integrity errors |

Run-over-run, output tokens per request:

| goal | run 1 (`high`, dumped) | run 2 (`medium`, dumped) | run 3 (`medium`, ranked) |
|---|---|---|---|
| `get_customer_summary` | 1059 | 471 | **122** |
| `create_draft_invoice` | 1515 | 664 | **143** |

A further **−74%** on top of the effort change, and it is not a token trick:
in runs 1–2 the planner was spending its reasoning on *how to escape the
observation window*. Given a usable observation it stops thinking about the
harness and starts thinking about the application. Total run cost fell from
$1.2966 to **$0.7749** while one goal went from thrashing to complete.

`get_customer_summary` now reads: open the list → fill the name filter → submit →
open the matching card → extract. Four actions and three reads, no menu-hiding,
no `optioncss=print`, no lost filter. The behaviour that looked like a model
limitation in run 2 was a perception limitation the whole time.

### 14.3 `create_draft_invoice` — a THIRD harness bug, and a nastier one

It is not a perception failure. Perception worked: the planner selected the
customer at step 0 and clicked save at step 1, and Dolibarr created the draft
(`facid=470` — real state, and a real PROV number now exists). Two steps, where
run 2 spent six and never got there.

It died proposing the extract:

> `dead_end @2 — planner failed: planner output failed validation: action.coerce: Required`

**The model did nothing wrong.** The two contracts disagree with each other:

| contract | `coerce` on an extract |
|---|---|
| `PROPOSAL_JSON_SCHEMA` — the JSON Schema handed to the model | `required: ["kind"]` — **optional** |
| `ProposalWireZ` → `ActionZ` — the zod validator that judges the answer | **required** |

The model emitted a proposal that conformed exactly to the schema it was given,
and the validator rejected it for omitting a field that schema never asked for.
Goal 1 survived only because the model happened to include `coerce` on all three
of its extracts; this is a latent bug that fires on a coin flip.

This is the same species as the truncation bug in §12.1 and it is worth naming
as a species: **a harness defect that presents in the evidence as a model
failure.** `dead_end` reads as "the model could find no way forward on this
application". What actually happened is that we asked a question in one language
and marked the answer in another. Left uncorrected, this artifact would be
evidence about Dolibarr when it is evidence about me.

The fix is to derive `PROPOSAL_JSON_SCHEMA` from the zod mirror rather than
hand-maintaining a second copy — the same drift guard `schema.zod.ts` already has
against `schema.ts`, applied one layer out. **Not done here**: the brief for this
pass says stop and report on a goal that does not complete rather than push
through, and a second live run to prove a schema change is exactly the pushing
through it rules out.

**Housekeeping note:** the aborted run left a real draft invoice
(`facid=470`) in Dolibarr. Draft, not validated, so nothing is posted to
accounting — but it is real state created by a run that did not finish, which is
what `reversible_write` means in practice.

### 14.4 Signal families the compiler chose for extract targets

Now there is an answer, because three extracts actually ran:

| step | into | candidates |
|---|---|---|
| 4 | `customerCode` | `label_proximity` 0.65 **stable** (`"Customer Code"`) + `structural_path` 0.55 positional |
| 5 | `vatId` | `label_proximity` 0.65 **stable** (`"VAT ID"`) + `structural_path` 0.55 positional |
| 6 | `profId1Siren` | `label_proximity` 0.65 **stable** (`"Prof Id 1 (SIREN)"`) + `structural_path` 0.55 positional |

`minConfidence` 0.39 on each, no consensus requirement (two families, but the
positional one is not independent enough to demand agreement from).

**`label_proximity` is the primary signal for every extract, and the AX tree
contributed nothing.** On step 4 an `ax_role_name` *was* observed and was dropped
as `value_derived` — the accessible name was the cell's own value. That is
spike-ax's conclusion arriving intact at the far end of the pipeline: the
sibling-cell label heuristic beats the accessibility tree on this product, and
the compiler independently reached that conclusion from live evidence rather
than from the spike's say-so.

No `dom_id` or `dom_name` on any extract target, which is expected — these are
display cells in a `<table class="border">`, and Dolibarr gives them no
identifier. That is also why every extract carries a positional fallback and why
none of them is better than `stable`+`positional`.

### 14.5 Two defects this run exposed in MY code

**(a) `UNKNOWN_OUTPUT_REF` ×2 — the planner invented outputs, and the compiler
kept the dangling reference.**

The goal asked for `name`, `customerCode`, `currency`, `town`. The planner read
`customerCode` (which was requested) and then invented `vatId` and
`profId1Siren`, neither of which anyone asked for — and both came back **empty**
(`extractedOk: false`).

The compiler's existing rule did half the job correctly: it declared only
`customerCode` as an output, because only that extract produced a value. But it
left steps 5 and 6 in the artifact with `action.into` pointing at names the
contract does not declare, and the integrity checker caught exactly that:

> `steps[5].action.into — extracts into "vatId" which the contract does not declare as an output`

Two things are right here and one is wrong. Right: the integrity checker found
it, and the contract did not silently widen to match whatever the model felt like
reading. Wrong: the artifact ships with 2 errors, so it is not replayable, and
the failing rule is the compiler's — **a step whose output reference is
undeclared should be dropped with a note, not emitted.** The goal's declared
outputs bound the contract; a planner does not get to widen it by reading extra
fields.

**(b) A record identifier now appears in evidence.** `socid=32` is in
`transcript.json`, `steps.md` and `perception-report.json`, because URLs are
recorded verbatim and this URL carries a primary key. It is not a caller input
so no input-redaction rule covered it, and until this run no goal had ever
reached a record card, so it had never come up.

It is tenant data: it says "third party #32 exists and is the one matching the
caller's search". This is the §11.2 principle — **metadata is content until
proven otherwise** — finding a place I had not applied it. A URL is *mostly*
schema (`/societe/card.php` is the app telling you what page this is) with a
record key stapled on, and the two need separating: keep the path, redact the
identifying query parameters.

Neither (a) nor (b) is fixed here, for the same reason as §14.3 — both fixes
want a re-run to prove, and the instruction for this pass was to stop and report.
Both are recorded in `evidence/MANIFEST.md` §4 so they travel with the artifacts
rather than living only in these notes.

### 14.6 Evidence, produced vs manifested

21 files, all manifested, none extra. `perception-report.json` is new and the
manifest records it as a **second amendment**, dated to this pass, rather than
being back-dated into the original list.

Redaction re-audit: `PROV`, `CU2212`, `Euros`, `crabe`, `adminpass`, `sk-ant`,
`DOLSESSID` all clean; the caller's own `aaa` does not appear. **PUA glyphs:
clean** — the §13.5 mint-time refusal worked, and the defect §12.6 recorded is
gone from the artifacts. The one finding is `socid=32`, above.

`policy-refusals.json` again records the live unattended refusal of the write
goal. That has now held across three runs and two different failure modes.

---

## 15. Three harness fixes, and goal 2 completing

### 15.1 The generalisation: a harness bug and a discovery finding look identical

Three defects have now surfaced *in the evidence* as model failures:

| # | Recorded as | Actually was |
|---|---|---|
| 1 | "planner returned no text block", then `dead_end` | `max_tokens: 4096` truncating thinking + text together |
| 2 | `timeout` after 12 steps of circling | the observation was 120 elements of nav chrome |
| 3 | `dead_end` at iteration 2 | our JSON Schema and our zod validator disagreeing |

Each one, read off the transcript alone, says *the model could not do this on this
application*. Each one was mine. **From the transcript, a harness bug and a
discovery finding are indistinguishable** — both look like an agent that tried
things and stopped — and the artifact produced from that transcript would be
evidence about Dolibarr when it is evidence about me.

That is exactly why `planner_truncated` became its own stop reason rather than
being folded into `dead_end`. It is not a nicety of error reporting; it is the
mechanism by which the harness confesses. The design rule falling out of three
instances: **the harness must report its own faults in a vocabulary distinct from
the application's**, because nothing downstream can tell them apart afterwards.

Where that rule is *not* yet applied, and it should be: `timeout` and `dead_end`
are still shared vocabulary. A timeout caused by a 120s wall clock and a timeout
caused by an app that genuinely will not converge are the same word. §14's
diagnosis needed me reading rationales by hand to tell them apart, which is
precisely what a stop reason is supposed to save you.

### 15.2 Fix 1 — the model-facing schema is DERIVED

`PROPOSAL_JSON_SCHEMA` was hand-maintained beside `ProposalWireZ`. Its action
object said `required: ["kind"]` because a flat object cannot express "coerce is
required only when kind is extract"; `ActionZ` has always required it. The model
emitted an extract with no `coerce`, exactly conforming to the schema we handed
it, and we rejected the answer.

`src/domain/discovery/jsonSchema.ts` now derives it. Because `ActionZ` is a
discriminated union the output is an `anyOf` of six variants, each carrying its
own `required` list transcribed from the zod shape. The extract variant now
reads `required: ["kind", "into", "coerce"]`.

Two design choices in the converter are load-bearing:

- **It throws on any construct it does not handle** (`UnsupportedZodConstruct`,
  naming the offending path). A converter that emitted `{}` for something
  unfamiliar would recreate the original bug in a subtler form — a schema *more
  permissive* than the validator judging it. Adding a zod construct without
  teaching the converter is now a test failure, not a live one.
- **Model-facing prose lives outside the zod mirror**, passed in as a
  path-keyed `describe` map. `schema.zod.ts` mirrors the authoritative artifact
  schema and nothing else; burying explanatory text in it would make the existing
  drift guard harder to read for no benefit.

`test/proposal-schema.test.ts` (31 tests) includes a small JSON-Schema validator
for the subset the converter emits, and runs **22 sample proposals through both
contracts asserting the verdicts agree**. A structural test alone would not have
caught the original bug: both documents were internally consistent, they simply
disagreed with each other. Two of the samples are the exact proposal that died.

### 15.3 Fix 2 — an extract into an undeclared output is DROPPED

Chosen over failing the compile, and the reasoning is what matters:

- `extract` is read-only and idempotent, so removing one is **provably
  behaviour-preserving**. The flow still does exactly what it did to the
  application; it just stops claiming to read something nobody asked for.
- Discovery is exploratory. A planner reading an extra field is ordinary
  overreach, and discarding an otherwise-correct flow over it would make the
  compiler brittle in the one place it should be forgiving.

The scope is deliberately narrow and the comment says so: this is safe *because*
the action is a read. A non-read step referencing something undeclared would
change behaviour if dropped, and there the right answer would be to fail. That
case cannot arise today — only `extract` carries an output reference — and the
rule must not be extended by default if one appears.

Step indices stay contiguous, so `Step.index` still matches array position; a
test asserts it, because that invariant is checked by the integrity rules.

### 15.4 Fix 3 — record identifiers out of recorded URLs

`redactUrl()` plus the same rule applied to the compiler's `urlPattern()`.
Written up as the fourth instance of METADATA IS CONTENT UNTIL PROVEN OTHERWISE
in §11.2.1, because the pattern is the point: a URL is the first *mixed* case —
partly schema, partly content, in one string — so no per-field allowlist decision
could ever have been right for it.

### 15.5 Goal 2 — `goal_met`

`GOALS=create_draft_invoice`, effort medium, everything else untouched.

| | run 3 | **run 4** |
|---|---|---|
| stop | `dead_end` @2 | **`goal_met`** @7 |
| steps | 2 | **7** (max 12) |
| extracts | 0 | **3 of 3 requested** |
| outputs declared | 0 of 3 | **3 of 3** |
| requests | 3 | 8 |
| tokens in / out | 35,823 / 429 | 107,375 / 3,296 |
| USD | $0.1898 | **$0.6193** |
| integrity | 0 errors | **0 errors**, 1 warning |

Both goals now reach `goal_met`. Extract targets, all three:

| step | into | candidates |
|---|---|---|
| 2 | `invoiceDate` | `label_proximity` 0.65 **stable** (`"Invoice date"`) + `structural_path` 0.55 positional |
| 3 | `invoiceType` | `label_proximity` 0.65 **stable** (`"Type"`) + `structural_path` 0.55 positional |
| 5 | `invoiceRef` | **`structural_path` 0.55 positional only** — minConfidence 0.33 |

`label_proximity` is again the primary signal wherever a label exists, and the
AX tree again contributed nothing. Consistent with goal 1 and with spike-ax.

**The one warning is the interesting part.** The planner could not find the
provisional reference on the invoice card at all. So it navigated to the invoice
list sorted `f.rowid desc` and read the top row — a correct piece of reasoning
about the application ("the invoice I just made is the newest one") that produces
a **structurally fragile locator**: a single positional path, no stable
candidate, `NO_STABLE_SIGNAL`. It breaks on any re-sort, and it is only correct
while this run's invoice is the newest.

That is a good outcome for the *system* and a bad step for the *artifact*, and
the artifact says so out loud rather than shipping a confident-looking target.
The integrity warning is doing precisely the job it exists for.

### 15.6 Two things this run leaves open

**(a) Goal 1's stored artifact still carries the 2 `UNKNOWN_OUTPUT_REF` errors.**
The fix is in and tested; goal 1's artifact predates it, and goal 1 was not to be
re-run.

Worth noting *why* it cannot simply be recompiled from its transcript without a
re-run: **evidence is redacted too thoroughly to serve as compiler input.**
`transcript.json` drops `observedText` and strips `result.value`, and
`observedText` is exactly what the stability classifier compares against to catch
a `value_derived` signal. Recompiling from the redacted record would silently
produce a *different, worse* artifact — signals that should be dropped would be
kept. That is a real design tension, not an oversight: recompile-without-rerun is
a capability worth having, and capture-time redaction currently forecloses it.

**(b) NEW — a record id is baked into a `navigate` step's `action.path`.**
`steps[6].action.path` is `/compta/facture/card.php?facid=471`. The planner
navigated back to the card it had created by literal URL.

This is worse than the evidence leak that fix 3 addressed, in two independent
ways:

1. It is tenant data inside a shared artifact.
2. **It breaks replay.** A future run of this capability creates its own invoice
   and then navigates to invoice 471 regardless. The flow is wrong, not merely
   leaky, and no integrity rule caught it.

`urlPattern()` covers postconditions and `redactUrl()` covers evidence; nothing
covers an *authored action path*, because it is a value the planner chose rather
than a URL we observed. The real fix is not redaction — it is dataflow: the
compiler must recognise that this id was produced by the invoice created at step
1 and parameterise the navigation against it. That is design work, and the brief
for this pass was three named fixes and one re-run, so it is recorded rather than
attempted.

### 15.7 Accumulated state — a real property, recorded not cleaned

Every attempt at `create_draft_invoice` that got as far as the save button
created a real draft. Not cleaned up, per instruction.

**14 draft invoices, ids 458–471, contiguous**, spread across the run attempts of
the last two days. 33 drafts exist in total; 14 of them are ours.

This is worth stating plainly because it is a property of the system, not an
accident of testing:

- **Discovery of a write capability is itself a write.** The thing we are
  discovering is "how to create an invoice", and there is no way to learn it
  without creating invoices. Every failed attempt that reached the commit control
  still committed.
- The count therefore tracks *attempts*, not successes. Runs 1, 2 and 3 all
  failed and all still left records behind — run 3 died one step after
  `facid=470` was created.
- The policy layer already understands this in one direction: a
  `reversible_write` at approval `draft` is refused unattended, which is recorded
  live in `policy-refusals.json` on every run. What it does not have is any notion
  of **cleanup or reservation** — no sandbox tenant, no transaction to roll back,
  no compensating delete recorded alongside the capability.

For a take-home this is a fixture database and the honest answer is a note. In
production it is a requirement: a capability whose discovery mutates the system
needs either a disposable environment or a declared compensating action, and
`Capability` currently has nowhere to put the latter. That is the strongest
argument I have found for a `compensate?: Step[]` alongside `recovery` — and I am
recording it as a gap rather than adding it, because a rollback path that has
never been executed is a claim, not a capability.

---

## 16. The pre-commit credential sweep

Two credentials were in the tree. Both had survived every prior pass, and the
reason is the same in each case: they did not look like they mattered.

**(a) `<the dev password>`, hard-coded in `tools/discover.ts` and
`tools/validate-fixtures.ts`.** A throwaway password for a local Docker fixture,
so it made no practical difference — which is exactly why it lasted. A
credential does not announce that it matters, and *"it is only the dev
password"* is the sentence that immediately precedes committing the one that
does. Now `requireEnv("DOLIBARR_USER" / "DOLIBARR_PASS")`, with **no default
value**: an unset variable is a loud failure rather than a silent fallback to a
known string. Verified by running the tool with both unset and watching it throw.

**(b) A real per-install session-cookie hash, in `test/redaction.test.ts`.**
The test asserts that an undeclared key is dropped key-and-value, and it used
`DOLSESSID_<redacted-install-hash>…` as its example. That string was not invented — it
came out of `spike-handoff/raw/run-console.log`, a live capture. So the test
proving we never leak an install fingerprint was itself carrying one, pasted in
because it made the fixture realistic.

That is worth more than the fix. The spike's own finding — **the cookie NAME is
the leak, not just its value** — was written up in §11.2, encoded in the
allowlist, and covered by a passing test, and the artefact still got into the
repository *through the test written to prevent it*. Knowing a rule, encoding it,
and testing it are three different things from applying it to your own working
material. Replaced with an obviously synthetic hash and a comment saying why.

Neither was reachable from the committed code as a working secret against
anything but a local throwaway container. That is a mitigating fact and not a
defence: the sweep exists because the judgement "this one is harmless" is the
judgement that fails.

### 16.1 What is in the first commit that a reviewer should know about

Two record identifiers remain, both already open findings rather than surprises:

- `socid=32` in `get_customer_summary`'s evidence — written before `redactUrl()`
  existed, preserved because goal 1 was not to be re-run (MANIFEST §4.6).
- `facid=471` in `create_draft_invoice`'s transcript, proposals, compile report
  **and artifact** — the baked navigate path, which breaks replay (MANIFEST §4.7).

They are committed rather than gitignored. Excluding evidence files to make a
sweep come out clean would leave an evidence directory that no longer matches its
own manifest, which is a worse property than a documented residue — the whole
point of §4 is that gaps are listed rather than trimmed. Easy to reverse if you
would rather they were held back.

---

## 17. Closing 3.3 — replay against the live application

Four scenarios, all four producing the arm they were supposed to. Getting there
surfaced **five defects that only a live replay could have found**, which is the
finding worth keeping: the executor had 44 passing unit tests against a fake
surface and every one of these was invisible to them.

### 17.1 The five, in the order they appeared

**(1) A target could refuse itself.** `minConfidence` was computed from raw
`Signal.confidence` (`max(0.15, best × 0.6)`), but the resolver scores
`confidence × STABILITY_WEIGHT × familyWeight`. For a positional-only target
that is 0.55 raw versus **0.055 effective**, against a stored bar of **0.33**.
The target could not resolve against the exact element it was recorded from.

The compiler now takes the surface's `familyWeights` and computes the bar on the
resolver's scale. But the reason this one matters is *where it surfaced*:
`below_min_confidence` routes to **ambiguity**, which **escalates**. So a
compiler arithmetic error presented as *"the automation was unsure, please take
over"* — §15.1 again, in a new costume. A human would have taken control, seen a
perfectly ordinary page, and had no way to know the resolver had been asked to
clear a bar it could not reach.

**(2) Corroboration counted for nothing.** `scoreElements` takes `Math.max` over
matched signals — correct, because a strong signal is not strengthened by a weak
one agreeing, and summing would let two positional paths out-score one
server-rendered id. But max *alone* means an element matching two families ties
exactly with one matching a single family.

Live: the label heuristic reads the enclosing row's first cell, so the value
`<td>` **and its parent `<tr>`** both carry `label_proximity: "Customer Code"`.
Only the `td` also matches the stored `structural_path`. They scored identically
and the resolver refused `ambiguous_tie` — on a page where exactly one element
was corroborated twice. Sorting now falls back to matched-family count, and a tie
means *equal score AND equally corroborated*.

**(3) Replay never went to the entry point.** Discovery navigates to
`app.entryPath` before its first proposal, so a compiled step 0 is whatever the
planner did *once already on that page*. Replay started wherever the browser
happened to be, so any artifact whose first step is not itself a navigate failed
at step 0 with `no_candidates_matched` — the right locator, evaluated on the
wrong page. The entry navigation goes through `dispatch`, so it is subject to the
allowlist like anything else; that is what scenario (d) refuses.

**(4) A body-wide `text_matches` could only see 200 characters.** Element text
was truncated to 200 chars for every element. That is right for identifying an
element and wrong for *scanning a region*, which is what every page-level watcher
does. Dolibarr renders "No record found" at roughly offset 4200, behind the
navigation text, so the `NOT_FOUND` watcher could never fire and an empty search
came back as `no_candidates_matched` → drift → **failure**. The business outcome
the caller was supposed to receive was being reported as a broken artifact.

**(5) …and widening it exposed a latent false positive.** With the body finally
visible, `transient_server_error` fired on an ordinary empty search. Its pattern
was `(50[0-9] |Service Unavailable|…)`, and Dolibarr's rows-per-page selector
renders `50 100 250 500 1000` — `"500 "` matched. **A page-size dropdown was
reading as a server error.** The bug had existed since the profile was written
and was unreachable only because the truncation in (4) hid it.

Two lessons stacked: a loose pattern scanning a whole page will find itself, and
**one bug can mask another so completely that fixing the first looks like causing
the second**.

### 17.2 What the scenarios show

| | expected | got |
|---|---|---|
| (a) `get_customer_summary`, valid ref | success with outputs | **`SUCCESS`**, `customerCode` |
| (b) `get_customer_summary`, unknown ref | NOT_FOUND outcome, not failure | **`OUTCOME` NOT_FOUND**, watcher `no_matching_record` at step 3 |
| (c) `create_draft_invoice` | success, NEW invoice | **`SUCCESS`**, 3 outputs, invoice id 476 → 477 |
| (d) restricted allowlist | structured failure + blob | **`FAILURE`** step −1, expected/observed populated, PNG + DOM captured |

(c) is the proof the dataflow work landed: discovery recorded invoice 475 and the
replay created and then navigated to **its own** invoice. Confirmed against the
database rather than the log — `MAX(rowid)` moved 476 → 477 across the run.

(b) is the one worth reading twice. An empty search result is a **business
outcome the caller must handle**, not a broken artifact, and getting it into the
right arm needed (4) and (5) fixed together.

### 17.3 The allowlist

Deployment configuration, not artifact content — `config/allowlist.json`, and
deliberately not part of any `Capability`. An artifact is meant to be portable
across tenants of the same vendor product and those tenants are on different
hosts; baking permitted hosts into the capability would make it tenant-specific
for a reason unrelated to the flow.

Enforced at `checkDispatchAllowed`, the existing single door, so replay and
discovery are covered by one rule. Order inside the door is **ownership →
allowlist → policy**: if a human holds the session nothing else matters, and an
action outside the allowlist is out of bounds *regardless of how the run was
approved*, so approving harder must never reach past it.

Closed by default (an empty list permits nothing), exact host matching including
port, no wildcards — a wildcard host list is how an allowlist becomes a
formality. `[aria-hidden]`-style temptations were resisted here too: there is no
"allow everything under this host" escape.

### 17.4 Two things about proving "no LLM in replay"

The CLI originally claimed a runtime check that walked the module graph. It
printed **"0 modules loaded, 0 forbidden"** — because `require.cache` is empty
under ESM. It proved nothing and read as a pass, which is worse than no check.

Replaced with two checks that are honest about their strength:

- **Strong:** `ANTHROPIC_API_KEY` is deleted from the process environment before
  anything else runs, and its absence asserted. Even a reachable planner has
  nothing to authenticate with. This is a property of the running process.
- **Best-effort:** the module scan remains, and reports
  `INCONCLUSIVE (empty require cache — this process is ESM, so the scan proves
  nothing)` when it learns nothing.

The real guarantee is still `.dependency-cruiser.cjs`: `src/domain/replay/**`
cannot import `ports.discovery.ts`, so the executor could not reach a Planner
even by mistake.

### 17.5 A fifth instance of metadata-is-content, in our own evidence

The pre-commit sweep on the new replay evidence found **live anti-CSRF tokens**
in the DOM snapshots: Dolibarr emits `<input name="token" value="317af13e…">` on
every form, so `page.content()` wrote a session credential into evidence meant to
be committed and shared.

`scrubSecrets()` now strips them. It is a **denylist, knowingly** — the first in
the project, and the exception is worth stating rather than glossing: everywhere
else redaction is an allowlist because a denylist misses what it has not met, but
a DOM snapshot cannot be allowlisted. The whole point is to preserve what was on
the page; an allowlisted DOM answers no question worth asking. So the honest
position is that the scrub removes the credential classes this application is
known to emit, and **the snapshot remains sensitive output** — captured only on
failure or escalation, with `diagnostics.json` saying so beside every capture.

That is now five for five: every leak in this project was found by grepping the
output, none by design. [[metadata-is-content]]

### 17.6 Scope kept, and what was filed instead

Four things in scope, and the standing rule was applied literally: a defect got
fixed only when a stated scenario could not be produced at all without it. All
five in §17.1 were of that kind — each one blocked a named scenario outright.

Filed and NOT fixed:

- `NO_STABLE_SIGNAL` on positional-only targets (out of scope by name).
- Watchers scan the whole body, so every page-level pattern is one loose
  alternation away from (5) happening again. Step-scoped watchers (§7.1) would
  bound it.
- `awaitHandback` throws in the CLI operator. Deliberate: an operator stub that
  auto-resolves would turn "a human took over" into a silent no-op and make an
  escalated run look completed.
- Diagnostics fire on failure and escalation but never on `outcome`, which is
  correct today and will be wrong the first time an outcome is disputed.

---

## 18. Closing 3.6 — control transfer on a live session

The demonstration: a replay hits session expiry mid-flow, raises an intervention
with context, cedes the session; a separate process logs back in on that same
session and signals handback; the run resumes and completes.

### 18.1 Two defects the demo exposed, both in the ordering

**(1) Watchers only ran AFTER an action, so a blocked run was misfiled as
drift.** The executor's header already argued that watchers must run before
postconditions, because reporting "expected X, observed Y" for a known condition
describes the symptom rather than the cause. The identical argument applied one
layer earlier and had been missed: a condition that stops the target resolving
**at all** never reached the watcher layer.

Session expiry is exactly that shape and it is the case where it hurts most.
When the session lapses, Dolibarr replaces the page with the login form, so the
step's element is genuinely absent, the resolver says `no_candidates_matched` —
and that is classified as **drift**, which **fails**. The run would report *"the
application changed"* about a session that needed logging into, and would never
escalate to the one person who could fix it in ten seconds.

Watchers are now consulted on a resolver refusal, before drift is concluded.
Only if none fires is an unresolvable target treated as drift.

**(2) The evidence allowlist silently dropped the handoff record.** The first
version emitted `{count, kinds, fields}` and every one of those keys is absent
from `AMBIENT_KEY_ALLOWLIST`, so the human-action summary reached evidence as an
empty object. The allowlist working correctly — and a reminder that an allowlist
you have not extended is an allowlist that deletes your new feature's output.
Three keys added, each justified individually in the list:
`humanActionCount` (volume), `humanActionKinds` (a closed vocabulary that cannot
carry a value), `humanActionFields` (field NAMES, which are server-authored
schema for the same reason `dom_name` is).

**Descriptors are deliberately NOT logged**, and that is the subtle half: a
descriptor falls back to the element's own text, and on a list row that text is
the record. Field names are schema; descriptors are not reliably so.

### 18.2 The fault proxy, and why session expiry is the right fault

`FaultProxySurface` is a **Surface decorator**, not a flag in the executor. The
moment the replay loop has a branch for "are we testing?", the thing under test
stops being the thing that ships. Everything downstream sees an ordinary
`Surface` talking to an application whose session has lapsed. The expiry is
real: the session cookie is deleted from the browser context, and Dolibarr's
next response is the login form.

Choosing session expiry was not convenience. Most conditions a replay hits are
things a human at a browser **cannot** fix — a changed selector, a renamed
field, a drifted layout — which is exactly why `no_candidates_matched` is
classified as drift and fails rather than escalating. Session expiry is close to
unique in being **fixable by a human, in seconds, on the same session**. It is
the condition the handoff mechanism exists to serve, so demonstrating with
anything else would have been fitting a scenario to the machinery.

### 18.3 The event trail

```
step_started            step=3   click
action_dispatched       step=3   click
watcher_fired           step=3   session_expired
intervention_raised     step=3   int-1, blobCount=2
control_ceded           step=3   ownershipState=HUMAN_ACTIVE
ownership_refused       (x6)     "human holds the session (state HUMAN_ACTIVE)"
human_actions_recorded  step=3   count=10, kinds=click,input_began,change,submit,navigate
                                 fields=username,password,login
control_resumed         step=3   ownershipState=AUTOMATION
step_started            step=3   click          <- the SAME step, retried
action_dispatched       step=3   click
postcondition_evaluated step=3   pass
...
checkpoint_evaluated             pass
run_finished                     success
```

**The step is retried from the top, not continued from the middle.** The page a
human leaves is not the page the step was interrupted on, so resuming mid-step
would act on assumptions that no longer hold.

**Handbacks get their own attempt budget**, separate from `Step.retry`. They are
different mechanisms: `retry` is for a world that blipped, a handback is for a
human who fixed something. Sharing a budget would let two transient retries eat
the human's turn.

### 18.4 The refusal, which is the whole point of (D)

spike-handoff §5 is the sharpest negative result in the project: **nothing
prevents automation acting while a human holds the session.** An automated write
landed in a field under the human's hands in 15ms and Playwright reported
success. The one probe that failed did so from a navigation race, not a guard.
And `isTrusted` cannot attribute an action — `page.fill` produces trusted events
indistinguishable from a person's.

So the guard is ours or it does not exist. The ownership probe asks the same
`checkDispatchAllowed` every real action asks, on a timer, while the human holds
control, and records what it gets back:

```json
{"kind":"ownership_refused","fields":{"source":"ownership-probe",
 "ownershipState":"HUMAN_ACTIVE",
 "reason":"human holds the session (state HUMAN_ACTIVE)","actionKind":"click"}}
```

Six of those in the window. Ownership is checked **first** at the chokepoint,
ahead of the allowlist and policy: if a human holds the session, *why* automation
wanted to act is irrelevant.

### 18.5 Idle is not done

The `HUMAN_IDLE` state exists, is entered, and leads nowhere near `AUTOMATION`.
There is no such edge in the machine, and a test asserts its absence rather than
asserting some behaviour that happens to depend on it. `awaitHandback` resolves
on one thing only: the explicit sentinel. Its timeout throws **as a timeout** —
resuming there would be inventing consent out of silence.

The human process sits idle on purpose before signalling, so the run
demonstrates the distinction rather than merely encoding it.

### 18.6 Two more leaks, found the same way as the other five

Both in the evidence this pass produced, both found by grepping output:

- **The DOM snapshot contained the live per-install session-cookie name**,
  `DOLSESSID_<redacted-install-hash>…`. This is spike-handoff §7's exact artefact — the
  one miss that spike made and wrote up at length — reappearing in a different
  file **two passes after the lesson was recorded**. Dolibarr renders the cookie
  NAME into the page, so "names not values" leaks an install fingerprint. Now
  scrubbed.
- **`HumanAction.url` carried `?socid=32`.** The URL rule from §11.2.1 existed
  already; this code path did not exist when it was written, so nothing applied
  it. Now passed through `redactUrl`.

That is seven for seven: **every leak in this project was found by grepping the
output, none by design.** The pattern is not that the rules are wrong — the rules
caught each case once stated — it is that a new code path arrives without them
and nothing structural notices. An allowlist over *keys* cannot help when the
question is which *paths* have been through it.

### 18.7 What is real and what is mocked

Stated plainly, because the brief permits a mocked console and it would be easy
to blur the line:

| | |
|---|---|
| **Real** | the ownership state machine and its enforcement at the chokepoint; a genuinely shared live session across two independent CDP clients; capture that survives navigation (`addInitScript` + `exposeBinding` at context creation); explicit-signal-only handback with an idle backstop; pause and resume of an in-flight run; the fault |
| **Mocked** | the operator *console* — a directory of files rather than a UI |
| **Simulated** | the human is a process driving real keystrokes and clicks over its own CDP connection, so events arrive `isTrusted: true` and the automation learns of them only by observation. No mouse physically moves. Input enters at the renderer rather than through the browser's UI layer. |

The limit worth carrying into REPORT.md §5: the chokepoint enforces ownership for
**our** executor. It cannot enforce it against a second automation on the same
session, because nothing in the browser arbitrates. That is a property of the
approach, not a missing feature.

### 18.8 Filed, not fixed

- `human-actions.jsonl` is append-only across the whole run and therefore
  contains automation-driven actions too. The capture stream **cannot** attribute
  (spike §5: `isTrusted` is identical), so only the ownership window separates
  them — which is why the `handback-<id>.json` record, scoped to the window, is
  the authoritative one. Tagging each captured action with the ownership state
  at capture time would fix it properly.
- Diagnostics still never fire on `outcome` (out of scope, previously filed).
- The idle threshold is a constructor default, not policy, and should be
  per-capability: an approval that needs a manager's decision is idle for very
  different reasons than a lapsed session.

---

## 19. The same leak, a third time, in the file that documents it

The pre-commit sweep on this final pass found two things in the tree:

- **the literal Dolibarr password**, written into §16 — the section whose entire
  subject is that hard-coded credential;
- **the real per-install session-cookie hash**, `DOLSESSID_<40 hex>`, written into
  `test/handoff.test.ts` — the test asserting that exact string gets scrubbed.

Both were put there by me, in this pass, while writing about why they must not be
there. That is the third and fourth occurrence of one artefact: spike-handoff §7
found it in the spike's own output, §16 found it in a test fixture, §18.6 found
it in a DOM snapshot, and now it is in the test written to fix §18.6.

The pattern is worth more than the fix. **A credential does not stop being one
when it appears inside a description of itself.** Writing "the password
`hunter2` was hard-coded" is still hard-coding the password; using the real hash
because it makes the fixture realistic is still committing the hash. Every
instance had the same local justification — *this one is illustrative, not
operative* — and that justification is exactly what the sweep exists to overrule.

Fixed: the password is now `<the dev password>` and the hash is a visibly
synthetic `0123456789abcdef…`, with a comment on the test saying why.

**What would actually stop it**, and is not built: the sweep is a command I have
to remember to run, which makes it the weakest control in the project. A
pre-commit hook running the same greps would make it structural — the same move
already made for the architecture rules, which are enforced by
`.dependency-cruiser.cjs` rather than by my remembering to check the imports.
Seven-for-seven leaks found by grepping output (REPORT.md §6) understates it:
those were found by grepping output *when I remembered to grep*.

---

## 20. Reviewer-path fixes

An audit of the repository as a stranger would meet it. Nothing here changes what
the system does; all of it changes whether someone can get to it.

### 20.1 The application was not in the repository

`docker-compose.yml` lived only in the spike working directory. Every command in the README
assumed a Dolibarr at `localhost:8080` that a reviewer had no way to start. Now
committed, with tags **pinned** — `dolibarr/dolibarr:23.0.3`, `mariadb:11.4.4` —
because every measurement here is against 23.0.3 specifically: the 120-element
header, select2 naming comboboxes by their current value, "No record found" at
offset ~4200. A floating tag would silently invalidate the evidence rather than
the code, which is the worse of the two failures.

`DOLI_INIT_DEMO=1` is load-bearing and now says so: the third party `aaa` that
every documented command takes as input comes from Dolibarr's demo dataset, and
without it the README's replays return `NOT_FOUND` — correctly, and unhelpfully.
The `service_healthy` condition is likewise deliberate: Dolibarr's entrypoint
runs its installer immediately and does not retry, so a started-but-not-listening
MariaDB yields a half-installed instance that answers on the port and has no
schema.

**Verified from scratch**, which is the only verification worth anything here:
`docker compose down -v` on the old stack, `docker compose up -d` from the
committed file, wait for HTTP 200, and then **every documented command run
verbatim**. All reproduce — including both `SUCCESS` replays, `NOT_FOUND`, the
allowlist `FAILURE`, `ESCALATED`, and the full handoff. That the shipped
artifacts still replay against a rebuilt database is a stronger result than I
expected, given one of their targets is positional.

### 20.2 The two overwrite hazards, which are the same bug twice

**Discovery overwrote the deliverable with no check.** A reviewer following the
old README's step 1 would spend roughly $0.70 to destroy the artifacts REPORT.md
cites — before replaying them, and irreversibly, since the planner is not
deterministic. Discovery now refuses when `store/<id>.v1.json` or
`evidence/<goal>/` exists, unless `--force`; the refusal names the paths, points
at the free replay command, and offers `--out`. The check runs **before the
browser launches**, because refusing after logging in still wastes a browser, a
login, and the reader's attention on something knowable from the filesystem.

**Replay appended to shipped evidence.** A plain replay wrote a new directory
under `evidence/replay/` and appended to `evidence/handoff/human-actions.jsonl`,
so the committed record mutated on first touch with no way to tell which parts
were the reviewer's. Output now defaults to `runs/` (gitignored); `--out
evidence` is how the committed evidence was produced.

The shared lesson: **a deliverable and a scratch space had the same path.** No
amount of care in the tools fixes that; separating the paths does.

### 20.3 A number that was not stable, quoted as though it were

§9.1 said "6 of 27 hand-authored targets resolve". On a freshly seeded database
the same command prints **3/27**, because the tool navigates to `.first()`
invoice link and a validated invoice's card carries a different element set than
a draft's. The finding — most hand-authored targets do not resolve, so targets
must be recorded from a live page rather than reasoned about — survives
completely. The number does not, and presenting a run-dependent figure as a fixed
one is the same class of error as any other unverified claim. Corrected in place,
with the variance explained rather than the number quietly swapped.

### 20.4 Smaller things

`ESCALATED` was the only `ReplayResult` arm not demonstrable from the README, and
it needed no new code — just the fault with no human attached. `--handback-timeout`
was added so it resolves in seconds rather than the two-minute production
default, and the run prints
`no human activity for 5000ms -> HUMAN_IDLE (NOT a handback)` on the way, which
is the "idle is not done" rule demonstrating itself. Also: `--label` and `--out`
documented, the `create_draft_invoice` output order corrected to the order it
actually prints, and one line on `overlay/v1` — the README previously contained
zero occurrences of "overlay" or "tenant" despite REPORT.md §4 being about them.

---

## 21. Cold-container findings, fixed

A `node:22` container that had never seen the project, cloned fresh, following
`README.md` verbatim. Four fixes; the interesting one needed two attempts.

### 21.1 The browser install was missing, and had been "applied" before

`npx playwright install --with-deps chromium` was reported applied in an earlier
pass and **was not in the file** — `grep -n "playwright install" README.md`
returned nothing. `npm install` fetches the Playwright package but not the
browser binaries, so the first command of the demo path died with
`browserType.launch: Executable doesn't exist`. Everything except `npm run check`
was blocked.

The lesson is about verification, not about Playwright: *reporting* a fix and
*making* it are different events, and only one of them survives. Checked by grep
this time, before and after.

`--with-deps` because the bare form downloads the browser and then refuses on
missing system libraries (`libnspr4`, `libnss3`, `libgbm1`, …). A macOS reviewer
never sees that; a Linux or CI reviewer sees it immediately.

### 21.2 The handoff failed in README order — and my first fix did not work

The README's ESCALATED example leaves `runs/handoff/intervention.json` behind.
The handoff example, run next, starts `tools/human.ts`, which polls that path
every 250ms and takes the first file it sees — the **previous** run's — then
attaches to a browser that no longer exists:
`connectOverCDP: connect ECONNREFUSED 127.0.0.1:9222`. The documented `SUCCESS`
came back `ESCALATED`. Silently: `ESCALATED` is one of four legitimate result
arms and exits 0, so it reads as the system working rather than as a defect.

**First attempt: clear the stale state in `FileOperator`'s constructor**, i.e.
when a run starts. Correct, and insufficient — verified failing under the real
condition. **The human wins the race.** It is already polling while the replay is
still booting node and Chromium, so it reads the leftover file in the window
before the operator is constructed at all. The log showed the clear happening
*after* the human had already read the file and died.

**Second attempt: the human refuses anything raised before it started.**
`raisedAt` is compared against the human's own start time, and a leftover is
announced (`ignoring a stale intervention from a previous run`) rather than
silently skipped. Both halves are kept: the operator clears at run start —
which independently fixes a *worse* variant where a leftover `handback.signal`
is consumed instantly, so a run resumes reporting a handback having observed
zero human actions — and the human distrusts anything older than itself.

Reordering the README would have hidden this until someone ran a step twice. The
reader should be able to run the documented commands in the documented order,
repeatedly, without tidying up; both sides therefore distrust leftovers. Three
regression tests, because the failure was silent.

### 21.3 The spikes were cited but not shipped

`NOTES.md`, `REPORT.md` and `weights.ts` cite `~/spike-ax` and
`~/spike-handoff` — 106 references — and neither directory exists for a reviewer.
Those two documents hold the measurements the whole design argument rests on:
0 of ~400 interactive elements with a generated identifier, ~32% of nodes usefully
named, the 15 ms write under the human's hands. Without them the numbers are
assertions.

Now committed verbatim under `spikes/`, with a `spikes/README.md` mapping the
shorthand names the write-ups use to the files. Scanned first: spike 2 is clean
(its own §7 records finding a real `DOLSESSID_<per-install hash>` in its output
and redacting it in place), spike 1 quotes its compose file and so carries the
same demo credentials already committed here. Nothing new disclosed.

### 21.4 Fixed container names defeated Compose's own isolation

`container_name: spike-ax-*` — named after a directory not in the deliverable,
and fixed, so Compose's project isolation did not apply: two checkouts collide
on a name clash rather than a comprehensible port error. During the cold test my
`docker compose up` silently **adopted** containers a different project had
created, which is a worse failure than refusing. Removed; Compose now derives
`<project>-<service>-1`, verified as `verify-mariadb-1` / `verify-dolibarr-1`.

### 21.5 Filed, not fixed

`npm install` under npm 10 rewrites the npm-11-authored `package-lock.json`
(it strips the `libc` fields), leaving the tree dirty after the reviewer's first
command. Harmless, and not worth pinning a package manager over. Noted in the
README prerequisites as "npm 11 recommended" and left alone.

---

## 22. Three demonstrations, and what they cost the argument

Each of these existed as a claim in REPORT.md. Turning them into measurements
cost the report two claims and gained it three.

### 22.1 Locator ablation — the critique is half right, and the other half is worse

The sharpest critique of this project: Dolibarr hand-writes a server-rendered
`id` on most interactive elements, so the scored multi-signal resolver may be
winning on tier one every time while the fallback families never do any work.
`--ablate dom_id,dom_name` zeroes those two in the adapter's declared weights —
the exact term REPORT §4 claims is adapter-local — and replays both capabilities.

**Both fail.** `get_customer_summary` at step 2 (best 0.175 against a stored bar
of 0.513); `create_draft_invoice` at step 0 (0.390 against 0.57).

But the baseline tells the other half. Recording successful resolutions (a new
`resolver_resolved` event — "which family carried this step" was **not**
reconstructable from the artifact, because the artifact records what was *stored*,
not what the live page offered) shows **4 of 9 resolutions already carried by
fallback tiers**: every `extract` on `label_proximity`, and opening a record from
a list row on `structural_path` **alone**, at 0.055. The fallback tiers were doing
the entire reading half of both flows. The critique holds for control steps and
not for reads.

**The failure mode is the finding.** Neither ablated run failed for lack of a
matching signal — one matched in both cases. They failed because
**`minConfidence` was unreachable**. The compiler sets the bar at 60% of the best
*effective* score available at compile time, and that score included `dom_id` at
weight 1.0. Remove the family and the bar stays where the absent signal put it.

So **the artifact is not adapter-portable, and REPORT §4 overstated it.** The
claim was that a different adapter "changes only the first term, leaving artifacts
unchanged". It does not: `minConfidence` is computed *from* the adapter's family
weights, so it silently encodes them. An artifact recorded on a surface with
server-rendered ids carries thresholds a surface without them cannot clear, even
where a correct fallback is present.

The honest fix is not a lower threshold — it is storing the bar **relative to the
target's own achievable maximum**, so it re-scales with whatever weights the
executing adapter declares. That is a schema change; filed, not made. §4 now
states the limit instead of the overstatement.

Worth noting the arm: both ablated runs **escalated** rather than failed, because
`below_min_confidence` routes to ambiguity. That is right — the element was on the
page and the resolver declined to commit.

### 22.2 Truncation-aware resolution — where the window actually bites

`no_candidates_matched` is classified as drift, which fails and tells a reviewer
the application changed. That is only true if the element was genuinely absent.
Perception **filters the observation before matching**, so a target inside a
filtered region produces the identical refusal on a page that has not changed —
the system blaming the application for its own window, which is NOTES §15.1 one
layer up.

Establishing *where* it bites mattered more than the fix. In **replay** there is
no cap: the executor sees every element the surface kept. What reaches replay is
**chrome exclusion — exactly 120 elements per page on this application**. The
`stillExceedsCap` flag in `perception-report.json` is a discovery-side concern
(the planner's 120-element budget) and does not apply to the replay path. Saying
"the cap" without that distinction would have been imprecise about our own system.

A filtered miss now emits `window_suspect` and reports a failure detail naming
what was dropped and that the target may lie outside the window rather than off
the page. Same arm — the run still cannot proceed — but the next person looks at
us instead of at the application. Three tests pin the distinction, including the
case where perception filtered *nothing* and plain drift is still reported, and
the case where the adapter supplies no perception summary at all (claiming
truncation without evidence would be the same overreach in the other direction).

**Not demonstrated live, and the reason is structural rather than laziness:**
chrome exclusion runs at perception time, so the compiler can never mint a target
inside a chrome region. A live truncated miss therefore requires the application
to *move* a control into a nav region after recording — which cannot be contrived
cheaply without hand-editing an artifact, and a hand-edited artifact would be
demonstrating the test, not the system.

### 22.3 Multi-run stability — and why a perfect score is not the whole story

20 consecutive replays of the read-only capability: **20/20 pass**, identical
outputs, **one** distinct event-sequence shape, and **zero variance** in every
resolution score — 0.855, 0.855, 0.055, 0.390, bit-identical run to run, with the
same families matching each time. Wall clock 1,964–2,023 ms, a 59 ms spread.

No flake was observed, which is worth stating precisely: 20 runs catches a coarse
flake and would miss a 1-in-50 one.

The caveat that matters more is in the numbers themselves. Step 4 resolves at
**0.055 on `structural_path` alone** — perfectly stable across 20 runs of an
unchanged page, and the first thing to break when a column is added or the list
re-sorted. **A static application is exactly where a fragile positional locator
also scores perfectly.** Determinism against an unchanging surface is a weaker
claim than it looks, and `NO_STABLE_SIGNAL` shipping in the artifact is the
counterweight.

The write capability was deliberately **not** run 20 times — that would be 20 real
invoices to prove what the read-only flow proves. It ran **once**, as the ablation
baseline, adding exactly **1** draft invoice, counted in the database before and
after rather than estimated.

---

## 23. Second code audit: what was fixed, and the one thing filed

An audit of every module the first one did not cover. Six findings, five fixed;
this section is the sixth, filed rather than fixed, with the reasoning.

### 23.1 The outbound URL — the leak that inverted its own argument

`redactObservationForPlanner` returned `observation.url` verbatim, so the payload
leaving for a third-party API carried
`CURRENT PAGE: /societe/card.php?socid=32&save_lastsearch_values=1`, and the
history block carried every record id the run had touched, accumulating per step.

`redactUrl` — written for exactly this, and argued at length in its own docblock
("a parameter value is CONTENT. Always") — was applied to every path that WRITES
a URL to disk and to none that SENDS one. So the same value in the same run was
`[redacted-record-id]` in the local evidence file and verbatim in the request.
That is the asymmetry from §11.1 inverted: the copy that stays here was
protected, the copy that leaves was not.

**Ninth leak, and the count is what matters.** Every one so far was found by
grepping output. This one was found by *building the payload and reading it* —
which is what §11.1 said the tests did, and what they did only for the elements.
`test/outbound.test.ts` asserted `toContain("socid")` to prove the `dom_id`
survives redaction; the fixture page had no query string at all, so the URL could
not have been caught, and the assertion would have passed even if it were. A
substring assertion over a serialised payload cannot say WHERE the substring came
from. There is now an assertion on `safe.url` itself, one on the history block,
and a backstop that fails if `<param>=<digits>` appears anywhere in the payload.

### 23.2 The guard that threw instead of refusing

The allowlist was loaded with `JSON.parse(...) as ActionAllowlist`. A typo'd
field left it `undefined`, and `checkAllowlist` threw
`TypeError: Cannot read properties of undefined (reading 'includes')` from inside
itself, after the browser had launched. Not a `Refusal`, so the executor's catch
did not handle it: no result arm, no `run_finished`, no diagnostics.

"Closed by default: an empty list permits nothing" was true of an empty list and
silent about a missing one. `validateAllowlist` now refuses before launch and
names the field, including a "did you mean" for the typo that caused it.

### 23.3 Filed, not fixed: `human-actions.jsonl` is not scoped to the human

`FileOperator.observeHumanAction` appends on every captured event from context
creation, ungated by ownership. So a plain SUCCESS run with no intervention still
writes the file, and in a run that does escalate the file holds the automation's
own login alongside the human's actions. Measured: `evidence/handoff/` holds 77
entries of which 17 predate the intervention; `replay-f-escalated/handoff/` holds
17, all of them pre-intervention, in a run where no human ever acted.

The in-memory list returned by `awaitHandback` **is** correctly scoped — reset in
`raiseIntervention` — so the evidence EVENT (`humanActionCount`) is right. Only
the file of the same name is not.

**Why filed.** It is a labelling and scoping defect, not a leak: the file carries
field names and descriptors, never values, and that is asserted by a test. Fixing
it changes the shape of committed evidence — `evidence/handoff/` and
`replay-f-escalated/handoff/` would both have to be regenerated to match the code
that produced them, which is the trap §20 already caught once. It would also
falsify the MANIFEST §3b note that currently explains the 17 entries to a
reviewer, and that note is doing useful work: it shows the `isTrusted` finding
from spike-handoff §5 in the evidence rather than in a spike, since the capture
stream demonstrably cannot tell automation from a human.

The right fix is to record the ownership state on each captured action rather
than to drop the pre-intervention ones — a reader could then filter, and the
evidence would gain a fact instead of losing one. That is a schema change to
`HumanAction` and belongs with the v2 work, not in a fix pass.

What WAS fixed here is the half that is a real hazard: `PlaywrightSurface`
preferred `label` for the descriptor, and `capture.ts`'s `labelFor` falls back to
the enclosing row's first cell — the record, on a list row. `redaction.ts` names
that exact hazard where the evidence event is built; the event obeyed it and this
mapping did not. Latent rather than realised — every descriptor in the committed
evidence is a CSS path, an element id, or a button caption — and verified
unchanged after the fix, byte for byte, against a fresh handoff run.
