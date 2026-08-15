# interface-takehome — domain core

Capability discovery + deterministic replay for legacy web apps. **This repo is
the domain core only**: artifact schema, port types, result contract, runtime
validators, hand-authored fixtures, and tests against a fake surface. No
Playwright, no LLM calls, no CLI, no operator UI.

```bash
npm install
npm run check     # lint + typecheck + test
```

Schema is at **v1.1**. `npm run check` runs **183 tests** with no browser, no
network, and no API key.

```bash
npx tsx tools/discover.ts          # discovery -> compile -> store/ + evidence/
npx tsx tools/validate-fixtures.ts # resolve the legacy fixtures against live Dolibarr
```

`store/` holds the compiled artifacts and is the source of truth. The
hand-authored files under `fixtures/legacy-hand-authored/` were scaffolding for
designing the schema; validated against the live app they resolved 6 of 27
targets, and they are kept as evidence for that finding.

A Playwright adapter lives under `src/adapters/playwright/` — the only place
permitted to import playwright. `npx tsx tools/validate-fixtures.ts` resolves
every fixture Target against a live Dolibarr; see NOTES.md §9 for the results
(6 of 27 hand-authored targets resolve, and why).

## Layout

```
src/domain/
  schema.ts            the authoritative artifact schema, verbatim
  schema.zod.ts        zod mirror + compile-time drift guard
  integrity.ts         consistency rules the shape cannot express
  ports.ts             Surface, Store, Operator, Evidence   (types only)
  ports.discovery.ts   Planner                              (types only, isolated)
  ownership.ts         session ownership state machine
  redaction.ts         allowlist redaction
  resolver.ts          scored multi-signal target resolution
  assertions.ts        assertion evaluation (pass | fail | inconclusive)
  policy.ts            risk/approval → may this replay unattended
  replay/executor.ts   the replay loop; single ownership+policy chokepoint
fixtures/              two capabilities + one overlay, hand-authored JSON
test/                  vitest; fakes in test/fakes/
```

## The three rules that are enforced, not promised

**1. The domain does no I/O.** `src/domain/**` may not import a node builtin, an
adapter, or any npm package except zod. `npm run lint` fails otherwise.

**2. Replay cannot reach the Planner.** `src/domain/replay/**` may not import
`ports.discovery.ts`, so "no LLM in the replay decision loop" is a build failure
rather than a convention.

**3. Types and zod cannot drift.** `schema.zod.ts` ends in mutual-assignability
assertions checked by `tsc`. Adding a field to one side and not the other fails
`npm run typecheck`.

All three were verified by deliberately breaking them; see NOTES.md §5.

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

## Read NOTES.md

It records every ambiguity and what was chosen, what schema v1.1 changed and which
of the original friction items are now dead, the **new friction the fixes
created** (notably: `SignalBase.id` is meaningless on the perception side, and
three required additions make v1.1 non-additive against its own stated evolution
rule), and §7 **deliberate cuts** — watcher step-scoping and patch addressing into
checkpoints/watchers — with the reasoning and what would change the decision.
