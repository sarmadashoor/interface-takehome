# REQUIREMENTS — the scope contract

One row per requirement from the brief's Section 3, plus the three named
deliverables. **Every task from here closes a row and updates it in the same
pass.**

Rules for this file:

- **Accurate, not generous.** A row is `DONE` only when the linked evidence
  demonstrates the requirement *without a caveat spoken aloud*. Where a
  requirement has several bullets, a missing bullet makes the row `PARTIAL` even
  if the rest is strong — the sub-tables say which bullet.
- Every row names a **file path or code path**, not a description.
- Open defects live in `NOTES.md` and `evidence/MANIFEST.md` §4. This file points
  at them; it does not restate them.

Status key: `DONE` · `PARTIAL` · `NOT STARTED`

---

## Summary

| # | Requirement | Status |
|---|---|---|
| 3.1 | Goal-driven agent loop | **`PARTIAL`** |
| 3.2 | Structured artifact | **`PARTIAL`** |
| 3.3 | Deterministic replay | **`PARTIAL`** |
| 3.4 | Safety & policy guardrails | **`PARTIAL`** |
| 3.5 | Evidence / observability | **`PARTIAL`** |
| 3.6 | Human-in-the-loop escalation & handoff | **`PARTIAL`** |
| 3.7 | Design for heterogeneity & scale | **`NOT STARTED`** |
| D1 | `README.md` | **`PARTIAL`** |
| D2 | `REPORT.md` | **`NOT STARTED`** |
| D3 | `/evidence/` | **`PARTIAL`** |

**Nothing is `DONE`.** Three findings dominate the shortfall and each blocks
several rows at once:

1. **Replay has never run against the live app.** The executor is complete and
   heavily tested, but only against a fake surface. There is no replay CLI. This
   alone blocks 3.3, most of 3.5, the exercised half of 3.6, and D3.
2. **There is no domain/route/action-type allowlist.** 3.4's first bullet is not
   implemented at all — not partially, not elsewhere.
3. **REPORT.md does not exist**, which is the entirety of 3.7 and D2.

---

## 3.1 Goal-driven agent loop · `PARTIAL`

| bullet | state | evidence |
|---|---|---|
| Accept a goal + a target as **input** | **MISSING** | goals are hard-coded consts `GOAL_SUMMARY` / `GOAL_INVOICE` in `tools/discover.ts:62,132`. `GOALS=<id>` only *selects* between the two; nothing accepts a goal from outside the source file. |
| LLM-driven observe → decide → act against a live surface | `DONE` | `src/domain/discovery/runner.ts`, `src/adapters/anthropic/AnthropicPlanner.ts`; four live runs, both goals reach `goal_met` — `evidence/run-summary.md` |
| Stopping conditions (max steps, timeout, dead-end) | `DONE` | `StopReason` in `runner.ts:69` — `goal_met`, `max_steps`, `timeout`, `dead_end`, `planner_truncated`. **All five observed live**, not just implemented — `evidence/*/stop.json`, NOTES.md §12–§15 |
| Actually interacts with a real UI | `DONE` | `src/adapters/playwright/PlaywrightSurface.ts` — click/fill/select/navigate/read/waitFor against Dolibarr 23.0.3; 14 real invoices created as a side effect (`MANIFEST.md` §4.8) |
| Bias toward an approach that survives a poor DOM | `PARTIAL` | Designed for: six scored signal families, adapter declares weights and the resolver applies stability weights (`src/adapters/playwright/weights.ts`, `src/domain/resolver.ts`), AX names come from the real CDP tree not the DOM, `coordinates` exists as a last-resort family. **But every family actually carrying the two flows is DOM-derived**, and the claim is untested against a non-DOM surface. The seam is real; the bias is argued, not demonstrated. |

**To close:** accept a goal from a file or argv; state the non-DOM claim as design
in REPORT.md §1 rather than as a demonstrated property.

---

## 3.2 Structured artifact · `PARTIAL`

| bullet | state | evidence |
|---|---|---|
| Typed, serializable artifact after a successful run | `DONE` | `store/dolibarr.get_customer_summary.v1.json`, `store/dolibarr.create_draft_invoice.v1.json`; zod-validated on emit |
| Ordered steps / actions | `DONE` | `steps[]` with `index`, 7 steps each |
| How each target is identified, **with reasoning about robustness** | `DONE` — the strongest row in the ledger | every stored Signal carries `confidence`, `stability` and a prose `note`; `evidence/*/compile-report.md` gives per-step reasoning and records *dropped* families with grounds (`ax_role_name(value_derived)`, `coordinates`, `ax_role_name(private-use-glyph)`); `evidence/*/signal-provenance.json` is the machine-readable form |
| Typed input parameters | `DONE` | `contract.inputs` — `customerRef`, bound from the goal parameter, value never stored (`compileFlow.ts` inputs pass) |
| Typed outputs and their shape | `DONE` | `contract.outputs` with `type`/`required`/`sensitivity`; an output the run reached but could not read is declared `required:false` rather than dropped or forced |
| Checkpoint / success condition | `DONE` | `checkpoint[]` on both artifacts |
| Versioned | `DONE` | `version: 1`, `store/<id>.v<N>.json`, plus a tenant overlay format (`overlay/v1`) at `fixtures/legacy-hand-authored/dolibarr.get_customer_summary.v21.overlay.json` |
| Reviewable by a human **and** a calling agent | `DONE` | JSON contract for the agent; `compile-report.md` for the human |
| **Captures a *reusable* flow** | **DEFECTIVE on one of two artifacts** | `create_draft_invoice` bakes `facid=471` into `steps[6].action.path` — replay navigates to that specific invoice regardless of which one it created. `MANIFEST.md` §4.7 |

Graded `PARTIAL` on the last row alone. The schema and the emission machinery are
complete; one of the two artifacts they produced is not reusable, and "reusable
flow" is the requirement's own wording.

Also open: `get_customer_summary` carries 2 `UNKNOWN_OUTPUT_REF` integrity errors
(compiled before the fix, `MANIFEST.md` §4.5) and a pre-`redactUrl` checkpoint
pattern containing `socid=:id`.

**To close:** compiler dataflow so a value produced by an earlier step is
parameterised rather than literal; re-run both goals.

---

## 3.3 Deterministic replay · `PARTIAL` — the weakest area

| bullet | state | evidence |
|---|---|---|
| Replay a saved artifact **without invoking the LLM** | `DONE` *structurally* | `src/domain/replay/executor.ts` (615 lines). `.dependency-cruiser.cjs` forbids `src/domain/replay/**` from importing `ports.discovery.ts`, so this is a build failure rather than a convention — and it is why replay's recorded cost is a structural zero, not an observed one (`src/domain/cost.ts`) |
| Stable element targeting | `DONE` | `src/domain/resolver.ts` — scored multi-family resolution with `minConfidence`, `require_consensus`, and typed refusals |
| Verify the checkpoint | `DONE` | `executor.ts` checkpoint evaluation; an *inconclusive* checkpoint escalates rather than reporting a bug |
| Return declared outputs | `DONE` | executor output binding; `test/executor.test.ts` |
| Distinguish business outcome / recoverable / hard failure | `DONE` in design and unit tests | four result arms — `success`, `outcome`, `escalated`, `failure`; watcher `classify` drives the split; `recovery.onExhausted` decides fail-vs-escalate; refusal triage sends `no_candidates_matched` → drift → `failure` and `below_min_confidence`/`no_consensus`/`ambiguous_tie` → ambiguity → `escalated` (NOTES.md §2) |
| Structured result with step / expected / observed | `DONE` in unit tests | `test/executor.test.ts` (44 tests) |
| **Actually replayed against the live application** | **MISSING** | there is no replay CLI in `tools/` (only `discover.ts` and `validate-fixtures.ts`) and no replay run in `evidence/`. Every one of the 44 executor tests runs against `test/fakes/FakeSurface`. |

**This is the honest headline: the production execution path has never executed
under production conditions.** The design is complete and the tests are thorough,
but a replay adapter binding the executor to `PlaywrightSurface` was never
written, so nothing here has met a real page. It is also the single largest
blocker in the ledger — it holds down 3.3, 3.5, 3.6 and D3 simultaneously.

**To close:** `tools/replay.ts` binding `executor.ts` to `PlaywrightSurface`;
replay both stored artifacts; capture the logs into `/evidence/`.

---

## 3.4 Safety & policy guardrails · `PARTIAL`

| bullet | state | evidence |
|---|---|---|
| **Explicit, configurable allowlist** of permitted domains/routes and allowed action types; the agent must not act outside it | **MISSING ENTIRELY** | no such construct exists. `baseUrl` in `PlaywrightSurfaceOptions` is configuration, not a constraint — nothing rejects a `navigate` to another host, and no action kind is gated by policy. Not partially implemented; absent. |
| Distinguish safe/reversible from risky/irreversible and handle the risky class conservatively, **with justification** | `DONE` | `src/domain/policy.ts` + `src/domain/chokepoint.ts`. `irreversible` can **never** replay unattended — approval state is explicitly irrelevant, and the refusal message says so, so approval is not mistaken for a workaround. `reversible_write` needs `approval === "approved"`. Enforced at ONE chokepoint used by both replay and discovery, so it cannot be bypassed by adding a caller. Demonstrated live, not just asserted: `evidence/policy-refusals.json` records the write goal refused unattended on every run. `test/policy.test.ts` |
| Never persist secrets or raw sensitive data into artifacts or logs; redact appropriately | `PARTIAL` | Strong design: allowlist over keys (not a denylist), applied at **both** capture and outbound boundaries with different rules for each; `restricted` inputs never echo even to the planner; hashing explicitly rejected because low-entropy fields are brute-forceable back to the value. `src/domain/redaction.ts`, `test/redaction.test.ts`, `test/outbound.test.ts`. **But two record identifiers are in shipped output** — `socid=32` in evidence (`MANIFEST.md` §4.6) and `facid=471` in an artifact (§4.7) — and all four historical leaks were caught by grepping output, not by design (NOTES.md §11.2.1). |

**To close:** an `AppProfile`-level allowlist (permitted origins, route prefixes,
permitted action kinds) enforced at the same chokepoint the ownership and policy
checks already use — the seam exists, the rule does not.

---

## 3.5 Evidence / observability · `PARTIAL`

| bullet | state | evidence |
|---|---|---|
| Structured log of what the agent did **and why** | `DONE`, and beyond the ask | per goal: `transcript.json` (per-iteration proposal, policy verdict, action, result, what changed), `proposals.jsonl` (raw model output *before* validation), `steps.md`, `stop.json`, `redaction-report.json`, `cost.json`, `compile-report.md`, `signal-provenance.json`; cross-cutting `run-summary.md`, `policy-refusals.json`, `app-profile-injection.json`, `perception-report.json`. All 21 listed in `evidence/MANIFEST.md`, written *before* the runner existed |
| **At least one richer signal on failure** (screenshot, DOM snapshot, or trace) | **MISSING** | `EvidenceBlob` and `Evidence.capture()` are defined in `src/domain/ports.ts:186` with the right caveat (screenshots are unredactable, so never capture during a human-controlled window) — but **no adapter implements the port and no blob was ever captured.** Playwright's `page.screenshot()` and tracing are unused; grep confirms zero references outside the port definition. |

The "why" half is unusually well covered — including three artifacts that exist
specifically because a failure was otherwise unexplainable (`perception-report.json`,
`cost.json`, `planner_truncated`). The "richer signal on failure" half is absent.

**To close:** a `PlaywrightEvidence` adapter capturing a screenshot + DOM snapshot
on `failure`/`escalated`, exercised by the replay run 3.3 needs anyway.

---

## 3.6 Human-in-the-loop escalation & handoff · `PARTIAL`

| bullet | state | evidence |
|---|---|---|
| Detect a stuck/blocked state and raise an intervention request with enough context | `PARTIAL` | The executor detects and escalates, returning `{status:"escalated", interventionId, step, reason, evidence}` (`executor.ts:216`), and `InterventionContext` carries capability, goal, step, state and reason. **But no adapter implements `Operator`** — the port has no implementation anywhere in `src/adapters/` or `tools/`, so no intervention has ever actually been raised. |
| Human operates the **same live session**, then hands back | `PARTIAL` | Proven real in `~/spike-handoff`: the page handle survives 3 navigations, handback measured at 182ms, human actions captured as field identifiers only. The capture half is shipped — `PlaywrightSurface.create()` installs `addInitScript` + `exposeBinding` **at context creation**, because listeners attached via `page.evaluate` die on the first navigation (proven in the spike), and there is deliberately no way to construct the surface without capture. The control-transfer half is not wired into the main repo. |
| Preserve context and evidence across the handoff; record what the human did | `PARTIAL` | `HumanAction` records field names and descriptors, never values — `Operator.recordHumanActions()` is defined; `PlaywrightSurface.onHumanAction` feeds it. Never exercised end-to-end. |
| Pause, cede control, resume; know who is in control | `DONE` in the model, unexercised in a run | `src/domain/ownership.ts` — a real state machine with, deliberately, **no `HUMAN_IDLE → AUTOMATION` edge**, because a human reading a screen is idle, not done. `checkAutomationMayAct` is called from the same single chokepoint as the policy check. `test/ownership.test.ts` (9 tests) |
| Operator UI may be mocked; **mechanism and control-transfer model must be real** | `PARTIAL` | The mechanism was demonstrated real in the spike and the model is fully specified; neither is exercised in the shipped repo. |

**The honest finding to carry into REPORT.md §5:** spike-handoff showed *nothing
prevents automation acting while a human holds the session* — it wrote into a
field mid-edit successfully in 15ms — and that `isTrusted` does not distinguish
automation from human. The ownership machine encodes the right rules and the
chokepoint enforces them for **our** executor. It cannot enforce them against a
second automation on the same session. That is a limit of the approach, not a
missing feature.

**To close:** a mock `Operator` adapter plus one live run that escalates, hands
off, records human actions, and resumes.

---

## 3.7 Design for heterogeneity & scale · `NOT STARTED`

Explicitly a **write-up** requirement, and `REPORT.md` does not exist. The
material is largely in place, which is why this is `NOT STARTED` rather than
blocked:

| sub-requirement | material that exists |
|---|---|
| Surface abstraction — extending from web to legacy-web / desktop | `Surface` port is six methods over opaque handles; the domain never sees CSS, XPath or an AX node id. `SurfaceProfile` makes each adapter declare its own `familyWeights` **and** the families it cannot obtain at all |
| The seam between "how we perceive/act" and "the recorded flow" | This is the sharpest available answer: **adapter-declared family weights × resolver-applied stability weights.** The adapter reports what it can see and how much its families are worth *on this surface*; the compiler judges stability from live evidence; the resolver multiplies them. A desktop adapter changes the first term only. `src/adapters/playwright/weights.ts`, `src/domain/resolver.ts`, `test/weighting.test.ts` |
| Multi-tenant reuse without re-recording | `CapabilityOverlay` (`overlay/v1`) — a per-tenant patch keyed on `signalId`, e.g. the shipped Dolibarr-21 overlay swapping `search_nom` for `sall`: *"same field role, different server-rendered name — a signal swap, not a different capability"* |
| Per-tenant / version drift detection | Refusal triage: `no_candidates_matched` → `drift` → **failure**, deliberately *not* escalation, because a human taking over cannot fix a changed UI and re-recording can. `AppIdentity.versionObserved` is recorded per run. NOTES.md §2 |

Known weaknesses to state rather than hide: overlays can patch step signals but
**not** signals inside checkpoints or watchers (NOTES.md §7.2), and watchers
cannot be scoped to individual steps (§7.1).

**To close:** write REPORT.md §4.

---

## Deliverables

### D1 — `README.md` · `PARTIAL`

Exists and its architecture section is accurate and useful (the three enforced
rules, the layout map, the commands). **Stale in four material ways, all of which
understate the project:**

| location | says | actually |
|---|---|---|
| lines 4–6 | *"this repo is the domain core only … **No Playwright, no LLM calls**"* | there is a Playwright adapter and a live Anthropic planner; four live runs are in `evidence/` |
| line 13 | *"`npm run check` runs **183 tests**"* | **257 tests**, 13 files |
| — | no mention of `DOLIBARR_USER` / `DOLIBARR_PASS` | required since credentials were externalised (NOTES.md §16); the tools now throw without them |
| — | no pointer to the live-run results | `evidence/run-summary.md` |

A reader following it today would conclude the discovery half does not exist, and
would fail to run the tools.

### D2 — `REPORT.md` · `NOT STARTED`

Does not exist. **Required headings, exactly and in order:**

| # | heading | source material | readiness |
|---|---|---|---|
| 1 | Architecture | `REPORT-notes.md` §1 | SOLID |
| 2 | Artifact schema | §2 | SOLID |
| 3 | Determinism & error handling | §3 | SOLID design, **must state replay never ran live** |
| 4 | Heterogeneity & multi-tenant | §4 | SOLID |
| 5 | Escalation & handoff | §5 | SOLID design, unexercised |
| 6 | Safety | §6 | SOLID on two of three bullets, **must state the allowlist is absent** |
| 7 | Cuts | §7 | SOLID — the richest section |

`REPORT-notes.md` is re-keyed to exactly these seven headings.

### D3 — `/evidence/` · `PARTIAL`

Required contents, per the brief:

| required | state |
|---|---|
| A saved example artifact | `DONE` — two, in `store/`, both zod-valid |
| Logs from a **discovery** run | `DONE` — 21 files across two goals, both `goal_met`, every file listed in `MANIFEST.md` |
| Logs from a **replay** run | **MISSING** — replay has never run against the live app (3.3) |
| Ideally, one replay hitting an error or exceptional state | **MISSING** — same cause |

The discovery half is thorough and the manifest was written before the runner
existed, with both later additions recorded as dated amendments rather than
back-dated. The replay half does not exist.

Open findings against what is there: `MANIFEST.md` §4.5 (2 integrity errors),
§4.6 (`socid=32` residue), §4.7 (baked `facid=471`, breaks replay), §4.8 (14 real
draft invoices, ids 458–471 — a property of discovering a write capability, not a
defect).

---

## Cross-cutting state, for reference

Not requirements — standing facts a row can rely on without re-verifying.

| | |
|---|---|
| `npm run check` | 0 dependency violations (48 modules / 150 deps), typecheck clean on both projects, **257 tests** |
| Architecture guards | verified by deliberately breaking each and confirming exit code 1 — NOTES.md §5 |
| Version control | `d5f54dc` initial, `568ee8e` ledger; tree clean, **no remote** |
| Credentials | none in the tree; swept pre-commit — NOTES.md §16 |
| Live app | Dolibarr 23.0.3, `localhost:8080`, arm64-native containers |
| Planner | `anthropic:claude-opus-5`, `effort: medium`, `max_tokens: 16000` |
