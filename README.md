# interface-takehome

Capability discovery and deterministic replay for legacy web apps. An LLM drives
a real browser once to discover a flow; the flow compiles to a reviewable,
typed artifact; replay executes that artifact with **no model in the loop**.

Built and run against a live **Dolibarr 23.0.3**. Start with `REPORT.md` for the
design, `REQUIREMENTS.md` for scope status, `NOTES.md` for the full working
record, and `/evidence/` for what the runs actually produced.

```bash
npm install
npm run check     # lint + typecheck + 301 tests — no browser, no network, no API key
```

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

```bash
export DOLIBARR_USER=admin          # credentials come from the environment,
export DOLIBARR_PASS=...            # never from source (see NOTES.md §16)
export ANTHROPIC_API_KEY=sk-...     # DISCOVERY ONLY — replay never reads it
```

A Dolibarr 23.0.3 must be reachable at `http://localhost:8080`.

## The demo path

**1. Discover a capability.** A goal and its entry point are input, not source:

```bash
# a registered goal
PLANNER=anthropic npx tsx tools/discover.ts --goal get_customer_summary

# or one this repo has never seen
PLANNER=anthropic npx tsx tools/discover.ts --goal-file ./my-goal.json --entry /societe/list.php
```

Writes the artifact to `store/<capability-id>.v<N>.json` and evidence to
`evidence/<goal-id>/` — transcript, raw proposals, per-step compiler reasoning,
token cost, and what perception filtered away.

**2. Replay it — no API key needed.**

```bash
npx tsx tools/replay.ts dolibarr.get_customer_summary customerRef=aaa
# -> SUCCESS   outputs: customerCode
```

**3. Replay the error cases.**

```bash
# a business OUTCOME, not a failure: the customer does not exist
npx tsx tools/replay.ts dolibarr.get_customer_summary customerRef=zzz-nobody
# -> OUTCOME   NOT_FOUND

# a hard FAILURE: the capability's routes are outside the configured allowlist.
# Captures a screenshot + DOM snapshot, which happens only on failure.
npx tsx tools/replay.ts dolibarr.get_customer_summary customerRef=aaa \
  --allowlist config/allowlist-restricted.json
# -> FAILURE   step -1, expected/observed populated, 2 blobs captured

# a write, creating its OWN new invoice rather than the one discovery recorded
npx tsx tools/replay.ts dolibarr.create_draft_invoice customerRef=aaa --mode attended
# -> SUCCESS   outputs: invoiceRef, invoiceType, invoiceDate
```

**4. Human-in-the-loop handoff on the same live session.** A fault proxy expires
the session mid-run; the run escalates and pauses; a second process logs back in
on that same session and hands back; the run resumes and completes.

```bash
npx tsx tools/human.ts &                       # the operator, in another process
npx tsx tools/replay.ts dolibarr.get_customer_summary customerRef=aaa \
  --mode attended --fault session-expiry@4
# -> SUCCESS, after ceding control and being handed it back
```

The trail is in `evidence/replay/replay-e-handoff/events.jsonl` and
`evidence/handoff/`, including the automation actions **refused** while the human
held the session.

```bash
npx tsx tools/validate-fixtures.ts   # resolve the legacy fixtures against live Dolibarr
```

`store/` holds the compiled artifacts and is the source of truth. The
hand-authored files under `fixtures/legacy-hand-authored/` were scaffolding for
designing the schema; validated against the live app only 6 of 27 targets
resolved, and they are kept as evidence for that finding (NOTES.md §9).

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
