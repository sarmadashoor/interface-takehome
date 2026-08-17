# REPORT

Capability discovery and deterministic replay for legacy web apps, run against a
live Dolibarr 23.0.3. Two capabilities discovered by an LLM driving a real
browser, compiled to reviewable artifacts, replayed six times with no model in
the loop. Scope lives in `REQUIREMENTS.md`; the measurements the design rests on
are in `spikes/`.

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

The two boundaries in the diagram are dependency-cruiser rules. I didn't want to
just trust them, so I broke each one on purpose and confirmed `npm run lint`
exits 1. That's what lets me say "no LLM in the production execution path" as a
fact about the build graph instead of a promise — replay's $0.00 falls out of
it. Discovery cost $0.72 and $0.68 per capability.

The safety posture has a real price, and I want to be upfront about it. Outbound
redaction treats rendered text as content unless something proves it's schema,
which means on a list of thirty customers the planner sees exactly one — the row
the caller named. Discovery gets harder. I took that trade because it also means
the planner can never pick a record nobody gave it.

Perception was the expensive lesson. My first adapter emitted every addressable
element in DOM order and let the planner's 120-element budget take the first N.
It turns out Dolibarr's page header contains exactly 120 addressable elements,
so the planner never saw a single form control. What it did about that is the
part worth reading: it found `dol_hide_topmenu=1` and `optioncss=print` — real
Dolibarr URL parameters nobody told it about — and used them to make the
application render less, so my truncation would stop cutting off the form. When
a capable agent starts routing around your abstraction, the abstraction is the
bug. I rebuilt perception as summarisation — chrome excluded, remaining elements
deterministically ranked — and planner output dropped from 471 to 122
tokens/request while 12 steps of thrashing became 8 and `goal_met`. That 8 is
the count in the shipped transcript, which is the one a reviewer can check.

---

## 2. Artifact schema

A target is not a selector. It's a set of scored candidate signals across six
families, and when the signals don't agree well enough, the resolver refuses
instead of guessing.

`stability` is the field I'd defend hardest: `stable | value_derived |
positional`, assigned by the compiler from live evidence and weighted by the
resolver independently of family. It exists because of a failure I actually
watched. Dolibarr wraps its selects in select2, and the resulting combobox takes
its accessible name from its current value. So a name-keyed locator there is
useless — it invalidates itself the moment the field is filled — and it's
holding live customer data the whole time. The compiler drops `value_derived`
signals at compile time and writes down why in the compile report.

For the contract, I keyed `inputs` and `outputs` as `Record<string, ParamSpec>`
rather than arrays, so a calling agent can look a parameter up by name. Each
entry carries `type`, `required`, and a `sensitivity` (`public | internal |
restricted`) that decides what gets redacted at capture time. `outcomes`
declares the results a caller has to handle that aren't failures. Reviewability
comes from three places: `schema` names the released line, `version` is an
immutable revision, and every `Signal.note` records why the compiler trusted
that signal.

`checkpoint` is `Assertion[]`, and the plural matters. The hand-authored invoice
fixture asserts three things — the URL, the badge reading `Draft`, and
`count_equals` on committed line rows — because the URL alone is satisfied by a
duplicated submit, which is precisely the failure a checkpoint exists to catch.
I'll be honest about the gap here: the compiler currently emits only
`path_matches`, so the shipped artifacts under-assert their own schema.

---

## 3. Determinism & error handling

`ReplayResult` has four arms: `success`, `outcome`, `escalated`, `failure`. I
kept `escalated` separate from `failure` because they route to different people
— one goes to an operator who can act now, the other goes to whoever maintains
the artifact. Resolver refusals split along the same line. `no_candidates_matched`
is drift and fails, because a human taking over can't repair a UI that changed;
re-recording can. `below_min_confidence`, `no_consensus` and `ambiguous_tie` are
ambiguity and escalate, because a human settles those in seconds.

The live replays cover all four arms, including a write that created its own new
invoice — 476 → 477 in the database, where discovery had recorded 475.
`idempotent` is decided per step by one of seven named rules in the compile
report, never inferred from the action kind, and the schema refuses `retry` on a
non-idempotent step as an integrity error. The artifact simply doesn't compile.

The executor had 44 passing unit tests against a fake surface. Running it once
against the real application found five defects none of them could see.

The sharpest one was arithmetic. `minConfidence` was taken from raw
`Signal.confidence`, but resolution scores `confidence × stability ×
familyWeight` — so a positional-only target scored 0.055 against a stored bar of
0.33 and refused the very element it was recorded from. And since
`below_min_confidence` is classified as ambiguity, a compiler arithmetic error
reached an operator as "the automation was unsure, please take over." That one
still bothers me.

The other four were plainer. `Math.max` over matched signals meant corroboration
counted for nothing. Replay never navigated to the entry point, so step 0 ran
the right locator on the wrong page. Element text was capped at 200 characters,
which hid "No record found" sitting at offset ~4200 — and fixing that exposed a
fifth bug underneath it, a 5xx watcher whose pattern matched the rows-per-page
selector. A page-size dropdown, read as a server error.

Three of the five reached the evidence looking like model failures, and from the
transcript alone you can't tell the difference. That's why `planner_truncated`
exists as its own stop reason — it's the mechanism by which the harness
confesses its own faults instead of blaming the model. The same class was still
alive one layer up: perception filters 120 elements per page as chrome, so a
target inside a filtered region produced `no_candidates_matched` — "the
application changed," on a page that hadn't. Truncated observations now get
their own diagnostic.

On determinism itself: `get_customer_summary` replayed 20 times gives 20/20, one
event-sequence shape, identical outputs, zero variance in every resolution
score, wall clock 1,964–2,023 ms. I saw no flake, and I wouldn't read too much
into that — a static page is exactly where a fragile positional locator also
scores perfectly (§7).

---

## 4. Heterogeneity & multi-tenant

This section is design only, and I want the limit stated before the design: the
multi-tenant half is unexercised. The patch vocabulary and its validator exist,
the applier does not, and the shipped v21 overlay is a fixture that has never
been applied to anything.

The domain only ever sees opaque handles. The seam is two terms multiplied —
adapter-declared family weights × resolver-applied stability weights — and the
first term is what a different surface replaces.

The weights come from measurement, not preference; `spikes/` holds the numbers.
0 of ~400 interactive elements carried a generated identifier, which is why
`dom_id` sits at 1.0: when an id is present on these pages, a developer wrote it
by hand. Generated ids do exist here — `ui-id-2` from jQuery UI, select2's
`select2-socid-container` — but the spike excludes them as elements you'd never
target, so the measurement is of targetable elements, not the whole page.
Accessible names were present on ~32% of real nodes and ~90% of those were
ambiguous on a list page, so `ax_role_name` sits at 0.35.

The obvious critique of all this is that Dolibarr's hand-written ids make the
fallback tiers decorative. Rather than argue it, I tested it. With `dom_id` and
`dom_name` zeroed, both capabilities fail — at step 2 (best 0.175 against a bar
of 0.513) and step 0 (0.390 against 0.57). The critique turned out to be half
right. 4 of 9 resolutions in the unmodified baseline were already carried by
fallback tiers — every extract on `label_proximity`, and opening a list row on
`structural_path` alone, at 0.055.

The ablation also corrected this section. Both failures are thresholds, not
missing signals: a fallback matched in each case, but `minConfidence` is
compiled as 60% of the best effective score at record time, which quietly bakes
the recording adapter's weights into the artifact. So a different adapter does
not change only the first term — the stored thresholds encode it too, and an
artifact recorded where ids exist is not portable to a surface without them. The
fix is a bar relative to each target's achievable maximum. That's a schema
change I haven't made, and `evidence/ablation/` holds the runs.

A desktop surface would exercise the same seam. A UIA/AX adapter emits role and
name, has no `dom_id` at all, and `coordinates` becomes a genuine tier rather
than a last resort. The artifact vocabulary wouldn't change — only the declared
weights differ, subject to the same `minConfidence` limit above.

`overlay/v1` patches are keyed on `signalId` rather than family; the shipped
example swaps `search_nom` for a Dolibarr 21 tenant whose list exposes a
combined `sall` field. A tenant patches the base instead of forking it, and
drift shows up as a growing patch list.

---

## 5. Escalation & handoff

Nothing in the browser prevents automation from acting while a human holds the
session. That's not an assumption — the spike measured it. An automated write
landed in a field under the human's hands and Playwright reported success in
15 ms. `isTrusted` doesn't help either, because `page.fill` produces trusted
events indistinguishable from a person's. So ownership is a code invariant or it
doesn't exist, and I built it as one.

The handoff is demonstrated live, not described. A fault proxy deletes the
session cookie mid-flow, the `session_expired` watcher fires, and an
intervention is raised carrying the capability, goal, step, reason, the URL to
return to, and a screenshot taken before control is ceded — one taken afterwards
would contain whatever the human typed. A separate process on its own CDP
connection logs back in and signals handback after 2,770 ms; the run resumes the
same step and completes, with six `ownership_refused` events recorded in that
window.

The defect worth reporting from this work: escalation was structurally
unreachable in exactly the case it exists for. Watchers originally ran only
after an action, and a lapsed session stops the target resolving at all — so the
run went `no_candidates_matched` → drift → fail. It reported "the application
changed" about a session that just needed a login, and never reached the one
person who could have fixed it in seconds. Watchers now run before a refusal is
concluded.

Idle is not done, and the state machine says so: there is no edge from
`HUMAN_IDLE` to `AUTOMATION`, and a test asserts the absence of that edge. The
limit belongs next to the guarantee — the chokepoint enforces ownership for our
executor, not against a second automation someone else attaches to the same
session.

---

## 6. Safety

`irreversible` can never replay unattended, and the refusal message says
approval state is irrelevant so nobody mistakes approval for a workaround. A
capability being discovered is `draft` by definition, which makes unattended
discovery of a write structurally impossible. The allowlist covers hosts, routes
and action kinds, is closed by default, and I kept it out of the artifact on
purpose — it's deployment config, not capability content.

Its reach is narrower than it looks, and I'd rather say that here than have a
reviewer find it. Host and route are only checked for `navigate`; every other
action kind clears on kind alone. A `click` on a link that leaves the permitted
host or route is not caught — and the demo's FAILURE arm is a refused navigate,
which is the easy case. On an application that's mostly links, this is the gap
that matters. The fix is to re-check the resulting URL after any action that can
navigate and refuse on arrival as well as on intent; that needs a post-action
hook the chokepoint doesn't currently have.

Redaction has two boundaries with opposite defaults, and the difference took me
a while to see clearly. Capture-time redaction is an allowlist over keys — it
protects what we keep. Outbound can't work that way, because blinding the
planner defeats the purpose, so on that path a rendered string is content unless
something proves it's schema.

Every leak in this project — nine — was found by grepping output. None by
design. I'm stating that as the limit of the guardrail model rather than a
success story. Each rule was right once written, but a new code path arrives
without the rules and nothing structural notices; an allowlist over keys can't
tell you which paths have been through it. The worst instance makes the point
better than I can: the test proving we never leak an install fingerprint was
itself carrying a real `DOLSESSID_<per-install hash>`, pasted in from a spike
capture because it made the fixture realistic. There's one knowing exception to
the allowlist rule — DOM snapshots are scrubbed by denylist, because an
allowlisted DOM answers nothing worth asking.

---

## 7. Cuts

Some of the schema I cut on purpose. Watchers stay global, because scoping adds
a dimension to every watcher, including the majority — session expiry, 5xx —
that genuinely are global. `profileRef` would let a profile fix propagate to
every artifact, which also means it would change reviewed artifacts silently, so
I left it out.

`compensate?: Step[]` is the gap I feel most. Discovering a write capability is
a write: the demo database holds 20 real draft invoices at capture time, rising
by one per write replay, because every attempt that reached the commit control
committed. I still didn't add it, because a rollback path that has never
executed is a claim, not a capability. Production needs one, or a disposable
tenant.

Recompiling an artifact without re-running turned out to be impossible, which I
found by trying. Capture-time redaction drops `observedText`, which is exactly
what the stability classifier compares against — so an artifact can't be
recompiled from its own evidence, and a compiler fix needs a live re-run. That's
a real cost of the redaction posture, found rather than predicted.

One shipped extract resolves on a positional path alone: the planner couldn't
find the invoice reference on the card, so it sorted the list and read the
newest row. Correct reasoning about the application, fragile locator as a
result — and the artifact carries `NO_STABLE_SIGNAL` to say so, instead of
shipping a confident-looking target.

Running the README verbatim in a clean container found two blockers a familiar
machine can't: a missing browser-install step, and a demo ordering that left
stale handoff state behind.

Three of the six stretch goals are attempted: multi-run stability (§3), approval
via `riskAllowsUnattended()`, canonicalization via `urlPattern()`. Cross-tenant
reuse and the capability catalog are not.

The schema declares more vocabulary than two capabilities exercise, and I'd
rather inventory that than have a reader find it unaided. `Step.precondition` is
used by 0 of 33 steps, `onFail: "escalate"` by 0 of 14; `element_absent`,
`count_at_least` and the `coordinates` family are implemented and tested and
appear in no compiled artifact. `coerce()`'s numeric path is ~50 lines that
every shipped extract returns before reaching, because all four outputs are
`coerce: "string"`. I wrote that vocabulary for flows this pair doesn't contain.

Late in the project I started checking the prose the way I check the code. Six
self-counts drifted across three commits — none of them a measurement, all of
them things the repo can compute about itself — so `npm run verify-claims` now
recomputes them and fails the build on a mismatch. It's the same move
`.dependency-cruiser.cjs` already made for the architecture rules, applied to
the documents.

Not built: the overlay applier, a desktop adapter, a real operator console.
Next, in order: a `minConfidence` relative to each target's achievable maximum
(§4), observation paging as a port operation, and ownership state tagged onto
each captured action.
