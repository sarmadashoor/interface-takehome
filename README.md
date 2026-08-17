# interface-takehome

Capability discovery and deterministic replay for legacy web apps. An LLM drives
a real browser once to discover a flow; the flow compiles to a **typed,
reviewable artifact an AI agent can call**; replay executes that artifact with
**no model in the loop**.

Built and run against a live **Dolibarr 23.0.3**.

## Reading order

1. **This file** — what it is, how to run it, in that order.
2. **`REPORT.md`** — the design argument. 2,781 words, seven headings.
3. **`REQUIREMENTS.md`** — scope status, requirement by requirement, with the
   evidence path for each.
4. Everything else is supporting evidence: `/evidence/` (what the runs produced),
   `/spikes/` (the measurements the design rests on), `NOTES.md` (the full working
   record, including every defect found and what it cost).

## Discovery pays once. Replay pays nothing.

That is the thesis, and it is checkable in one line: **replay needs no
`ANTHROPIC_API_KEY`.** Two guarantees, at different layers, and they are worth
keeping apart. **Structural:** `.dependency-cruiser.cjs` forbids
`src/domain/replay/**` from importing the Planner port, so the *domain* replay
path cannot reach a model and `npm run lint` fails if that ever changes. That rule
is scoped to the domain — it says nothing about `tools/`. **Runtime:** the
`tools/replay.ts` entry point deletes `ANTHROPIC_API_KEY` from its own process
before it starts, and throws if the delete does not take. The build rule proves
what the source says; the deletion proves what this process did.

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

Image tags are pinned (`dolibarr/dolibarr:23.0.3`, `mariadb:11.4.4`) — by tag,
not by digest, so Docker resolves the right architecture per host; both tags
publish multi-arch manifests covering `linux/amd64` and `linux/arm64`
(`docker manifest inspect`). Every measurement in this repository is against
23.0.3 specifically, so a floating tag would silently invalidate the evidence
rather than the code.

**Platform support.** Verified on macOS arm64 (15.5) with colima, and on Linux
x86 in a container sharing the host Docker daemon. *Not* verified on Docker
Desktop for macOS, native Linux, Intel Macs, or Windows. Windows needs WSL: the
wait-for-200 loop above and the shell snippets throughout are bash. On macOS
`npx playwright install --with-deps chromium` is safe — the `--with-deps` half
is a no-op there (exit 0, no output); it does real work only on Linux.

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

Then the Node side:

```bash
npm install
npx playwright install --with-deps chromium   # browsers are NOT installed by npm install
npm run check     # lint + typecheck + 381 tests — no browser, no network, no API key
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
held the session. The ESCALATED run above is `evidence/replay/replay-f-escalated/`
— the same fault with nobody to answer it, ending `HUMAN_IDLE` rather than
resuming.

**`demo-handoff.mov`** (repo root, 16s) is that handoff on video, because it is
the one claim a log cannot quite carry: the session expires mid-run, the
`session_expired` watcher raises an intervention, a **second process logs into the
same live browser session** the automation was holding, hands control back through
the sentinel file, and the run resumes the step it stopped on and finishes
SUCCESS. Both terminals are on screen throughout — the run on the left, the human
on the right.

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

## What is in `/evidence/`

Everything below was produced by the commands above, against the live
application. `evidence/MANIFEST.md` states what each file is supposed to prove
and, in §4, what is still open.

| Directory | What it holds |
|---|---|
| `get_customer_summary/`, `create_draft_invoice/` | Discovery: transcript, raw planner proposals, per-step compiler reasoning, token cost, and what perception filtered away |
| `replay/` | The six replay runs — success, `NOT_FOUND`, a write, allowlist refusal, the live handoff, and an escalation nobody answered — each with `events.jsonl` and `result.json`. All four `ReplayResult` arms appear here |
| `handoff/` | The control-transfer record: the intervention a human was asked to act on, the operator timeline, and what the human did (field names and descriptors, never values) |
| `ablation/` | Both capabilities replayed with `dom_id` and `dom_name` **disabled**, against baselines — does the multi-signal resolver actually need its fallback tiers? Answer, and a correction to REPORT §4, in its `README.md` |
| `stability/` | 20 consecutive replays of the read-only capability: pass rate, per-target resolution variance, wall-clock spread |

The truncated-observation diagnostic from the same pass has no directory of its
own — it is a `window_suspect` event and three tests, because a live truncated
miss cannot be contrived without hand-editing an artifact (REPORT §3).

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
  inputs.ts            caller inputs validated against contract.inputs
  ports.ts             Surface, Store, Operator, Evidence   (types only)
  ports.discovery.ts   Planner                              (types only, isolated)
  ownership.ts         session ownership state machine
  redaction.ts         allowlist redaction
  resolver.ts          scored multi-signal target resolution
  assertions.ts        assertion evaluation (pass | fail | inconclusive)
  policy.ts            risk/approval → may this replay unattended
  profile.ts           per-app profile: family weights, watchers, version
  cost.ts              token accounting and the rate table
  replay/executor.ts   the replay loop
  discovery/runner.ts  the observe -> decide -> act loop
  compile/             transcript -> Capability, with its reasoning
src/adapters/
  playwright/          Surface, Evidence, fault proxy — the only place
                       permitted to import playwright
  anthropic/           the Planner. Reachable from discovery ONLY.
  planner/             ScriptedPlanner — what step 3 above runs on
  operator/            file-based control transfer
  fs/                  FsStore: the Store port over the filesystem
tools/                 discover.ts · replay.ts · human.ts ·
                       validate-fixtures.ts · verify-claims.ts · paths.ts
config/                allowlist.json — deployment config, not artifact content
profiles/              dolibarr.json — product-level watchers the compiler injects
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

**4. Every action the agent takes passes one guard.** `checkDispatchAllowed` is
called by both replay and discovery — including each one's navigation to the
capability's entry point — so ownership, the host/route/action allowlist and risk
policy cannot be bypassed by adding a caller. **Session setup is outside it**:
logging in (`tools/replay.ts`, `tools/discover.ts`) drives the page directly,
because it happens before any capability is in play and is not an action the
agent chose. That is the honest boundary — the guard governs what the automation
*decides to do*, not the act of having a session at all.

**And the guard is narrower than "passes one guard" sounds.** Host and route are
checked only for `navigate`; the other five action kinds clear on action kind
alone. So a `click` on a link that leaves the permitted host or route is *not*
caught — and the FAILURE arm in the demo above is a refused `navigate`, which is
the easy case. On an application that is mostly links, that is the gap that
matters. The fix is to re-check the URL after any action that can navigate and
refuse on arrival rather than only on intent; it needs a post-action hook the
chokepoint does not have. REPORT.md §6.

**Rules 1 and 2 were verified by deliberately breaking them** and confirming
`npm run lint` exits 1, then restoring green — three dependency-cruiser rules in
all (`domain-no-node-builtins`, `domain-no-npm-except-zod`,
`replay-cannot-reach-planner`), listed in NOTES.md §5.

**Rules 3 and 4 are not build rules, and "exit code 1" is the wrong evidence for
them.** Rule 3 is a `tsc` assertion: `schema.zod.ts` ends in mutual-assignability
checks, so drift fails `npm run typecheck`, not `npm run lint`. Rule 4 is a
runtime guard with unit tests — `test/ownership.test.ts` and `test/policy.test.ts`
assert each refusal decision, and `test/executor.test.ts`, `test/discovery.test.ts`
and `test/allowlist.test.ts` assert that a refused action never reached the
surface.

## Design decisions worth knowing

Two that earn the space, because each came from a measurement rather than a
preference:

- **Signal stability is weighted independently of family.** A `value_derived`
  accessible name is downweighted as hard as raw coordinates. Dolibarr's select2
  comboboxes are named by their *current value*, so a name-keyed locator
  self-invalidates the moment the field is filled — and stores live customer data
  while it lasts. (`spikes/spike-1-accessibility-tree.md`)
- **Redaction is an allowlist, and the key can be the secret.** Undeclared keys
  are dropped entirely — key *and* value — because Dolibarr's session cookie is
  named `DOLSESSID_<per-install hash>`, so logging "names only" still leaks an
  install fingerprint. Nothing is hashed: a digest of a low-entropy field is
  brute-forceable back to the value.
  (`spikes/spike-2-live-session-handoff.md` §7)

The rest, as pointers into REPORT.md: the resolver **refuses rather than
guesses** and refusals are **triaged** — ambiguity escalates to a person, absence
fails as drift (§2); **watchers run after every action, before postconditions**,
so a known business outcome is not reported as "expected X, observed Y" (§2);
**ownership is a state machine with no `HUMAN_IDLE → AUTOMATION` edge** (§5);
**business meaning is declared, never inferred** — an `extract` that finds nothing
never invents an outcome (§2); and **`retry` requires `idempotent: true`** (§2).

## A note on what the runs cost, and what they left behind

Discovering a write capability **is** a write. Every attempt that reached the
commit control committed, including the ones that then failed, so the demo
database had accumulated 20 real draft invoices when this evidence was captured —
and **the count grows by one on every write replay**, step 1 above included, so
expect more than 20 once you have run the demo. Nothing is validated, so nothing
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

**Built with AI assistance (Claude Code).** Every design decision here is mine —
the schema, the refusal semantics, the ownership model, what to cut. `NOTES.md`
and `spikes/` are the reasoning trail, including the decisions I got wrong and
reversed.
