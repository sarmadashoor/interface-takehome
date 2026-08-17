# REPORT

Capability discovery and deterministic replay for legacy web apps, run against a
live Dolibarr 23.0.3. Two capabilities discovered by an LLM driving a real
browser, compiled to reviewable artifacts, replayed five times with no model in
the loop. Scope: `REQUIREMENTS.md`. Measurements: `spikes/`.

---

## 1. Architecture

```
   tools/discover.ts                                  tools/replay.ts
   (LLM in the loop)                                  (no model, ever)
          │                                                  │
          ▼                                                  ▼
 ┌────────────────────────────────────────────────────────────────────┐
 │ src/domain  —  no node builtins, no npm except zod                  │
 │                                                                     │
 │   discovery/runner ──┐                        ┌── replay/executor   │
 │                      └─► checkDispatchAllowed ◄┘                    │
 │                          ownership · allowlist · policy             │
 │                                                                     │
 │   schema · resolver · compile · assertions · redaction · ownership  │
 └────────────────────────────────────────────────────────────────────┘
      │           │           │            │                │
   Planner     Surface      Store      Evidence          Operator      ← 5 ports
      │           │           │            │                │
  Anthropic   Playwright     fs      Playwright+fs      FileOperator   ← adapters
                              (screenshot, DOM snapshot)  (sentinel file)

  ╳  replay/** → Planner is forbidden by .dependency-cruiser.cjs
```

Both boundaries are dependency-cruiser rules, verified by breaking each and
confirming `npm run lint` exits 1 — so "no LLM in the production execution path"
is a property of the build graph, and replay's $0.00 is a consequence rather than
an observation. Discovery: **$0.72 and $0.68** per capability.

**The trade-off, measured.** Redaction treats rendered text as content unless
proven schema: **on a list of thirty customers the planner sees one**. A real cost,
accepted — it also cannot pick a record never given.

Perception is a summarisation problem, not a dump — learned expensively. The
adapter emitted every addressable element in DOM order and let the planner's
120-element budget take the first N. Dolibarr's page header contains **exactly
120** addressable elements, so the planner never saw a form control. It responded
by finding `dol_hide_topmenu=1` and `optioncss=print` — real URL parameters it was
never told about — to make the *application* render less so our truncation would
stop cutting off the form. **When a capable agent routes around your abstraction,
the abstraction is the bug.** Chrome exclusion plus deterministic ranking cut
planner output **471 → 122 tokens/request** and turned 12 steps of thrashing into
7 and `goal_met`.

---

## 2. Artifact schema

A target is not a selector: it is scored candidate **signals** across six
families, and the resolver **refuses** rather than guessing.

`stability` is the field I would defend hardest — `stable | value_derived |
positional`, assigned by the compiler from live evidence and weighted
independently of family. It exists for an observed failure: Dolibarr's select2
names a combobox by its **current value**, so an accessible name is at once
useless for targeting (it self-invalidates the moment the field is filled) and
live customer data. `value_derived` signals are dropped, with the reasoning in the
compile report.

**The contract.** `inputs`/`outputs` are keyed `Record<string, ParamSpec>`, not
arrays: each gives `type`, `required` and a `sensitivity` (`public | internal |
restricted`) driving redaction at **capture** time. `outcomes` declares the results a
caller must handle apart from failure. Reviewable: `schema` names the released
line, `version` an immutable revision, every
`Signal.note` the compiler's reason for trusting that signal.

**`checkpoint` is `Assertion[]`.** The invoice fixture asserts three — URL, the
badge reading `Draft`, `count_equals` on line rows — because URL alone is
satisfied by a *duplicated* submit, the failure it exists to catch. The compiler
emits only `path_matches`, so shipped artifacts under-assert their schema.

---

## 3. Determinism & error handling

`ReplayResult` has four arms — `success`, `outcome`, `escalated`, `failure` — and
**`escalated` is separate from `failure` because they route to different people.**
Resolver refusals split the same way: `no_candidates_matched` is *drift* and
fails, because a human taking over cannot fix a changed UI and re-recording can;
`below_min_confidence`, `no_consensus` and `ambiguous_tie` are *ambiguity* and
escalate, because a human settles them in seconds.

Live replays cover all four arms, including a write that created its **own** new
invoice — 476 → 477 in the database, where discovery had recorded 475.

Defence in depth where it costs most: `idempotent` is decided per step by one of
seven named rules recorded in the compile report, never inferred from action kind,
and the schema then **refuses** `retry` on a non-idempotent step — an integrity
error, not a lint. Had prevention failed, the invoice fixture's `count_equals`
postcondition would have caught the duplicate.

**The executor had 44 passing unit tests against a fake surface. Running it once
against the real application found five defects none of them could see.**

The sharpest: `minConfidence` came from raw `Signal.confidence` while resolution
scored `confidence × stability × familyWeight` — for a positional-only target,
**0.055 effective against a stored bar of 0.33**. The target could not resolve the
element it was recorded from; it refused itself. And since `below_min_confidence`
is classified as ambiguity, **a compiler arithmetic error reached an operator as
"the automation was unsure, please take over."**

The rest: `Math.max` over matched signals meant corroboration counted for nothing,
so a `<td>` matching two families tied with its parent `<tr>`; replay never
navigated to the entry point, so step 0 ran the right locator on the wrong page;
and element text was capped at 200 characters, so the `NOT_FOUND` watcher could
never see "No record found" at offset ~4200. Fixing *that* exposed the fifth: the
5xx watcher's `(50[0-9] |…)` matched the rows-per-page selector — **a page-size
dropdown read as a server error.**

Three earlier failures shared one shape: a harness defect surfacing in the
evidence as a *model* failure. From a transcript the two are indistinguishable —
which is why `planner_truncated` is its own stop reason: the mechanism by which
the harness confesses. The same class was still live one layer up: perception
filters **120 elements per page** as chrome before matching, so a target inside a
filtered region produced `no_candidates_matched` — drift, reported as *the
application changed*, on a page that had not. Truncated observations now get their
own diagnostic naming what was dropped, distinct from drift in the event stream
and the failure detail. Pinned by tests, not shown live: chrome exclusion runs at
perception time, so no compiled target can sit in a chrome region unless the app
later moves one there.

**Determinism, measured.** `get_customer_summary` replayed **20×**: 20/20 pass,
one event-sequence shape, identical outputs, **zero variance** in every resolution
score, wall clock 1,964–2,023 ms. No flake seen, though 20 runs would miss a rare
one — and a static page is exactly where a fragile positional locator also scores
perfectly, which is what §7's `NO_STABLE_SIGNAL` is about.

---

## 4. Heterogeneity & multi-tenant

**Design only, and the multi-tenant half is unexercised: the patch vocabulary and
its validator exist, the applier does not, and the shipped v21 overlay is a
fixture that has never been applied to anything.**

The domain only ever sees opaque handles. The seam is two terms multiplied:
**adapter-declared family weights × resolver-applied stability weights** — the
first term is what a different surface replaces.

The weights are measured (`spikes/`). **0 of ~400 interactive elements carried a
generated identifier**, so a `dom_id` present was hand-written by a developer:
intent, not heuristic, and why it sits at 1.0. Accessible names were present on
**~32%** of real nodes and **~90% of those ambiguous** on a list page, so
`ax_role_name` sits at 0.35.

**Ablation, because the obvious critique is that Dolibarr's ids make the fallback
tiers decorative.** Zeroing `dom_id` and `dom_name` and replaying both
capabilities: **both fail** — at step 2 (best 0.175 vs a bar of 0.513) and step 0
(0.390 vs 0.57). The critique is half right: **4 of 9 resolutions in the
unmodified baseline were already carried by fallback tiers** — every extract on
`label_proximity`, and opening a list row on `structural_path` *alone*, at 0.055.

It also corrects this section. Both failures are **thresholds, not missing
signals**: a fallback matched, but `minConfidence` is compiled as 60% of the best
*effective* score at record time, silently baking in the recording adapter's
weights. So a different adapter does **not** change only the first term — stored
thresholds encode it too, and an artifact recorded where ids exist is not portable
to a surface without them. The fix is a bar relative to the target's own
achievable maximum: a schema change, not made here. `evidence/ablation/`.

**A desktop surface** exercises that seam: a UIA/AX adapter emits role and name,
has no `dom_id`, and makes `coordinates` a real tier, not a confession of
failure. Same vocabulary — only the declared weights differ, under the same
`minConfidence` limit.

`overlay/v1` patches are keyed on `signalId`, not family; the example swaps
`search_nom` for a Dolibarr 21 tenant's combined `sall` field. Tenants patch
rather than fork, and **drift shows as a growing patch list**.

---

## 5. Escalation & handoff

**Nothing in the browser prevents automation acting while a human holds the
session.** The spike measured it: an automated write landed in a field under the
human's hands and Playwright reported success in **15 ms**. `isTrusted` does not
help — `page.fill` produces trusted events indistinguishable from a person's — so
ownership is a code invariant or it does not exist.

Demonstrated live: a fault proxy deletes the session cookie mid-flow, the
`session_expired` watcher fires, and an intervention is raised carrying
capability, goal, step, reason, the URL to return to, and a screenshot taken
*before* control is ceded — one taken afterwards contains whatever the human
typed. A separate process on its own CDP connection logs back in and signals
handback after **2,770 ms**; the run **resumes the same step and completes**, with
six `ownership_refused` events in that window.

The defect worth reporting: **escalation was structurally unreachable in exactly
the case it exists for.** Watchers ran only *after* an action, and a lapsed session
stops the target resolving at all — so `no_candidates_matched` → drift → *fail*.
The run reported "the application changed" about a session needing a login, and
never reached the one person who could fix it in seconds.

**Idle is not done**: there is no edge from `HUMAN_IDLE` to `AUTOMATION`, and a
test asserts the absence. Limit — the chokepoint enforces ownership for *our*
executor, not against a second automation on the same session.

---

## 6. Safety

**Policy.** `irreversible` can never replay unattended, and the refusal says
approval state is irrelevant so it is not mistaken for a workaround. A capability
being discovered is `draft` by definition, so unattended discovery of a write is
structurally impossible. The **allowlist** (hosts, routes, action kinds) is closed
by default and deliberately not artifact content.

**The allowlist's reach is narrower than it looks.** Host and route are checked
only for `navigate`; every other kind clears on action kind alone. So a `click`
on a link that leaves the permitted host or route is not caught — and the demo's
FAILURE arm is a refused *navigate*, the easy case. On an app that is mostly
links this is the gap that matters. The fix is to re-check the resulting URL
after any action that can navigate, and refuse on arrival rather than only on
intent; it needs a post-action hook the chokepoint does not currently have.

**Redaction has two boundaries with opposite defaults.** Capture-time is an
allowlist over keys, protecting what we *keep*. Outbound cannot be — blinding the
planner defeats the purpose — so there a rendered string is content unless proven
schema.

**All seven leaks in this project were found by grepping output. None by design.**
That is the guardrail model's limit, not a success: the rules were right once
written, but a new code path arrives without them and nothing structural notices.
An allowlist over *keys* cannot say which *paths* have been through it. Worst
instance — the test proving we never leak an install fingerprint was itself
carrying a real `DOLSESSID_<per-install hash>`, pasted from a spike capture
because it made the fixture realistic. One knowing exception: DOM snapshots are
scrubbed by **denylist**, since an allowlisted DOM answers nothing worth asking.

---

## 7. Cuts

**Schema cuts.** Watchers stay global — scoping adds a dimension to every one,
including the majority (session expiry, 5xx) that genuinely are. Patches reach
step targets only; reaching into checkpoints and watchers needs a general path
language. `profileRef` would let a profile fix propagate — and change reviewed
artifacts silently.

**`compensate?: Step[]`** — the strongest gap. Discovering a write capability *is*
a write: **20 real draft invoices** at capture time and rising by one per write
replay, because every attempt reaching the commit control committed, including
runs that then failed. Production needs a
disposable tenant or a declared compensating action. Not added, because **a
rollback path never executed is a claim, not a capability.**

**Recompile-without-rerun.** Capture-time redaction drops `observedText`, which is
exactly what the stability classifier compares against — so an artifact cannot be
recompiled from its own evidence and a compiler fix needs a live re-run. A real
cost of the safety posture, found rather than predicted.

**`NO_STABLE_SIGNAL` targets.** One extract resolves on a positional path alone:
the planner could not find the invoice reference on the card, so it read the newest
row of a sorted list. Correct reasoning, fragile result — and the artifact says so
rather than shipping a confident locator.

**Cold-read audit.** Running the README verbatim in a clean container found two
blockers a familiar machine cannot — a missing browser-install step, and a demo
ordering that left stale handoff state so the documented handoff silently
escalated. Both fixed.

**Stretch goals**, three of six: multi-run stability (§3, `evidence/stability/`);
approval — `riskAllowsUnattended()` gates unattended `reversible_write`
(`evidence/policy-refusals.json`); canonicalization — `urlPattern()` parameterizes
URLs by query name, not path segments. **Not attempted:** cross-tenant reuse and
the catalog.

**The schema declares more vocabulary than two capabilities exercise.**
`Step.precondition` is used by 0 of 33 steps, `onFail: "escalate"` by 0 of 14;
`element_absent`, `count_at_least` and the `coordinates` family are implemented
and tested and appear in no compiled artifact. `coerce()`'s numeric path is ~50
lines that every shipped extract returns before reaching, because all four
outputs are `coerce: "string"`. Written for flows this pair does not contain,
and named here because the alternative is a reader finding it unaided.

**Not built:** the overlay applier, a desktop adapter, a real operator console.
**Next:** a `minConfidence` relative to each target's achievable maximum (§4);
observation paging as a port operation; ownership state tagged onto each captured
action.
