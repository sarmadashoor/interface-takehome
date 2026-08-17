# Evidence Manifest

**Written before the discovery runner existed.** This is the file list we intend
to ship and what each file is supposed to prove. The runner is built to produce
these; nothing here was reverse-engineered from whatever the runner happened to
emit. Where a file could not be produced, §4 says so explicitly rather than the
list being quietly trimmed.

Every file is redacted at capture through `src/domain/redaction.ts` — an
allowlist, not a denylist. Restricted-sensitivity values never enter any of them.

---

## 1. Per-goal discovery evidence

One directory per discovery goal, `evidence/<goal-id>/`.

| File | What it proves |
|---|---|
| `transcript.json` | The full perceive → propose → policy → act → observe loop, one entry per iteration: what the planner proposed, whether the proposal validated, whether policy and ownership permitted it, what the surface did, and what changed. This is the primary artifact — the compiler's only input. |
| `proposals.jsonl` | Every raw planner proposal as received, one per line, **before** zod validation. Proves that unvalidated model output was captured for audit but never reached the surface — a rejected line here with no matching `action_dispatched` in the transcript is the proof. |
| `steps.md` | Human-readable narration of the run: step number, intent, action, target description, outcome. The artifact a reviewer actually reads. |
| `stop.json` | Which stopping condition fired (goal met / max steps / timeout / dead-end), at which iteration, and why. Proves the loop is bounded. |
| `redaction-report.json` | Per-event counts of kept / dropped / value-redacted keys. Proves the allowlist ran on every evidence write, and shows what it dropped. |
| `cost.json` | **Amended after the manifest was first written.** Tokens and USD for the discovery run, beside replay's zeros in the same shape. Added because "discovery pays once, replay pays nothing" should be a number in the evidence rather than a claim in the write-up. Recording the amendment rather than back-dating it — a manifest that silently grows to match the output is not a manifest. |

## 2. Compiled artifacts

| File | What it proves |
|---|---|
| `store/<capability-id>.v<N>.json` | The compiled Capability. Emitted to a real store path — this replaces the hand-authored fixture as the source of truth. |
| `evidence/<goal-id>/compile-report.md` | The compiler's reasoning, per step: which SignalValues were observed, which became Signals, the confidence and stability assigned to each and why, the idempotence decision **with its justification**, and which observations became typed outputs. This is what makes an artifact reviewable rather than merely runnable. |
| `evidence/<goal-id>/signal-provenance.json` | Machine-readable form of the same: every minted Signal with its id, family, confidence, stability, and the note text. Lets a reviewer diff two compilations. |

## 3. Cross-cutting

| File | What it proves |
|---|---|
| `evidence/app-profile-injection.json` | Which app-profile watchers were injected into which artifact, and that no capability-local watcher duplicated one. Proves the product-level conditions were not re-discovered per capability. |
| `evidence/policy-refusals.json` | Every action the policy or ownership chokepoint refused, with the reason. Empty is a valid and meaningful result — it means nothing was refused, not that the check was skipped. |
| `evidence/run-summary.md` | Goals attempted, steps taken per goal, stop reason per goal, artifacts emitted, and the planner used. The one-page read. |
| `evidence/perception-report.json` | **Second amendment, added after run 2.** Per observed URL: addressable elements before filtering, how many were excluded as chrome, how many were kept, the consumer's cap, and whether the kept set *still* exceeds it. Added because run 2 failed on a perception limit that no artifact recorded — the transcript showed a planner going in circles and nothing showed why. A truncation that is not measured looks like a model that cannot reason. `stillExceedsCap: true` is a legitimate and expected value; the cap is not raised to make it false. |

## 3b. Replay evidence

One directory per replay run, `evidence/replay/<runId>/`. **Third amendment**,
added when replay first ran against the live application.

| File | What it proves |
|---|---|
| `events.jsonl` | The structured log, appended per event so a crashed run still leaves everything up to the crash on disk. Redacted through the same allowlist as discovery evidence. |
| `result.json` | The structured result: which arm, and for a failure the step / expected / observed. Also records the allowlist in force and the no-model checks, so the run's constraints are legible without re-deriving them. Output VALUES are never written — only their names. |
| `blob-N.png` / `blob-N.html` | The richer signal on failure: full-page screenshot and DOM snapshot. **SENSITIVE.** Captured only on failure and escalation, because a screenshot cannot be redacted. The DOM keeps page content; known session secrets (anti-CSRF tokens) are scrubbed. |
| `diagnostics.json` | What was captured, why, and the sensitivity warning, beside every capture. |

**`a-success` was REGENERATED on 2026-08-17.** Its original capture predated the
`resolver_resolved` event, added with the ablation work, so the oldest replay
directory no longer matched the system that would produce it — a reviewer diffing
a fresh run against it would find four missing events and no way to tell whether
the code or the evidence had moved. Re-run with the same command, same inputs,
same unattended mode: identical arm, identical outputs, identical allowlist, and
resolution scores identical to the stability evidence (0.855, 0.855, 0.055,
0.390). `result.json` also gained the `ablatedFamilies` and `handoff` blocks that
every run has emitted since. Nothing else in the directory changed.

The six runs shipped here are: `a-success` (success with outputs),
`b-not-found` (a `NOT_FOUND` business outcome, deliberately not a failure),
`c-invoice` (a write that created its own new invoice),
`d-allowlist-refusal` (a hard failure with blobs), `e-handoff` (success reached
THROUGH a human — see §3c), and `f-escalated`.

`f-escalated` is the fourth `ReplayResult` arm, and it was missing: the README
documented the command and no directory held its output, so the one arm that
routes to a person was the one arm a reviewer could not read. The session
expires at step 3, the `session_expired` watcher fires, an intervention is
raised with four blobs captured BEFORE control is ceded — and then nobody comes.
Ownership goes `HUMAN_ACTIVE -> HUMAN_IDLE` and stops there, because idle is not
done and there is no edge back to `AUTOMATION`; the run ends `escalated` with 10
refused automation actions in that window. Its handoff record is kept under
`replay-f-escalated/handoff/` rather than in `evidence/handoff/`, which belongs
to the successful handback in §3c and would otherwise have been overwritten by a
run that never got one.

Read `replay-f-escalated/handoff/human-actions.jsonl` with its timestamps: all
17 entries predate the intervention. They are the AUTOMATION's own login, not a
human's — the capture stream attaches at the start of the run and cannot tell
the two apart, which is the `isTrusted` finding from spike-handoff §5 showing up
in the evidence rather than in a spike. The successful handback in §3c records
the same 17 and then 60 more; the difference between a handoff and an
abandonment is exactly those 60.

## 3c. Handoff evidence

`evidence/handoff/` — **fourth amendment**, added when control transfer was first
demonstrated on a live session. One directory, overwritten per run, because an
intervention is a live thing a human is looking at rather than an archive.

| File | What it proves |
|---|---|
| `intervention.json` | What the human was asked to act on: capability, goal, step, why it stopped, where the session was, and the blobs captured **before** control was ceded. |
| `operator-timeline.txt` | The control transfer as the operator saw it: raised, ownership → HUMAN_ACTIVE, handback signalled after N ms, ownership → AUTOMATION. (`.txt`, because `*.log` is gitignored and this is evidence.) |
| `human-actions.jsonl` | Every action the capture stream observed, append-only for the whole run. **Field names and descriptors only** — no values, ever. URLs are redacted. NOTE: the capture stream cannot attribute, so this also contains automation-driven actions; `handback-<id>.json` is the window-scoped authoritative record. |
| `handback-<id>.json` | The actions observed between ceding and handback — what the human did. |
| `human-timeline.json` | What the human process reports having done, as a fidelity baseline against what was observed. |

The paired replay run is `evidence/replay/replay-e-handoff/`, whose
`events.jsonl` carries the full trail including `ownership_refused` entries from
the probe that ran while the human held control.

## 3d. Demonstration evidence

**Fifth amendment**, added when three arguments that had been made in prose were
turned into measurements.

| Directory | What it proves |
|---|---|
| `evidence/ablation/` | Both capabilities replayed with `dom_id` and `dom_name` zeroed in the adapter's declared weights, against baseline runs. Answers the sharpest critique of the design — do the fallback tiers ever carry a flow — with a result that is **partly negative** and a correction to REPORT §4. `README.md` has the analysis; `ablation-results.json` the per-step families and scores. |
| `evidence/stability/` | 20 consecutive replays of the read-only capability: pass rate, per-target resolution variance, wall-clock spread. The write capability was deliberately NOT run 20 times; it was run **once** as the ablation baseline, adding exactly 1 draft invoice, counted in the database. |

Both directories carry per-run `events.jsonl` and `result.json` under `replay/`,
in the same shape as `evidence/replay/`. The event stream now includes
`resolver_resolved` (which family carried a step, and at what score) and
`window_suspect` (a target missed on a filtered observation) — neither existed
before this pass, and neither is reconstructable from the artifact.

## 4. Known gaps

Recorded here rather than omitted, so the list stays honest.

### 4.1 RESOLVED — the planner is now live

This section previously read *"`ANTHROPIC_API_KEY` is not set in this
environment… discovery was driven by a deterministic `ScriptedPlanner`."* That is
no longer true and has been rewritten in place rather than appended to: a
manifest's job is to describe what actually shipped.

The files currently in this directory were produced by
**`anthropic:claude-opus-5`** driving the loop live against Dolibarr 23.0.3.
`run-summary.md` names the planner and `Provenance.model` in each artifact
records `anthropic:claude-opus-5` verbatim.

### 4.2 RESOLVED — perception was truncating to nav chrome

Previously: both goals timed out with zero `extract` steps, because observations
were emitted in DOM order and the first 120 addressable elements on a Dolibarr
page are exactly the contents of `<header id="id-top">`.

Fixed by structural chrome exclusion plus deterministic actionability ranking
(NOTES.md §13). `get_customer_summary` now reaches **`goal_met` in 7 steps with
3 extracts**; `create_draft_invoice` selects the customer and creates the draft
in 2 steps. `perception-report.json` carries the before/after counts.

### 4.3 RESOLVED — the PUA glyph is gone from the artifacts

A private-use accessible name is now REFUSED at mint time, like coordinates
(NOTES.md §13.5). Re-audited: no PUA codepoint appears in `evidence/` or
`store/`.

### 4.4 RESOLVED — `create_draft_invoice` now reaches `goal_met`

Previously it stopped at `dead_end` because `PROPOSAL_JSON_SCHEMA` (handed to the
model) marked `coerce` optional while `ProposalWireZ`/`ActionZ` (which judges the
answer) marked it required. The JSON Schema is now **derived from the zod
mirror** (NOTES.md §15.2), so the two cannot disagree.

Re-run with `GOALS=create_draft_invoice`: **`goal_met` in 7 steps, 3 of 3
requested outputs produced, 0 integrity errors.** `get_customer_summary` was NOT
re-run; its evidence and artifact are preserved from their own run, and
`run-summary.md` marks itself a composite.

### 4.5 PARTLY RESOLVED — `UNKNOWN_OUTPUT_REF`

The compiler now **drops** an extract step whose `action.into` names an output the
goal never requested, with a recorded note, rather than emitting a dangling
reference (NOTES.md §15.3).

**`store/dolibarr.get_customer_summary.v1.json` still carries the 2 errors**: it
was compiled before the fix and goal 1 was not to be re-run. It cannot be
recompiled from its own transcript either — evidence deliberately drops
`observedText`, which the stability classifier needs, so a recompile from the
redacted record would produce a different and worse artifact. Treat that artifact
as **not replayable** until goal 1 is re-run.

### 4.6 PARTLY RESOLVED — record identifiers in recorded URLs

`redactUrl()` now keeps the path and the parameter NAMES and redacts every
parameter VALUE; the compiler's `urlPattern()` follows the same rule for
postcondition patterns (NOTES.md §11.2.1). Applied to `transcript.json`,
`steps.md`, `finalUrl` and `perception-report.json`.

Two residues, both stated rather than swept:

- **`get_customer_summary`'s evidence still contains `socid=32`** — written
  before the fix, and preserved rather than re-run.
- **`create_draft_invoice`'s artifact contains `facid=471` in
  `steps[6].action.path`** — see 4.7.

### 4.7 OPEN — a record id is baked into a navigate step, which breaks replay

`store/dolibarr.create_draft_invoice.v1.json` → `steps[6].action.path` is
`/compta/facture/card.php?facid=471`. The planner navigated back to the invoice
it had just created, by literal URL.

This is not only a leak. **Replaying this capability will navigate to invoice 471
regardless of which invoice that run created**, so the flow is wrong. No
integrity rule catches it today. Redaction is the wrong fix — the compiler needs
to recognise that the id was produced by the commit at step 1 and parameterise
the navigation against it. NOTES.md §15.6(b).

### 4.8 RECORDED — discovery of a write capability writes

**14 real draft invoices, ids 458-471**, created across the run attempts of these
two days and deliberately NOT cleaned up. Every attempt that reached the commit
control committed, including the ones that then failed. Nothing is validated, so
nothing is posted to accounting. NOTES.md §15.7.
