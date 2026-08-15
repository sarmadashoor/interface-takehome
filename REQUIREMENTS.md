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
| 3.1 | Goal-driven agent loop | **`DONE`** |
| 3.2 | Structured artifact | **`DONE`** |
| 3.3 | Deterministic replay | **`DONE`** |
| 3.4 | Safety & policy guardrails | **`DONE`** |
| 3.5 | Evidence / observability | **`DONE`** |
| 3.6 | Human-in-the-loop escalation & handoff | **`DONE`** |
| 3.7 | Design for heterogeneity & scale | **`NOT STARTED`** |
| D1 | `README.md` | **`PARTIAL`** |
| D2 | `REPORT.md` | **`NOT STARTED`** |
| D3 | `/evidence/` | **`DONE`** |

Seven rows closed so far. The three findings that had been holding down most
of the ledger are resolved: replay now runs against the live application, the
allowlist exists and is enforced at the single chokepoint, and a richer signal is
captured on failure.

**What remains is entirely the write-up:**

1. **3.7 and D2 are the same missing file.** `REPORT.md` does not exist.
2. **D1** — `README.md` is stale.

---

## 3.1 Goal-driven agent loop · `DONE`

| bullet | state | evidence |
|---|---|---|
| Accept a goal + a target as **input** | `DONE` | `tools/discover.ts` — `--goal <id>` selects a registered goal, `--goal-file <path>` supplies one wholesale so a goal the repository has never seen can be run without editing source, `--entry <path>` overrides the target entry point for either. The two shipped goals stay registered because the evidence refers to them by name. |
| LLM-driven observe → decide → act against a live surface | `DONE` | `src/domain/discovery/runner.ts`, `src/adapters/anthropic/AnthropicPlanner.ts`; both goals reach `goal_met` — `evidence/run-summary.md` |
| Stopping conditions (max steps, timeout, dead-end) | `DONE` | `StopReason` in `runner.ts` — `goal_met`, `max_steps`, `timeout`, `dead_end`, `planner_truncated`. **All five observed live**, not merely implemented — NOTES.md §12–§15 |
| Actually interacts with a real UI | `DONE` | `src/adapters/playwright/PlaywrightSurface.ts` against Dolibarr 23.0.3; real invoices created as a side effect |
| Bias toward an approach that survives a poor DOM | `DONE` as design, stated as design | Six scored families; the adapter declares its own `familyWeights` **and** the families it cannot obtain; AX names read from the real CDP tree rather than approximated; `coordinates` retained as a last resort. Every family carrying these two flows is DOM-derived, so the bias is **argued, not demonstrated** — REPORT.md §1 must say so rather than implying a non-DOM surface was tested. |

---

## 3.2 Structured artifact · `DONE`

| bullet | state | evidence |
|---|---|---|
| Typed, serializable artifact after a successful run | `DONE` | `store/dolibarr.get_customer_summary.v1.json`, `store/dolibarr.create_draft_invoice.v1.json` — both zod-valid, **0 integrity errors** |
| Ordered steps / actions | `DONE` | `steps[]` with contiguous `index` |
| How each target is identified, **with reasoning about robustness** | `DONE` — the strongest row | every stored Signal carries `confidence`, `stability` and a prose `note`; `evidence/*/compile-report.md` gives per-step reasoning and records *dropped* families with grounds (`ax_role_name(value_derived)`, `coordinates`, `ax_role_name(private-use-glyph)`) |
| Typed input parameters | `DONE` | `contract.inputs`, bound from the goal parameter; the value itself is never stored |
| Typed outputs and their shape | `DONE` | `contract.outputs` with `type`/`required`/`sensitivity` |
| Checkpoint / success condition | `DONE` | `checkpoint[]` on both artifacts, verified live in replay (a) and (c) |
| Versioned | `DONE` | `version: 1`, `store/<id>.v<N>.json`, plus the `overlay/v1` tenant patch format |
| Reviewable by a human **and** a calling agent | `DONE` | JSON contract for the agent, `compile-report.md` for the human |
| Captures a **reusable** flow | `DONE` | The baked `facid` is gone. `Step.capture` (schema v1.2, additive) records a value the step produces; `navigate.path` references it as `{facid}`. Proved live: replay (c) created invoice **477** and navigated to its own record, where discovery had recorded 475. `MAX(rowid)` checked in the database, not inferred from the log. NOTES.md §17.1 |

---

## 3.3 Deterministic replay · `DONE`

| bullet | state | evidence |
|---|---|---|
| Replay a saved artifact **without invoking the LLM** | `DONE` | `tools/replay.ts`. Three claims of differing strength, labelled as such: `.dependency-cruiser.cjs` forbids `src/domain/replay/**` from importing `ports.discovery.ts` (structural, the real guarantee); `ANTHROPIC_API_KEY` is deleted from the process and its absence asserted (strong, runtime); a module-graph scan that reports **INCONCLUSIVE under ESM** rather than pretending to pass. NOTES.md §17.4 |
| Stable element targeting | `DONE` | `src/domain/resolver.ts`. Two live-only defects fixed: `minConfidence` now lands on the resolver's own scale, and corroboration breaks a tie. NOTES.md §17.1 (1) and (2) |
| Verify the checkpoint | `DONE` | checkpoint evaluated and passed in replays (a) and (c) |
| Return declared outputs | `DONE` | (a) `customerCode`; (c) `invoiceRef`, `invoiceType`, `invoiceDate` |
| Distinguish business outcome / recoverable / hard failure | `DONE`, **demonstrated live** | (b) returns `OUTCOME NOT_FOUND` from the `no_matching_record` watcher rather than a failure — the arm the requirement singles out. (d) returns a hard `FAILURE`. Watcher `classify` drives the split; refusal triage sends drift → `failure` and ambiguity → `escalated` |
| Structured result with step / expected / observed | `DONE` | (d): step `-1`, expected *"the action to be inside the configured allowlist"*, observed *"navigate to route \"/societe/list.php\" matches no permitted prefix (permitted: /compta/)"* — `evidence/replay/replay-d-allowlist-refusal/result.json` |
| **Actually replayed against the live application** | `DONE` | four runs under `evidence/replay/`, each with `events.jsonl` and `result.json` |

**Five defects were found only by running it live**, against an executor that had
44 passing unit tests on a fake surface. NOTES.md §17.1.

---

## 3.4 Safety & policy guardrails · `DONE`

| bullet | state | evidence |
|---|---|---|
| **Explicit, configurable allowlist** of permitted hosts/routes and action kinds; the agent must not act outside it | `DONE` | `ActionAllowlist` in `src/domain/chokepoint.ts`, configured in `config/allowlist.json`, enforced at `checkDispatchAllowed` — the single door replay and discovery both pass through. Closed by default, exact host match including port, no wildcards. Deliberately **not** artifact content: an artifact is portable across tenants on different hosts. Order is ownership → allowlist → policy, so approving harder cannot reach past it. `test/allowlist.test.ts` (22 tests) |
| …demonstrated on a live run, not only in a unit test | `DONE` | replay (d), refused at the entry navigation: `allowlist_refused` in `evidence/replay/replay-d-allowlist-refusal/events.jsonl` |
| Distinguish safe/reversible from risky/irreversible, handle the risky class conservatively, **with justification** | `DONE` | `src/domain/policy.ts`. `irreversible` can **never** replay unattended and the refusal says approval is irrelevant, so approval is not mistaken for a workaround. Demonstrated live every discovery run — `evidence/policy-refusals.json` |
| Never persist secrets or raw sensitive data into artifacts or logs; redact appropriately | `DONE` | Allowlist over keys at capture, proof-obligation on rendered strings outbound, `restricted` never echoes, hashing rejected as brute-forceable. Record ids are out of URLs (`redactUrl`, `urlPattern`). **New:** live anti-CSRF tokens found in DOM snapshots and scrubbed — `scrubSecrets()`, NOTES.md §17.5. `test/redaction.test.ts`, `test/outbound.test.ts` |

---

## 3.5 Evidence / observability · `DONE`

| bullet | state | evidence |
|---|---|---|
| Structured log of what the agent did **and why** | `DONE`, and beyond the ask | Discovery: 21 files listed in `evidence/MANIFEST.md`, written before the runner existed. Replay: `evidence/replay/<runId>/events.jsonl` (step_started, action_dispatched, watcher_fired, postcondition_evaluated, checkpoint_evaluated, resolver_refused, allowlist_refused, capture_recorded, diagnostics_captured, run_finished) plus `result.json` |
| **At least one richer signal on failure** (screenshot, DOM snapshot, or trace) | `DONE`, **and it actually fired** | `src/adapters/playwright/PlaywrightEvidence.ts`. Replay (d) captured `blob-1.png` (219KB full-page screenshot) and `blob-2.html` (135KB DOM snapshot) plus `diagnostics.json`. The domain decides **when** (failure and escalation only — a screenshot cannot be redacted); the adapter decides **what**. This is why the port needed `captureDiagnostics` alongside `capture`: `capture` takes bytes, and the domain has no browser, so it had zero callers |

---

## 3.6 Human-in-the-loop escalation & handoff · `DONE`

Demonstrated end to end on a live session: `evidence/replay/replay-e-handoff/`
and `evidence/handoff/`.

| bullet | state | evidence |
|---|---|---|
| Detect a stuck/blocked state and raise an intervention with enough context | `DONE` | `evidence/handoff/intervention.json` carries capability, **goal**, step, why it stopped, `currentUrl`, and the screenshot + DOM snapshot refs. The detection needed a fix: watchers only ran AFTER an action, so a lapsed session — which stops the target resolving at all — was misfiled as drift and *failed* instead of escalating. NOTES.md §18.1 |
| …carrying the current state | `DONE` | `currentUrl` plus `blob-1.png` / `blob-2.html`, captured **before** control is ceded — a screenshot taken during a human-controlled window would contain what the human typed (spike-handoff §7) |
| Human operates the **same live session**, then hands back | `DONE` | `tools/human.ts` — a separate OS process on its own CDP connection to the same browser, driving real keystrokes so events arrive `isTrusted: true`. It logs in, returns the session to `currentUrl`, sits idle, then signals |
| Pause → cede → resume on the same session | `DONE` | `control_ceded` → `control_resumed` in `events.jsonl`; the run resumed at step 3 and completed `SUCCESS` with outputs. The step is retried from the top, and handbacks get an attempt budget separate from `Step.retry` |
| **An action refused while the human held control** | `DONE` | 6 × `ownership_refused` — `"human holds the session (state HUMAN_ACTIVE)"`. The ownership probe asks the same `checkDispatchAllowed` every real action asks. This is the guard spike-handoff §5 proved the platform does not provide: an automated write landed in a field under the human's hands in 15ms and Playwright reported success |
| Record what the human did | `DONE` | `evidence/handoff/handback-int-1.json` (10 actions) and a `human_actions_recorded` event. **Field names and descriptors only** — `HumanAction` has nowhere to put a value by construction, because keystrokes ARE the value. Evidence records field NAMES but not descriptors: a descriptor falls back to the element's own text, which on a list row is the record |
| Know who is (or should be) in control | `DONE` | `src/domain/ownership.ts`, checked FIRST at the chokepoint, ahead of allowlist and policy. **No edge from `HUMAN_IDLE` to `AUTOMATION`** — a test asserts the absence. `awaitHandback` resolves only on the explicit sentinel; its timeout throws as a timeout rather than inventing consent from silence |
| Operator UI may be mocked; mechanism and control-transfer model must be **real** | `DONE` | Mocked: the console (a directory of files). Real: the state machine and its enforcement, the shared live session across two independent CDP clients, capture that survives navigation, explicit-signal handback with an idle backstop, pause/resume of an in-flight run, and the fault. NOTES.md §18.7 |
| The fault that makes it non-contrived | `DONE` | `FaultProxySurface` — a Surface **decorator**, so the domain has no "are we testing" branch. Deletes the session cookie; Dolibarr's next response is the login form. Session expiry is close to the only condition a human can actually fix on the same session, which is why it is the right one to demonstrate with |

**Known limit, to carry into REPORT.md §5:** the chokepoint enforces ownership
for *our* executor. It cannot enforce it against a second automation on the same
session, because nothing in the browser arbitrates. A property of the approach,
not a missing feature.

Filed, not fixed (NOTES.md §18.8): `human-actions.jsonl` is append-only across
the whole run and so also contains automation-driven actions — the capture stream
cannot attribute, so only the ownership window separates them.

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

### D3 — `/evidence/` · `DONE`

Required contents, per the brief:

| required | state |
|---|---|
| A saved example artifact | `DONE` — two in `store/`, both zod-valid with **0 integrity errors** |
| Logs from a **discovery** run | `DONE` — 21 files across two goals, both `goal_met`, every file listed in `MANIFEST.md` |
| Logs from a **replay** run | `DONE` — `evidence/replay/replay-{a-success,b-not-found,c-invoice,d-allowlist-refusal}/` |
| Ideally, one replay hitting an error or exceptional state | `DONE` — **two**: (b) an exceptional-but-expected state (`NOT_FOUND` business outcome) and (d) a hard failure with a captured screenshot and DOM snapshot |

Previously-open findings are closed: the baked `facid` (was §4.7) is
parameterised, the `UNKNOWN_OUTPUT_REF` errors (was §4.5) are gone with the
artifacts recompiled, and record ids are out of recorded URLs (was §4.6).

Still recorded, as a property rather than a defect: **discovering and replaying a
write capability writes.** Invoice ids now run to 477; (c) created one on purpose,
and every earlier attempt that reached the commit control also committed.

---

## Cross-cutting state, for reference

Not requirements — standing facts a row can rely on without re-verifying.

| | |
|---|---|
| `npm run check` | 0 dependency violations (57 modules / 209 deps), typecheck clean on both projects, **301 tests** |
| Architecture guards | verified by deliberately breaking each and confirming exit code 1 — NOTES.md §5 |
| Version control | tree clean, **no remote** |
| Credentials | none in the tree; swept pre-commit — NOTES.md §16 |
| Live app | Dolibarr 23.0.3, `localhost:8080`, arm64-native containers |
| Replay | `npx tsx tools/replay.ts <capability-id> [key=value ...] [--allowlist path] [--mode ...]` |
| Allowlist | `config/allowlist.json`; `config/allowlist-restricted.json` demonstrates a refusal |
| Handoff demo | `npx tsx tools/human.ts &` then `npx tsx tools/replay.ts <id> --mode attended --fault session-expiry@4` |
| Planner | `anthropic:claude-opus-5`, `effort: medium`, `max_tokens: 16000` |
