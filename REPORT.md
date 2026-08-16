# REPORT

Capability discovery and deterministic replay for legacy web apps, built and run
against a live Dolibarr 23.0.3. Two capabilities discovered by an LLM driving a
real browser, compiled to reviewable artifacts, and replayed five times with no
model in the loop. Longer working notes are in `NOTES.md`; scope status is in
`REQUIREMENTS.md`.

---

## 1. Architecture

Ports and adapters. `src/domain/**` may not import a node builtin, an adapter, or
any npm package except zod; `src/domain/replay/**` may not import
`ports.discovery.ts`. Both are dependency-cruiser rules, so `npm run lint` fails
rather than a reviewer noticing. I verified each by deliberately breaking it and
confirming exit code 1.

The rule that matters most is the second one. **Replay cannot reach the Planner
port**, so "no LLM in the production execution path" is a property of the build
graph. Its recorded cost of $0.00 is a consequence of that, not an observation.
Discovery, measured: **$0.72 and $0.68** per capability, 9 and 10 model requests.
The CLI adds two runtime checks and labels their strength honestly — it deletes
`ANTHROPIC_API_KEY` from its own process and asserts the absence (strong), and
scans the module graph (best-effort, and it reports `INCONCLUSIVE` under ESM
rather than printing a reassuring zero).

Discovery and replay share one enforcement path. `checkDispatchAllowed` is called
by both, so ownership, the allowlist and risk policy cannot be bypassed by adding
a caller. Discovery is not exempt: it is still automation driving a live ERP, and
that a model proposed the action rather than an artifact changes none of it.

Perception is a summarisation problem, not a dump, and that was learned the
expensive way. The adapter emitted every addressable element in DOM order and let
the planner's 120-element budget take the first N. On Dolibarr the header
contains **exactly 120** addressable elements — on both target pages — so the
planner never saw a form control. It responded by finding
`dol_hide_topmenu=1` and `optioncss=print`, real URL parameters it was never told
about, to make the *application* render less so our truncation would stop cutting
off the form. When a capable agent routes around your abstraction, the
abstraction is the bug. Structural chrome exclusion plus deterministic
actionability ranking cut planner output tokens **471 → 122 per request** and
turned 12 steps of thrashing into 7 steps and `goal_met`.

---

## 2. Artifact schema

A target is not a selector. It is a set of scored candidate **signals** across
six families, and the resolver **refuses** rather than guessing: below
`minConfidence`, no consensus, or a tie at the top all return typed refusals.

`stability` is the field I would defend hardest — machine-readable, one of
`stable | value_derived | positional`, assigned by the compiler from live
evidence and applied by the resolver independently of family. It exists because
of a specific failure mode: Dolibarr's select2 names a combobox by its **current
value**, so an accessible name is both useless for targeting (it self-invalidates
the moment the field is filled) and is live customer data. Signals classified
`value_derived` are dropped, not stored, and the compile report records the drop
with its reasoning.

**Watchers are global, not per-step.** Scoping them would add a dimension to
every watcher including the majority — session expiry, 5xx — that genuinely are
global, and those are the highest-value ones. The cost is bounded and loud: a
noisier detector, handled by making `detect` more specific. What would change my
mind is a condition that is a business outcome at one step and normal at another;
that is not expressible today at all.

`ReplayResult` has four arms: `success` with outputs, `outcome`, `escalated`,
`failure`. **`escalated` is separate from `failure` because they route to
different places.** The resolver's refusals split on the same principle:
`no_candidates_matched` is *drift* and fails, because a human taking over cannot
fix a changed UI and re-recording can; `below_min_confidence`, `no_consensus` and
`ambiguous_tie` are *ambiguity* and escalate, because a human settles them in
seconds. Collapsing them would page an operator for problems they have no means
to solve.

Each artifact also carries `idempotent` per step, decided by one of seven named
rules recorded in the compile report — not inferred from action kind, because the
cost of a wrong default is a duplicate invoice.

---

## 3. Determinism & error handling

Five live replays: success with outputs; `NOT_FOUND` as a business **outcome**
rather than a failure; a write that created its own new invoice (476 → 477 in the
database, where discovery had recorded 475); an off-allowlist hard failure with
step/expected/observed and a captured screenshot; and the handoff run in §5.

**The executor had 44 passing unit tests against a fake surface. Running it once
against the real application found five defects none of them could see.**

The sharpest: `minConfidence` was computed from raw `Signal.confidence`, while
resolution scored `confidence × stability × familyWeight`. For a positional-only
target that is **0.055 effective against a stored bar of 0.33** — the target could
not resolve the exact element it was recorded from. It refused itself. And
because `below_min_confidence` is classified as ambiguity, **a compiler
arithmetic error presented to an operator as "the automation was unsure, please
take over."** A human would have looked at a perfectly ordinary page.

Also: `Math.max` over matched signals meant corroboration counted for nothing, so
a `<td>` matching two families tied with its parent `<tr>` matching one. Replay
never navigated to the artifact's entry point, so step 0 evaluated the right
locator on the wrong page. And element text was truncated to 200 characters —
right for identifying an element, wrong for scanning a region — so the
`NOT_FOUND` watcher could never see "No record found" at offset ~4200.

Fixing that last one immediately broke the next: with the body finally visible,
the 5xx watcher's `(50[0-9] |…)` matched the rows-per-page selector
`50 100 250 500 1000`. **A page-size dropdown read as a server error.** That bug
was as old as the profile and unreachable only because the truncation hid it. One
bug can mask another so completely that fixing the first looks like causing the
second.

Three earlier failures had the same shape — a harness defect surfacing in the
evidence as a model failure (`max_tokens` truncation, the element window, a JSON
Schema that disagreed with its own validator). From a transcript the two are
indistinguishable, which is why `planner_truncated` is its own stop reason: not
error-reporting polish, but the mechanism by which the harness confesses.

---

## 4. Heterogeneity & multi-tenant

*Design only — not built, and not padded to look otherwise.*

The `Surface` port is six methods over opaque handles; the domain never sees a
CSS selector, an XPath or an AX node id. The seam is two independent terms
multiplied: **adapter-declared family weights × resolver-applied stability
weights.** The adapter says what its families are worth on its surface; the
compiler judges stability from live evidence; the resolver multiplies. **A
desktop adapter changes only the first term** — UIA has strong `AutomationId`
equivalents, no meaningful structural path and a genuinely useful name tree, so
it ships different weights and every artifact, stability judgement and the
resolver are unchanged.

The weights are measured, and the measurements are committed in `spikes/`. A
spike found **0 of ~400 interactive elements carried a generated identifier**, so a `dom_id` present was hand-written by a developer —
intent, not heuristic, and why it sits at 1.0. Accessible names were present on
**~32%** of real nodes and **~90% of those were ambiguous** on a list page, so
`ax_role_name` sits at 0.35. The vindication is at the far end: **every extract
target the model independently chose resolved on `label_proximity`, with the AX
tree contributing nothing.** The compiler re-derived the spike's conclusion from
live evidence without having read it.

Multi-tenant reuse is `overlay/v1`: a patch keyed on `signalId`, not family. The
shipped example swaps one signal for a tenant on Dolibarr 21 exposing a combined
`sall` field instead of `search_nom` — same field role, different server-rendered
name. Tenants patch rather than fork, and **drift shows as a growing patch
list**: an overlay accumulating patches is an artifact due for re-discovery,
which is a threshold rather than a judgement call.

Not built: the applier. Patches reach `steps[i].target` only, so a tenant whose
error banner differs must fork — exactly what overlays exist to prevent.

---

## 5. Escalation & handoff

**Nothing in the browser prevents automation acting while a human holds the
session.** The spike measured it (`spikes/spike-2-live-session-handoff.md` §5):
an automated write landed in a field under the
human's hands and Playwright reported success in **15 ms**. `isTrusted` does not
help — `page.fill` produces trusted events indistinguishable from a person's, so
attribution cannot come from the event. Ownership is therefore a code invariant
or it does not exist, checked at the chokepoint before every action.

Demonstrated on a live session: a fault proxy deletes the session cookie
mid-flow, the `session_expired` watcher fires, an intervention is raised carrying
capability, goal, step, why it stopped, the URL to come back to and a screenshot;
control is ceded; a separate OS process on its own CDP connection logs back in
with real keystrokes and returns the session; it signals handback after
**2,770 ms**; the run **resumes the same step and completes with outputs**. Six
`ownership_refused` events are recorded in the window — the guard the platform
does not provide, doing its job.

The screenshot is captured *before* control is ceded, because a screenshot is
unredactable and one taken during a human-controlled window contains whatever the
human typed.

The defect worth reporting: **escalation was structurally unreachable in exactly
the case it exists for.** Watchers only ran *after* an action, and a lapsed
session stops the target resolving at all — so `no_candidates_matched` → drift →
*fail*. The run would have reported "the application changed" about a session
that needed logging into, and would never have reached the one person who could
fix it in ten seconds. Watchers are now consulted on a resolver refusal before
drift is concluded.

**Idle is not done.** There is no edge from `HUMAN_IDLE` to `AUTOMATION` in the
machine, and a test asserts the absence rather than some behaviour depending on
it. `awaitHandback` resolves on an explicit signal only; its timeout throws *as a
timeout*, because resuming there would invent consent from silence.

Limit: the chokepoint enforces ownership for *our* executor. It cannot enforce it
against a second automation on the same session, because nothing arbitrates.

---

## 6. Safety

Three layers, and one of them I would not describe as working.

**Policy.** `irreversible` can never replay unattended, and the refusal says
approval state is irrelevant so it is not mistaken for a workaround. A capability
being discovered is `draft` by definition, so unattended discovery of a write is
structurally impossible — recorded live in `policy-refusals.json` every run.
**Allowlist.** Explicit hosts, routes and action kinds, closed by default, no
wildcards, deliberately not artifact content because artifacts stay portable
across tenants on different hosts. Checked before policy: out of bounds is out of
bounds regardless of how the run was approved.

**Redaction, and its limit.** Capture-time redaction is an allowlist over keys and
protects what we *keep*. It says nothing about what we *send* — a different
boundary needing a different rule: outbound, a rendered string is content unless
proven schema, and a `restricted` input never echoes even though the caller
supplied it. Blinding the planner would defeat the purpose, so the default
inverts.

**All seven leaks in this project were found by grepping output. None by design.**
I state that as the guardrail model's limit rather than as a success. The rules
were right each time once written; what fails is that a new code path arrives
without them and nothing structural notices. An allowlist over *keys* cannot
answer which *paths* have been through it. The most embarrassing instance: the
test proving we never leak an install fingerprint was itself carrying a real one
— a live `DOLSESSID_<per-install hash>` pasted in from a spike capture because it
made the fixture realistic. It reappeared two passes later inside a DOM snapshot.
Knowing a rule, encoding it, and testing it are three different things from
applying it to your own working material.

One knowing exception: DOM snapshots are scrubbed by **denylist**, not allowlist.
A snapshot exists to show what was on the page; an allowlisted DOM answers no
question worth asking. So it strips the credential classes this application is
known to emit, remains marked sensitive output, and is captured only on failure
or escalation.

---

## 7. Cuts

**Watcher step-scoping.** Scoping adds a dimension to every watcher including the
global majority. Reconsider when a condition is a business outcome at one step
and normal at another — not expressible today.

**Patches reaching into checkpoints and watchers.** Needs a general
target-addressing path language, a design in its own right.

**`profileRef` on `Capability`.** Profile watchers are injected at compile time
and copied in. A reference would let a profile fix propagate to existing
artifacts — and would also let it change them silently, which is the wrong
default for a reviewed artifact.

**`compensate?: Step[]`.** The strongest gap I found, and deliberately not built.
Discovering a write capability *is* a write: **20 real draft invoices**
accumulated, because every attempt that reached the commit control committed,
including the runs that then failed. Production needs a disposable tenant or a
declared compensating action. I did not add the field because **a rollback path
that has never been executed is a claim, not a capability.**

**Recompile-without-rerun.** Evidence is redacted so thoroughly it cannot serve as
compiler input — `transcript.json` drops the text the stability classifier
compares against — so a compiler fix needs a live re-run. A real tension, not an
oversight.

**`NO_STABLE_SIGNAL` targets.** One extract resolves on a positional path alone:
the planner could not find the invoice reference on the card, so it read the
newest row of a sorted list. Correct reasoning, fragile result — and the artifact
says so out loud rather than shipping a confident locator. An artifact you can
argue with is the deliverable.

**Not built at all:** the overlay applier, a desktop or legacy-frameset adapter, a
real operator console, and multi-tenant beyond the fixture.

**Next, in order.** (1) Tag each captured action with the ownership state at
capture time — attribution currently depends on the window, and the capture stream
cannot distinguish. (2) Observation paging as a port operation; ranking bought the
current goals what they need but the cap is still exceeded on every page. (3)
Extend the distinct-vocabulary rule from `planner_truncated` to `timeout` and
`dead_end`, so the harness keeps confessing.
