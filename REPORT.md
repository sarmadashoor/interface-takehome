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
confirming `npm run lint` exits 1. So "no LLM in the production execution path" is
a property of the build graph, and replay's $0.00 is a consequence rather than an
observation. Discovery, measured: **$0.72 and $0.68** per capability.

Perception is a summarisation problem, not a dump — learned expensively. The
adapter emitted every addressable element in DOM order and let the planner's
120-element budget take the first N. Dolibarr's page header contains **exactly
120** addressable elements, on both target pages, so the planner never saw a form
control. It responded by finding `dol_hide_topmenu=1` and `optioncss=print` — real
URL parameters it was never told about — to make the *application* render less so
our truncation would stop cutting off the form. **When a capable agent routes
around your abstraction, the abstraction is the bug.** Chrome exclusion plus
deterministic ranking cut planner output **471 → 122 tokens/request** and turned
12 steps of thrashing into 7 and `goal_met`.

---

## 2. Artifact schema

A target is not a selector: it is scored candidate **signals** across six
families, and the resolver **refuses** rather than guessing.

`stability` is the field I would defend hardest — `stable | value_derived |
positional`, assigned by the compiler from live evidence and weighted
independently of family. It exists for an observed failure: Dolibarr's select2
names a combobox by its **current value**, so an accessible name is at once
useless for targeting (it self-invalidates the moment the field is filled) and
live customer data. `value_derived` signals are dropped rather than stored, with
the reasoning in the compile report.

`ReplayResult` has four arms — `success`, `outcome`, `escalated`, `failure` — and
**`escalated` is separate from `failure` because they route to different people.**
Resolver refusals split the same way: `no_candidates_matched` is *drift* and
fails, because a human taking over cannot fix a changed UI and re-recording can;
`below_min_confidence`, `no_consensus` and `ambiguous_tie` are *ambiguity* and
escalate, because a human settles them in seconds.

---

## 3. Determinism & error handling

Five live replays cover all four result arms — including `NOT_FOUND` as a business
**outcome** rather than a failure, and a write that created its **own** new invoice
(476 → 477 in the database, where discovery had recorded 475).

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
never see "No record found" at offset ~4200. Fixing *that* exposed the fifth —
with the body visible, the 5xx watcher's `(50[0-9] |…)` matched the rows-per-page
selector `50 100 250 500 1000`. **A page-size dropdown read as a server error.**

Three earlier failures shared one shape: a harness defect surfacing in the
evidence as a *model* failure. From a transcript the two are indistinguishable —
which is why `planner_truncated` is its own stop reason: the mechanism by which
the harness confesses.

---

## 4. Heterogeneity & multi-tenant

**Design only, and the multi-tenant half is unexercised: the patch vocabulary and
its validator exist, the applier does not, and the shipped v21 overlay is a
fixture that has never been applied to anything.**

The domain only ever sees opaque handles. The seam is two terms multiplied:
**adapter-declared family weights × resolver-applied stability weights**, so **a
desktop adapter changes only the first term**, leaving artifacts, stability
judgements and the resolver unchanged.

The weights are measured (`spikes/`). **0 of ~400 interactive elements carried a
generated identifier**, so a `dom_id` present was hand-written by a developer:
intent, not heuristic, and why it sits at 1.0. Accessible names were present on
**~32%** of real nodes and **~90% of those ambiguous** on a list page, so
`ax_role_name` sits at 0.35. The vindication is at the far end: **every extract
target the model independently chose resolved on `label_proximity`, with the AX
tree contributing nothing.**

`overlay/v1` patches are keyed on `signalId`, not family; the example swaps
`search_nom` for a Dolibarr 21 tenant's combined `sall` field. Tenants patch
rather than fork, and **drift shows as a growing patch list** — a threshold rather
than a judgement call.

---

## 5. Escalation & handoff

**Nothing in the browser prevents automation acting while a human holds the
session.** The spike measured it: an automated write landed in a field under the
human's hands and Playwright reported success in **15 ms**. `isTrusted` does not
help — `page.fill` produces trusted events indistinguishable from a person's, so
ownership is a code invariant or it does not exist.

Demonstrated live: a fault proxy deletes the session cookie mid-flow, the
`session_expired` watcher fires, and an intervention is raised carrying
capability, goal, step, reason, the URL to return to, and a screenshot taken
*before* control is ceded — one taken afterwards contains whatever the human
typed. A separate process on its own CDP connection logs back in and signals
handback after **2,770 ms**; the run **resumes the same step and completes with
outputs**, with six `ownership_refused` events in that window.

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
structurally impossible — recorded live every run. The **allowlist** (hosts,
routes, action kinds) is closed by default and deliberately not artifact content.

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
scrubbed by **denylist**, since an allowlisted DOM answers no question worth
asking.

---

## 7. Cuts

**Schema cuts.** Watchers stay global — scoping adds a dimension to every one,
including the majority (session expiry, 5xx) that genuinely are; reconsider when a
condition is a business outcome at one step and normal at another. Patches reach
step targets only, since reaching into checkpoints and watchers needs a general
path language. `profileRef` would let a profile fix propagate — and change
reviewed artifacts silently.

**`compensate?: Step[]`** — the strongest gap. Discovering a write capability *is*
a write: **20 real draft invoices** accumulated, because every attempt reaching the
commit control committed, including runs that then failed. Production needs a
disposable tenant or a declared compensating action. Not added, because **a
rollback path never executed is a claim, not a capability.**

**Recompile-without-rerun.** Capture-time redaction drops `observedText`, which is
exactly what the stability classifier compares against — so an artifact cannot be
recompiled from its own evidence and a compiler fix needs a live re-run. A real
cost of the safety posture, found rather than predicted.

**`NO_STABLE_SIGNAL` targets.** One extract resolves on a positional path alone —
the planner could not find the invoice reference on the card, so it read the newest
row of a sorted list. Correct reasoning, fragile result, and the artifact says so
out loud rather than shipping a confident locator.

**Not built:** the overlay applier, a desktop or frameset adapter, a real operator
console. **Next:** tag captured actions with the ownership state at capture time;
observation paging as a port operation; extend the distinct-vocabulary rule to
`timeout` and `dead_end`.
