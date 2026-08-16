# interface-takehome

Capability discovery and deterministic replay for legacy web apps. An LLM drives
a real browser once to discover a flow; the flow compiles to a reviewable,
typed artifact; replay executes that artifact with **no model in the loop**.

Built and run against a live **Dolibarr 23.0.3**. Start with `REPORT.md` for the
design, `REQUIREMENTS.md` for scope status, `NOTES.md` for the full working
record, `/evidence/` for what the runs actually produced, and `/spikes/` for the
two throwaway investigations whose measurements the design rests on.

```bash
npm install
npx playwright install --with-deps chromium   # browsers are NOT installed by npm install
npm run check     # lint + typecheck + 304 tests — no browser, no network, no API key
```

`npm install` fetches the Playwright *package* but not the browser binaries, so
without the second line every command below fails with `browserType.launch:
Executable doesn't exist`. `--with-deps` also installs the system libraries
Chromium needs; on Linux and in containers, plain `playwright install chromium`
downloads the browser and then refuses to run without them.

**npm 11 recommended.** The committed `package-lock.json` was written by npm 11;
installing with npm 10 rewrites it (it strips the `libc` fields), which leaves
`git status` dirty after your first command. Harmless, and not worth pinning a
package manager over.

## Discovery pays once. Replay pays nothing.

That is the thesis, and it is checkable in one line: **replay needs no
`ANTHROPIC_API_KEY`.** Not by convention — `.dependency-cruiser.cjs` forbids
`src/domain/replay/**` from importing the Planner port, so the replay path cannot
reach a model and `npm run lint` fails if that ever changes. `tools/replay.ts`
additionally deletes `ANTHROPIC_API_KEY` from its own process before it starts.

Measured: discovery cost **$0.72** and **$0.68** per capability (9 and 10 model
requests). Replay's recorded cost is $0.00, and it is a structural zero rather
than an observed one.

## Prerequisites

**Docker** (colima or Docker Desktop on macOS) for the application, and Node 20+.
The stack is committed:

```bash
docker compose up -d
# first boot takes 1-3 minutes: DOLI_INIT_DEMO=1 installs the schema and loads
# the demo dataset, and until it finishes the port answers 500. Wait for 200:
until [ "$(curl -s -o /dev/null -w '%{http_code}' http://localhost:8080/)" = 200 ]; do sleep 5; done
```

Image tags are pinned (`dolibarr/dolibarr:23.0.3`, `mariadb:11.4.4`), both
arm64-native. Every measurement in this repository is against 23.0.3
specifically, so a floating tag would silently invalidate the evidence rather
than the code.

```bash
export DOLIBARR_USER=admin
export DOLIBARR_PASS=adminpass123
```

**Those are the real values, and printing them here is deliberate.** They are the
demo credentials for a throwaway local container defined in the
`docker-compose.yml` in this repo, reachable only from localhost, holding
Dolibarr's own public demo dataset. Nothing is being leaked. They live in the
environment rather than in source because the *tools* must not carry credentials
— `NOTES.md` §16 records finding this exact password hard-coded and why "it is
only the dev password" is the sentence that precedes committing one that matters.

`ANTHROPIC_API_KEY` is needed **only for step 4**. Steps 1-3 never read it.

---

## The demo path

### 1. Replay the shipped artifacts — no API key, no cost

This is the thesis. `store/` holds two capabilities discovered earlier; replay
executes them with no model in the loop.

```bash
npx tsx tools/replay.ts dolibarr.get_customer_summary customerRef=aaa
# -> SUCCESS   outputs: customerCode

npx tsx tools/replay.ts dolibarr.create_draft_invoice customerRef=aaa --mode attended
# -> SUCCESS   outputs: invoiceType, invoiceDate, invoiceRef
```

The second creates its **own** new invoice and navigates to it, rather than the
one discovery recorded — `Step.capture` parameterises the id (REPORT.md §2).

Run output goes to `runs/` (gitignored). **`evidence/` is a deliverable and is
never written by these commands**; it is what the documented runs produced.
`--out evidence` is how it was made. `--label <name>` names the run directory,
which is how `evidence/replay/replay-e-handoff/` got its name.

### 2. The error cases and the live handoff

All four `ReplayResult` arms, on demand:

```bash
# OUTCOME — a business result the caller must handle, not a failure
npx tsx tools/replay.ts dolibarr.get_customer_summary customerRef=zzz-nobody
# -> OUTCOME   NOT_FOUND

# FAILURE — the capability's routes are outside the configured allowlist.
# Captures a screenshot + DOM snapshot; that happens only on failure/escalation.
npx tsx tools/replay.ts dolibarr.get_customer_summary customerRef=aaa \
  --allowlist config/allowlist-restricted.json
# -> FAILURE   step -1, expected/observed populated, 2 blobs captured

# ESCALATED — the session expires mid-run and NO human is available.
# Watch it go HUMAN_IDLE and refuse to resume: idle is not done.
npx tsx tools/replay.ts dolibarr.get_customer_summary customerRef=aaa \
  --mode attended --fault session-expiry@4 --handback-timeout 5000
# -> ESCALATED  int-1 at step 3, after "no human activity for 5000ms -> HUMAN_IDLE (NOT a handback)"

# SUCCESS after a real handoff — a second process logs back in on the SAME
# live session, hands back, and the run resumes and completes.
npx tsx tools/human.ts &
npx tsx tools/replay.ts dolibarr.get_customer_summary customerRef=aaa \
  --mode attended --fault session-expiry@4
# -> SUCCESS, after ceding control and being handed it back
```

The shipped trail is in `evidence/replay/replay-e-handoff/events.jsonl` and
`evidence/handoff/`, including the automation actions **refused** while the human
held the session.

### 3. Scripted discovery — free, no API key

Exercises the whole discover → compile → artifact pipeline with a deterministic
planner instead of a model. This is also the answer to *"how do I run this
without paying for anything?"*

```bash
npx tsx tools/discover.ts --goal get_customer_summary --out runs/scripted
```

`--out` writes the whole run — artifact and evidence — under `runs/scripted/`, so
this touches nothing shipped and needs no `--force`. Same runner, same
chokepoint, same compiler, same evidence shape; only the source of the proposals
differs, and `Provenance.model` records which was used.

### 4. LLM discovery — LAST, because it costs real money

```bash
# safe: writes under runs/, replaces nothing
PLANNER=anthropic npx tsx tools/discover.ts --goal get_customer_summary --out runs/llm

# replaces the shipped artifact, which is why --force is required
PLANNER=anthropic npx tsx tools/discover.ts --goal get_customer_summary --force

# or a goal this repository has never seen
PLANNER=anthropic npx tsx tools/discover.ts --goal-file ./my-goal.json --entry /societe/list.php --out runs/llm
```

**Roughly $0.70 per goal** against `claude-opus-5`, and it drives a live ERP —
`create_draft_invoice` creates real invoices, one per attempt that reaches the
commit control.

`--force` is required to overwrite anything already in `store/` or `evidence/`,
and discovery **refuses without it**. Those files are the deliverable: REPORT.md
cites them and step 1 replays them. Without the guard the first thing a reviewer
does is pay to destroy the artifacts the write-up is about, before ever replaying
them.

---

## Multi-tenant, in one line

`overlay/v1` lets a tenant **patch** an artifact rather than fork it — see
`fixtures/legacy-hand-authored/dolibarr.get_customer_summary.v21.overlay.json`,
which swaps one signal for a tenant on Dolibarr 21 whose list exposes a combined
`sall` field instead of `search_nom`. Drift then shows up as a growing patch
list. Design in REPORT.md §4; the applier is **not built**, and says so.

## The hand-authored fixtures

```bash
npx tsx tools/validate-fixtures.ts   # resolve the legacy fixtures against live Dolibarr
```

`store/` holds the compiled artifacts and is the source of truth. The files under
`fixtures/legacy-hand-authored/` were scaffolding written blind from spike notes,
before anything had been resolved against a running page. They are kept because
of what happened when they were: **on a fresh database this prints `3/27 targets
resolved`.**

The exact number moves — earlier runs against a database with different contents
printed 6/27 — because the tool navigates to `.first()` invoice link on the list
page, and a validated invoice's card carries a different element set than a
draft's. **The finding survives the variance and is the point: the majority of
hand-authored targets do not resolve, so targets have to be recorded from a live
page rather than reasoned about.** NOTES.md §9.

## Layout

```
src/domain/
  schema.ts            the authoritative artifact schema, verbatim
  chokepoint.ts        the ONE guard: ownership + allowlist + policy
  schema.zod.ts        zod mirror + compile-time drift guard
  integrity.ts         consistency rules the shape cannot express
  ports.ts             Surface, Store, Operator, Evidence   (types only)
  ports.discovery.ts   Planner                              (types only, isolated)
  ownership.ts         session ownership state machine
  redaction.ts         allowlist redaction
  resolver.ts          scored multi-signal target resolution
  assertions.ts        assertion evaluation (pass | fail | inconclusive)
  policy.ts            risk/approval → may this replay unattended
  replay/executor.ts   the replay loop
  discovery/runner.ts  the observe -> decide -> act loop
  compile/             transcript -> Capability, with its reasoning
src/adapters/
  playwright/          Surface, Evidence, fault proxy — the only place
                       permitted to import playwright
  anthropic/           the Planner. Reachable from discovery ONLY.
  operator/            file-based control transfer
tools/                 discover.ts · replay.ts · human.ts · validate-fixtures.ts
config/                allowlist.json — deployment config, not artifact content
fixtures/              hand-authored JSON, kept as evidence for a finding
test/                  vitest; fakes in test/fakes/
```

## The rules that are enforced, not promised

**1. The domain does no I/O.** `src/domain/**` may not import a node builtin, an
adapter, or any npm package except zod. `npm run lint` fails otherwise.

**2. Replay cannot reach the Planner.** `src/domain/replay/**` may not import
`ports.discovery.ts`, so "no LLM in the replay decision loop" is a build failure
rather than a convention.

**3. Types and zod cannot drift.** `schema.zod.ts` ends in mutual-assignability
assertions checked by `tsc`. Adding a field to one side and not the other fails
`npm run typecheck`.

**4. Nothing acts without passing one guard.** `checkDispatchAllowed` is called by
both replay and discovery, so ownership, the host/route/action allowlist and risk
policy cannot be bypassed by adding a caller.

All were verified by deliberately breaking them and confirming exit code 1; see
NOTES.md §5.

## Design decisions worth knowing

- **The resolver refuses rather than guesses.** Below a `Target`'s `minConfidence`
  it returns a refusal, and nothing is dispatched. `minConfidence` is per-target
  because a checkpoint on an unambiguous URL and a click on an ambiguous table row
  should not share a threshold.
- **Signal stability is weighted independently of family.** A `value_derived`
  accessible name is downweighted as hard as raw coordinates. This comes from
  spike-ax: Dolibarr's select2 comboboxes are named by their *current value*, so a
  name-keyed locator self-invalidates the moment the field is filled.
- **Watchers run after every action, before postconditions**, so a known business
  outcome is reported as an outcome rather than as "expected X, observed Y".
- **Ownership is an explicit state machine** with no `HUMAN_IDLE → AUTOMATION`
  edge. A human reading a screen is idle, not done. spike-handoff established that
  nothing in the platform prevents automation acting mid-handoff, and that
  `isTrusted` does not distinguish automation from a human — so the guard is ours,
  asserted at one chokepoint.
- **Redaction is an allowlist.** Undeclared keys are dropped entirely, key and
  value, because the key can be the secret (`DOLSESSID_<per-install hash>`).
  Nothing is hashed: a digest of a low-entropy field is brute-forceable back to the
  value.
- **Refusal is uniform, and refusals are triaged.** The resolver refuses below
  `minConfidence`; the number extractor refuses when a separator is genuinely
  undecidable. Each refusal is then routed by disposition — *ambiguity is
  human-resolvable, absence is a drift bug* — so "we could not tell" escalates to
  a person and "the UI changed" fails for re-recording.
- **Business meaning is declared, never inferred.** An `extract` that finds no
  value never invents an outcome: an optional output is simply omitted, a required
  one fails. A meaningful absence must be modelled as a watcher with an
  `outcomeCode`, so everything a caller must handle is readable off
  `contract.outcomes`.
- **`retry` requires `idempotent: true`.** Re-dispatching a submit that already
  created a record is the failure this prevents; `create_draft_invoice` marks its
  submit and add-line steps non-idempotent.

## A note on what the runs cost, and what they left behind

Discovering a write capability **is** a write. Every attempt that reached the
commit control committed, including the ones that then failed, so the demo
database has accumulated 20 real draft invoices. Nothing is validated, so nothing
is posted to accounting — but it is a real property of the system, not an
accident of testing, and it is why `REPORT.md` §7 argues for a declared
compensating action before this goes anywhere near a production tenant.

## Read NOTES.md

It records every ambiguity and what was chosen, the two throwaway spikes that set
the design constraints (§9 and §5), and — the part most worth reading — the
harness defects that surfaced in the evidence as *model* failures: a truncated
token budget, a 120-element observation window, a JSON Schema that disagreed with
its own validator, and a `minConfidence` compared against the wrong scale so a
target could refuse the element it was recorded from. §7 records the deliberate
cuts with what would change each decision.
