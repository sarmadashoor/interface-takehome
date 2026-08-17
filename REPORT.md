# REPORT

Capability discovery and deterministic replay for legacy web apps, run against a
live Dolibarr 23.0.3. Two capabilities discovered by an LLM driving a real
browser, compiled to reviewable artifacts, replayed six times with no model in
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

The two boundaries above are dependency-cruiser rules, and I verified them by
breaking each and confirming `npm run lint` exits 1. That makes "no LLM in the
production execution path" a property of the build graph, and replay's $0.00
follows from it. Discovery cost **$0.72 and $0.68** per capability.

The posture costs real capability. Outbound redaction treats rendered text as
content unless something proves it is schema, so **on a list of thirty customers
the planner sees one** — the row the caller named. I accepted that; it also means
a planner cannot pick a record nobody gave it.

Perception cost the most to learn. The adapter emitted every addressable element
in DOM order and let the planner's 120-element budget take the first N; Dolibarr's
page header contains **exactly 120** addressable elements, so the planner never
saw a form control. What it did next is the part worth reading. It found
`dol_hide_topmenu=1` and `optioncss=print` — real URL parameters nobody had told
it about — and used them to make the *application* render less, so our truncation
would stop cutting the form. **When a capable agent routes around
your abstraction, the abstraction is the bug.** Once perception became
summarisation, with chrome exclusion and deterministic ranking, planner output
fell **471 → 122 tokens/request** and 12 steps of thrashing became 8 and
`goal_met` — the count in the shipped transcript, the one a reviewer can check.

---

## 2. Artifact schema

A target is not a selector: it is scored candidate **signals** across six
families, and when they do not agree well enough the resolver refuses.

`stability` is the field I would defend hardest: `stable | value_derived |
positional`, assigned by the compiler from live evidence and weighted by the
resolver independently of family. It exists for a failure I watched happen:
Dolibarr wraps its selects in select2, and the resulting combobox takes its
accessible name from its **current value**, so a name-keyed locator is useless for
targeting — it self-invalidates the moment the field is filled — and holds live
customer data while it lasts. I drop `value_derived` signals at compile time, with
the reasoning in the compile report.

I keyed `inputs` and `outputs` as `Record<string, ParamSpec>` rather than arrays,
so a calling agent looks one up by name. Each carries `type`, `required` and a
`sensitivity` (`public | internal | restricted`) driving redaction at **capture**
time, and `outcomes` declares the results a caller handles apart from failure.
Reviewability comes from three things: `schema` names the released line, `version`
is an immutable revision, and every `Signal.note` records why the compiler trusted
that signal.

`checkpoint` is `Assertion[]`, and the plural is the point. The hand-authored
invoice fixture asserts three things — the URL, the badge reading `Draft`, and
`count_equals` on committed line rows — because the URL alone is satisfied by a
*duplicated* submit, the failure a checkpoint exists to catch. The compiler emits
only `path_matches`, so the shipped artifacts under-assert their own schema.

---

## 3. Determinism & error handling

`ReplayResult` has four arms — `success`, `outcome`, `escalated`, `failure` — and
I separated `escalated` from `failure` because they route to different people.
Resolver refusals split the same way: `no_candidates_matched` is drift and
fails, because a human taking over cannot repair a UI that changed and
re-recording can, while `below_min_confidence`, `no_consensus` and `ambiguous_tie`
are ambiguity and escalate, because a human settles them in seconds.

Live replays cover all four arms, including a write that created its **own** new
invoice — 476 → 477, where discovery had recorded 475. `idempotent` is decided per
step by one of seven named rules in the compile report, never inferred from action
kind, and the schema refuses `retry` on a non-idempotent step as an integrity
error, so the artifact does not compile.

**The executor had 44 passing unit tests against a fake surface. Running it once
against the real application found five defects none of them could see.**

The sharpest was arithmetic. `minConfidence` came from raw `Signal.confidence`
while resolution scored `confidence × stability × familyWeight` — for a
positional-only target, **0.055 against a stored bar of 0.33**, so the target
refused the element it was recorded from. And because `below_min_confidence` is
ambiguity, **a compiler arithmetic error reached an operator as "the automation
was unsure, please take over."**

The other four were plainer. `Math.max` over matched signals ignored
corroboration. Replay never navigated to the entry point, so step 0 ran the
right locator on the wrong page. Text capped at 200 characters hid "No record
found" at offset ~4200 — and fixing that exposed a 5xx watcher matching the
rows-per-page selector: **a page-size dropdown read as a server error.**

Three of the five reached the evidence looking like *model* failures, and from a
transcript the two are indistinguishable. That is why `planner_truncated` is its
own stop reason: the mechanism by which the harness confesses. The class was still
live one layer up. Perception filters **120 elements per page** as chrome, so a
target in a filtered region produced `no_candidates_matched` — the application had
changed, on a page that had not. Truncated observations now get their own
diagnostic.

`get_customer_summary` replayed **20×** gives 20/20, one event-sequence shape,
identical outputs, **zero variance** in every resolution score, 1,964–2,023 ms. I
saw no flake, and would not read much into it: a static page is where a fragile
positional locator also scores perfectly (§7).

---

## 4. Heterogeneity & multi-tenant

**Design only, and the multi-tenant half is unexercised: the patch vocabulary and
its validator exist, the applier does not, and the shipped v21 overlay is a
fixture that has never been applied to anything.**

The domain only ever sees opaque handles. The seam is two terms multiplied — adapter-declared family weights ×
resolver-applied stability weights — and the first term is what a different
surface replaces.

The weights are measured; `spikes/` holds the measurements. **0 of ~400
interactive elements carried a generated identifier**, which is why `dom_id` sits
at 1.0: when one is present here, a developer wrote it by hand. Generated ids *do*
exist on these pages — `ui-id-2` from jQuery UI, select2's
`select2-socid-container` — but the spike excludes them as elements you would
never target, so the measurement covers targetable elements. Accessible names were
present on **~32%** of real nodes, **~90% of those ambiguous** on a list page, so
`ax_role_name` sits at 0.35.

The obvious critique is that Dolibarr's ids make the fallback tiers decorative, so
I tested it. Zeroing `dom_id` and `dom_name` and replaying both capabilities makes
**both fail** — at step 2 (best 0.175 vs a bar of 0.513) and step 0 (0.390 vs
0.57). The critique is half right: **4 of 9 resolutions in the unmodified baseline
were already carried by fallback tiers** — every extract on `label_proximity`, and
opening a list row on `structural_path` *alone*, at 0.055.

The ablation also corrects this section. Both
failures are **thresholds, not missing signals**: a fallback matched, but
`minConfidence` is compiled as 60% of the best *effective* score at record time,
baking the recording adapter's weights into the artifact. A different adapter does
not change only the first term — the stored thresholds encode it too, and an
artifact recorded where ids exist is not portable to a surface without them. The
fix is a bar relative to each target's achievable maximum, a schema change I have
not made. `evidence/ablation/`.

A desktop surface would exercise the same seam: a UIA/AX adapter emits role and
name, has no `dom_id`, and `coordinates` becomes a genuine tier. The vocabulary
would not change; only the declared weights differ, under the same `minConfidence`
limit.

`overlay/v1` patches are keyed on `signalId` rather than family; the shipped
example swaps `search_nom` for a Dolibarr 21 tenant's combined `sall` field. A
tenant patches the base, and drift shows as a growing patch list.

---

## 5. Escalation & handoff

**Nothing in the browser prevents automation acting while a human holds the
session.** The spike measured it: an automated write landed in a field under the
human's hands and Playwright reported success in **15 ms**. `isTrusted` does not
help either, because `page.fill` produces trusted events indistinguishable from a
person's. So ownership is a code invariant or it does not exist, and I built it as one.

Demonstrated live: a fault proxy deletes the session cookie
mid-flow, the `session_expired` watcher fires, and an intervention is raised
carrying capability, goal, step, reason, the URL to return to, and a screenshot
taken *before* control is ceded — one taken afterwards would contain whatever the
human typed. A separate process on its own CDP connection logs back in and signals
handback after **2,770 ms**; the run resumes the same step and completes, with six
`ownership_refused` events in that window.

Escalation was structurally unreachable in exactly the case it exists for. Watchers ran only *after* an action, and a lapsed session stops the
target resolving at all, so the run went `no_candidates_matched` → drift → fail:
the application had changed, it announced, about a session needing a login,
never reaching the one person who could have fixed it in seconds.

Idle is not done, and the state machine says so: no edge from `HUMAN_IDLE` to
`AUTOMATION`, and a test asserts the absence. The limit belongs
beside it — the chokepoint enforces ownership for *our* executor, not against a
second automation on the same session.

---

## 6. Safety

`irreversible` can never replay unattended, and the refusal says approval state is
irrelevant, so it is not mistaken for a workaround. A capability being discovered is `draft` by definition,
which makes unattended discovery of a write structurally impossible. The allowlist
covers hosts, routes and action kinds, is closed by default, and I kept it out of
the artifact deliberately.

Its reach is narrower than it looks, and I would rather say so than let a reviewer
find it. Host and route are checked only for `navigate`; every other kind clears
on action kind alone. So a `click` leaving the permitted host or route is not
caught, and the demo's FAILURE arm is a refused *navigate*, the easy case. On an
application that is mostly links, that is the gap that matters. The
fix is to re-check the resulting URL after any navigating action and refuse on
arrival as well as on intent; it needs a post-action hook the chokepoint does not
have.

Redaction has two boundaries with opposite defaults. Capture-time is an allowlist
over keys, protecting what we *keep*. Outbound cannot
be — blinding the planner defeats the purpose — so there a rendered string is
content unless something proves it is schema.

**Every leak in this project — nine — was found by grepping output. None by
design.** That is the limit of the guardrail model. The rules were right once
written, but a new code path arrives without them and
nothing structural notices, and an allowlist over *keys* cannot say which *paths*
have been through it. The worst instance: the test proving we never leak an
install fingerprint was itself carrying a real `DOLSESSID_<per-install hash>`,
pasted from a spike capture because it made the fixture realistic. One knowing
exception — DOM snapshots are scrubbed by **denylist**, since an allowlisted DOM
answers nothing worth asking.

---

## 7. Cuts

Some schema I cut on purpose. Watchers stay global, because scoping adds a
dimension to every one, including the majority — session expiry, 5xx — that
genuinely are. `profileRef` would let a profile fix propagate, and change reviewed
artifacts silently, so I left it out.

`compensate?: Step[]` is the strongest gap. Discovering a write capability *is* a
write: **20 real draft invoices** at capture time, rising by one per write replay,
because every attempt reaching the commit control committed. I did not add it,
because **a rollback path never executed is a claim, not a capability.**

Recompiling without re-running turns out to be impossible, which I found by
trying. Capture-time redaction drops `observedText`, exactly what the stability
classifier compares against, so an artifact cannot be recompiled from its own
evidence and a compiler fix needs a live re-run — a real cost of the posture.

One extract resolves on a positional path alone: the planner could not find the
invoice reference, so it read the newest row of a sorted list. Correct reasoning,
fragile result, and the artifact carries `NO_STABLE_SIGNAL` to say so.

Running the README verbatim in a clean container found two blockers a familiar
machine cannot: a missing browser-install step, and a demo ordering that left
stale handoff state.

Three of six stretch goals are attempted: multi-run stability (§3), approval via
`riskAllowsUnattended()`, canonicalization via `urlPattern()`. Cross-tenant reuse
and the catalog are not.

**The schema declares more vocabulary than two capabilities exercise.**
`Step.precondition` is used by 0 of 33 steps, `onFail: "escalate"` by 0 of 14;
`element_absent`, `count_at_least` and the `coordinates` family are implemented
and tested and appear in no compiled artifact. `coerce()`'s numeric path is ~50
lines that every shipped extract returns before reaching, because all four outputs
are `coerce: "string"`. I wrote it for flows this pair does not contain, and name
it here because the alternative is a reader finding it unaided.

The prose is now checked like the code. Six self-counts drifted across three
commits — none a measurement, all things the repo can compute about itself — so
`npm run verify-claims` recomputes them and fails the build on a mismatch, the
move `.dependency-cruiser.cjs` already made for the architecture rules.

Not built: the overlay applier, a desktop adapter, a real operator console. Next:
a `minConfidence` relative to each target's achievable maximum (§4); observation
paging as a port operation; ownership tagged onto each captured action.
