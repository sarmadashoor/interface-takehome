# AUDIT-README.md

Adversarial cold-read audit of `README.md`, performed as a hiring reviewer with
no prior context. Audit only — no source file was modified.

**Method.** `README.md` was read first and in isolation. Every command in it was
run verbatim. `npm install` + `npm run check` were additionally run from a clean
copy of the tree with `node_modules` and `.git` removed, to simulate a machine
that has never seen this repo. `REPORT.md`, `REQUIREMENTS.md`, `NOTES.md` and the
spike directories were opened only after all execution was finished.

**Discovery was never run.** Per instruction, no `tools/discover.ts` invocation
was launched. Claims about discovery are from source reading and from the
committed evidence, and are labelled as such. One finding (#3) would normally
warrant an execution check; I did not run it and explain why the code is
conclusive without one.

**Repo state.** Left exactly as found. Running the documented commands dirties
tracked files (finding #9); those were restored with `git checkout`, and
byproduct directories under `evidence/replay/` were removed. `git status` is
clean.

---

## Verdict in one paragraph

The central claim is true, and it is the best thing here: replay runs with
`ANTHROPIC_API_KEY` unset, every documented replay command reproduces its
documented result verbatim, and `npm run check` passes 301 tests from a genuinely
clean install in half a second with no browser, no network and no key. That is a
better run-rate than most take-homes achieve. It is undermined by one omission:
**the README tells you a Dolibarr must be reachable at `localhost:8080` and gives
you no way whatsoever to obtain one.** The compose file that produces it lives in
a sibling directory that is not part of the deliverable. Everything past
`npm run check` — all five replay commands, the handoff, the fixture validation —
is unreachable from a clean machine. Roughly forty lines of missing YAML separate
a README that mostly runs from one that fully runs.

---

## Ranked findings

### BLOCKS A REVIEWER

#### 1. There is no way to obtain the Dolibarr stack the entire demo depends on

README line 36 states the requirement and stops:

> A Dolibarr 23.0.3 must be reachable at `http://localhost:8080`.

No image name, no port mapping, no compose file, no Dockerfile, no install
instruction, and no statement that Docker (or colima) is a prerequisite at all.
A search of the deliverable finds nothing:

```
$ find . -maxdepth 2 -not -path "./node_modules/*" -not -path "./.git/*" \
    \( -iname "*compose*" -o -iname "Dockerfile*" -o -iname "Makefile" \
       -o -iname "*setup*" -o -iname "*seed*" \)
(no output)
```

The stack that this machine is actually running was created from
`~/spike-ax/docker-compose.yml` — a **sibling directory outside the repo**, which
the README references only in passing as a source of design conclusions
(line 160), never as the thing that boots the application. The containers are
named `spike-ax-dolibarr` and `spike-ax-mariadb`, confirming their origin.

Consequences, all of them blocking on a clean machine:

- Sections "The demo path" steps 1–4, and `validate-fixtures.ts` — every runnable
  claim in the README except `npm run check` — cannot be executed.
- The compose file also sets `DOLI_INIT_DEMO: 1`, which is what seeds the
  customer `aaa` used in four of the five documented commands. I verified `aaa`
  is demo data, not hand-created (`llx_societe` rowid 31/32, `datec`
  2022-12-26, same vintage as the rest of the demo set). **Good news:** the
  seed data needs no separate instruction — it arrives with the compose file. So
  this single missing file is the whole gap.
- The compose file is also where `DOLI_ADMIN_PASSWORD: adminpass123` is set, which
  is finding #2.

This is the one defect that decides the review. It is also the cheapest to fix.

#### 2. `DOLIBARR_PASS` is elided, so the credentials cannot be supplied

README lines 31–33:

```bash
export DOLIBARR_USER=admin          # credentials come from the environment,
export DOLIBARR_PASS=...            # never from source (see NOTES.md §16)
```

`DOLIBARR_USER` is given concretely; `DOLIBARR_PASS` is `...`. The value is
`adminpass123`, and it is set in the compose file the reviewer does not have. The
policy of keeping credentials out of source is correct and well argued, but the
password to a throwaway local demo container is not a credential worth protecting
at the cost of the demo being unrunnable — and it is not protected anyway, since
it is hard-coded in the compose file this repo assumes.

The failure is at least loud and well-worded, exactly as NOTES claims:

```
$ env -u DOLIBARR_USER -u DOLIBARR_PASS npx tsx tools/replay.ts \
    dolibarr.get_customer_summary customerRef=aaa
=== replay dolibarr.get_customer_summary v1 (dolibarr.get_customer_summary) ===
  risk=read approval=draft mode=unattended
  ...
Error: DOLIBARR_USER is not set. This tool drives a live Dolibarr and takes its
credentials from the environment so that none are stored in the repository.
    at requireEnv (/Users/s/interface-takehome/tools/replay.ts:46:11)
```

Loud, yes — but unactionable, because the README never says what the value is or
where it comes from.

#### 3. Step 1 of the demo path silently destroys the shipped deliverable

The demo path is ordered discovery → replay. A reviewer following it in order
runs step 1 first. `tools/discover.ts` writes its output with no guard:

```
tools/discover.ts:433    const artifactPath = `store/${capability.id}.v${capability.version}.json`;
tools/discover.ts:434    writeFileSync(artifactPath, JSON.stringify(capability, null, 2) + "\n");
```

There is no existence check, no version bump, no `--dry-run`, no confirmation
prompt. The same function overwrites `evidence/<goal-id>/{cost,stop,transcript,
compile-report,steps,proposals,redaction-report,signal-provenance}` (lines
367–431) and rewrites `evidence/run-summary.md`, `evidence/policy-refusals.json`
and `evidence/perception-report.json` (lines 461–471).

So the documented first step overwrites, in place:

- `store/dolibarr.get_customer_summary.v1.json` — the artifact `REQUIREMENTS.md`
  D3 cites as "a saved example artifact… zod-valid with 0 integrity errors";
- the discovery evidence `REQUIREMENTS.md` D3 cites as "21 files across two
  goals", and that `REPORT.md` §1 and §4 quote measurements from.

It costs $0.72 and requires an API key to do it. The README's own framing —
"Discovery pays once" — makes this worse, not better: the reviewer pays again,
and what they get back is a *different* run against a database that has drifted
by twenty invoices since the shipped artifacts were recorded.

**I did not run discovery to confirm this**, per instruction. I do not think an
execution check is needed: `writeFileSync` to a deterministically-computed path
with no preceding `existsSync` is unambiguous, and the paths match the committed
files exactly. If you want it confirmed empirically, that is the one run I would
authorise — and I would authorise it only against a copy of the tree.

The README should either put replay first, or state in one sentence that
discovery overwrites the shipped artifacts and evidence.

---

### SLOWS A REVIEWER DOWN

#### 4. The browser binaries are never mentioned, and `npm install` does not fetch them

`playwright` is a devDependency, but in the installed version neither
`playwright` nor `playwright-core` declares an install hook:

```
$ grep -n "postinstall\|\"scripts\"" node_modules/playwright/package.json \
    node_modules/playwright-core/package.json
(no output)
```

So `npm install` leaves a clean machine with no Chromium. Simulated with an empty
browser path, the first documented replay command fails:

```
$ PLAYWRIGHT_BROWSERS_PATH=/tmp/empty-browsers npx tsx tools/replay.ts \
    dolibarr.get_customer_summary customerRef=aaa
=== replay dolibarr.get_customer_summary v1 (dolibarr.get_customer_summary) ===
  ...
browserType.launch: Executable doesn't exist at /tmp/empty-browsers/chromium_headless_shell-1234/chrome-headless-shell-mac-arm64/chrome-headless-shell
╔════════════════════════════════════════════════════════════╗
║ Looks like Playwright was just installed or updated.       ║
║ Please run the following command to download new browsers: ║
║                                                            ║
║     npx playwright install                                 ║
║                                                            ║
║ <3 Playwright Team                                         ║
╚════════════════════════════════════════════════════════════╝
    at main (/Users/s/interface-takehome/tools/replay.ts:185:34)
```

Ranked below blocking only because Playwright's own error tells the reader
exactly what to type. It should still be a line in the README.

#### 5. `validate-fixtures.ts` prints a number that contradicts the README

README lines 100–101 state "validated against the live app only 6 of 27 targets
resolved". The documented command, run twice on the machine that produced the
original figure, reports:

```
$ npx tsx tools/validate-fixtures.ts
  ...
  FAIL step 10 action:extract             no_candidates_matched
  FAIL checkpoint[1] text_matches         no_candidates_matched
  FAIL checkpoint[2] count_equals         no_candidates_matched
  FAIL watcher reference_not_found detect no_candidates_matched
  FAIL watcher permission_denied detect   no_candidates_matched
  FAIL watcher transient_server_error detect no_candidates_matched

3/27 targets resolved against the live app
```

Stable across two runs. The cause is state-dependence, not a code fault: the tool
picks whatever draft invoice link it finds first
(`tools/validate-fixtures.ts:146–151`), which today is `facid=2`, whereas NOTES
§9.1 recorded the run against `facid=460`. All five `create_draft_invoice` card
targets that resolved then fail now.

The finding the README draws from this ("hand-authored fixtures don't survive
contact with the real app") is *strengthened* by 3/27, not weakened. But a
reviewer who runs the command sees the README contradicted by the repo's own
tool, which is the single worst impression an otherwise accurate document can
make. Either quote the number as "6 of 27 at the time of recording, and the run
is state-dependent — expect a different figure", or pin `FACID` (an undocumented
env override the tool already supports).

#### 6. The README undersells discovery: there is a free, no-key planner and it is never mentioned

Both discovery commands are shown as `PLANNER=anthropic ...`, and the
prerequisites present `ANTHROPIC_API_KEY` as the price of entry. But
`tools/discover.ts:184` selects the model planner *only* when opted in:

```
const usingAnthropic = process.env["PLANNER"] === "anthropic";
```

Without that variable it constructs a `ScriptedPlanner`
(`tools/discover.ts:284`, from `src/adapters/planner/ScriptedPlanner`), and the
file's own header comment documents the bare form as the default:

```
 * Run:  npx tsx tools/discover.ts
 * With a real planner:  ANTHROPIC_API_KEY=sk-... PLANNER=anthropic npx tsx tools/discover.ts
```

So the discovery → compile → artifact pipeline can be exercised end to end for
$0.00 with no API key. That is a real capability, it is directly relevant to the
brief's "how to run without live services", and the README omits it entirely — a
reviewer reads the demo path and concludes, wrongly, that seeing discovery work
costs $0.72 and a key. This is the costliest kind of error in the document.

(Caveat the README would need to state: the scripted planner still drives a real
browser against a live Dolibarr, so it removes the *model*, not the *services*.
And per finding #3 it still overwrites `store/` and `evidence/`.)

#### 7. Multi-tenant / overlay support exists and the README never mentions it

`REPORT.md` §4 and `REQUIREMENTS.md` 3.7 describe `overlay/v1`: a patch format
keyed on `signalId`, with a shipped Dolibarr-21 overlay swapping `search_nom` →
`sall`, plus `AppIdentity.versionObserved` and a drift-as-growing-patch-list
argument. `REQUIREMENTS.md` 3.2 also credits it under "Versioned".

The README contains no occurrence of "overlay", "tenant" or "multi-tenant". Its
Layout section does not list `profiles/` (which holds `dolibarr.json`) either. A
reviewer reading only the README would conclude heterogeneity was not addressed.

#### 8. Undocumented flags, including the one needed to reproduce the shipped evidence layout

`tools/replay.ts:124–129` parses `--version`, `--mode`, `--allowlist`, `--label`,
`--fault`, `--handoff-dir`. The README documents `--mode`, `--allowlist` and
`--fault`, and omits:

- `--label <name>` — this is how `evidence/replay/replay-a-success`,
  `replay-b-not-found`, `replay-c-invoice`, `replay-d-allowlist-refusal` and
  `replay-e-handoff` got their names. Without it, runs land in
  `evidence/replay/replay-<capability-id>/`. **A reviewer cannot reproduce the
  evidence directory names the README and REPORT.md both cite**, and will
  reasonably wonder where `replay-a-success` came from.
- `--version N` — the README introduces `store/<capability-id>.v<N>.json` but
  never says how to select N.
- `--handoff-dir`, and the env overrides `GOALS` (`tools/discover.ts:259`) and
  `FACID` (`tools/validate-fixtures.ts:151`).

#### 9. Following the README dirties tracked files, including the evidence it points at

After running the documented commands, `git status` showed six tracked files
modified:

```
 M evidence/handoff/handback-int-1.json
 M evidence/handoff/human-actions.jsonl
 M evidence/handoff/human-timeline.json
 M evidence/handoff/intervention.json
 M evidence/handoff/operator-timeline.txt
 M tools/out/fixture-validation.json
?? evidence/replay/replay-dolibarr.create_draft_invoice/
?? evidence/replay/replay-dolibarr.get_customer_summary/
```

README line 90 sends the reader to `evidence/handoff/` as "the trail… including
the automation actions **refused** while the human held the session" — and the
handoff command overwrites that trail in place before they read it.

Worse, `evidence/handoff/human-actions.jsonl` is appended by **plain replay runs
too**, not just the handoff demo. A single `npx tsx tools/replay.ts
dolibarr.get_customer_summary customerRef=aaa` added 19 lines to it. This is
already known internally — `REQUIREMENTS.md` 3.6 files it as "append-only across
the whole run" (NOTES §18.8) — but the consequence for a reviewer, that the
shipped evidence mutates as soon as you touch anything, is not stated anywhere a
reviewer will look. The credit is that `evidence/replay/replay-a..e/` are *not*
overwritten; new runs go to their own directories.

#### 10. Cold-start assumptions the README never states

- **No Node version.** `package.json` declares `engines: { node: ">=20" }`; the
  README does not. Verified working on v26.7.0.
- **No `git clone` / `cd` step.** The document opens straight into `npm install`.
  Every command afterwards assumes the repo root as the working directory —
  `tools/replay.ts` and `config/allowlist-restricted.json` are relative paths.
- **Docker/colima never named** as a prerequisite (consequence of #1).
- The quickstart block (lines 11–14) sits *above* "Prerequisites" (line 28).
  Harmless in this case, since `npm run check` genuinely needs nothing, but it
  reads as an ordering slip.

#### 11. The `ESCALATED` result arm is never documented

`REPORT.md` §2 states `ReplayResult` has four arms — `success`, `outcome`,
`escalated`, `failure` — and argues at length that `escalated` being separate
from `failure` is a core design decision. The README demonstrates three of them
(`SUCCESS`, `OUTCOME`, `FAILURE`) and never names the fourth. It is trivially
reachable: running the fault command without the operator process produces it.

```
$ npx tsx tools/replay.ts dolibarr.get_customer_summary customerRef=aaa \
    --mode attended --fault session-expiry@4      # no human.ts running
  [operator] intervention int-1 raised at step 3: watcher "session_expired" (hard_failure, escalate)
  [operator] ownership -> HUMAN_ACTIVE. Waiting for evidence/handoff/handback.signal
  [probe] ownership refused: human holds the session (state HUMAN_ACTIVE)
  [operator] no human activity for 5000ms -> HUMAN_IDLE (NOT a handback)
  -> ESCALATED
     int-1 at step 3: watcher "session_expired" (hard_failure, escalate)
     blobs captured: 4
```

To be explicit: **this is not a bug.** It is the "idle is not done" invariant
doing precisely what the README's design section claims, and it degrades
gracefully with exit code 0 rather than hanging. It is a missed demonstration —
a fourth two-line block would evidence a design claim currently only asserted.

#### 12. Layout section is missing four real things

The tree at lines 105–130 omits `src/adapters/planner/` (finding #6),
`src/domain/cost.ts` (the cost model behind the headline $0.72), and
`src/domain/profile.ts`. Top-level `store/`, `evidence/` and `profiles/` are not
tree entries; the first two appear in prose, `profiles/` nowhere.

---

### COSMETIC

#### 13. Output ordering does not match

README line 76 documents `outputs: invoiceRef, invoiceType, invoiceDate`. Actual:

```
  -> SUCCESS
     outputs: invoiceType, invoiceDate, invoiceRef
```

#### 14. "20 real draft invoices" is a moving number

Accurate when written. It increments on every run of the documented write replay
— mine took it to 21 new drafts since 2026-08-14, max invoice id 478 (REPORT.md
§3 cites 477). The README already frames this as a property rather than an
accident, which is the right call; it just needs "and it grows by one every time
you run the command below".

#### 15. `~/.anthropic-env`

`.gitignore` documents that the key is expected to live in `~/.anthropic-env`
(mode 600). The README's prerequisites say only `export ANTHROPIC_API_KEY=sk-...`.
Minor inconsistency in where the reader is told the key lives.

---

## What was verified and holds up

Stated plainly, because a fair audit reports the passes too.

| Claim | Result |
|---|---|
| `npm install` from a clean tree (no `node_modules`, no `.git`) | Works. 112 packages, 2 seconds, exit 0 |
| `npm run check` — lint + typecheck + 301 tests | **Exactly as documented.** 0 dependency violations (59 modules, 215 deps), typecheck clean on both projects, **301 tests passed**, 517 ms |
| …with no browser, no network, no API key | Verified. Re-run as `env -u ANTHROPIC_API_KEY -u DOLIBARR_USER -u DOLIBARR_PASS npx vitest run` → 301 passed. No test imports `playwright` proper; the six matches are pure modules (`weights.ts`, `scrubSecrets`, a type). No `fetch`/`node:http` in `test/`. 517 ms runtime corroborates |
| **Replay needs no `ANTHROPIC_API_KEY`** — the central claim | **True, and demonstrated four ways.** All replay commands run to their documented result with the key unset |
| `.dependency-cruiser.cjs` forbids `src/domain/replay/**` → Planner port | Rule `replay-cannot-reach-planner` exists, alongside `domain-no-node-builtins`, `domain-no-npm-except-zod`, `domain-no-adapters` |
| `tools/replay.ts` deletes the key from its own process | `tools/replay.ts:79–82`, and it asserts the deletion. With the key exported the banner reads `ANTHROPIC_API_KEY was present and has been REMOVED from this process` |
| The honesty of the module scan | Reports `INCONCLUSIVE (empty require cache — this process is ESM, so the scan proves nothing)`. Refusing to print a reassuring zero is the most credible line in the output |
| Demo step 2 — `SUCCESS outputs: customerCode` | Reproduced verbatim |
| Demo step 3a — `OUTCOME NOT_FOUND` | Reproduced: `NOT_FOUND: watcher "no_matching_record" fired at step 3` |
| Demo step 3b — `FAILURE step -1, expected/observed populated, 2 blobs` | Reproduced verbatim, including both prose fields and `blobs captured: 2` |
| Demo step 3c — the write creates its **own** invoice | Reproduced. Created a new draft, not the one discovery recorded |
| Demo step 4 — live handoff on the same session | **Reproduced end to end**, first try, exactly as written: fault injected, `session_expired` watcher, escalation, `ownership -> HUMAN_ACTIVE`, the refusal (`[probe] ownership refused: human holds the session`), handback after 2514 ms, run resumes and `-> SUCCESS`. The `human.ts` log is genuinely good — "sat idle briefly — idle is not done, and must not auto-resume" |
| Discovery cost $0.72 / $0.68 at 9 / 10 requests | Matches evidence exactly: `cost.json` totals 0.72208 (9 requests) and 0.67822 (10 requests); replay recorded 0 requests, $0 |
| Every path the README names | All exist: `store/` (2 artifacts), `config/allowlist{,-restricted}.json`, all four tools, `evidence/replay/replay-e-handoff/events.jsonl`, `evidence/handoff/` |

Nothing in the README was found to be *false* except finding #5 (`6 of 27`) and
the output ordering in #13. The defects are omissions, not misrepresentations —
which is the better failure mode to have.

---

## Cold first-impression read, unsoftened

**What it appears to do, and how fast.** Twelve seconds. The first three lines
land it: an LLM drives a browser once, the flow compiles to a typed artifact,
replay runs the artifact with no model. That is a genuinely hard thing to
summarise and it is summarised well. The second heading — "Discovery pays once.
Replay pays nothing." — gives the thesis and, unusually, an immediate falsifiable
test for it. I knew what this was and why it might matter before I had scrolled.

**What builds confidence.** The document is written by someone who expects to be
checked. "Not by convention" followed by the enforcing file. "Structural zero
rather than an observed one." The `INCONCLUSIVE` admission propagated into the
CLI's own output. The invoice-accumulation section, which volunteers a mess the
author could easily have omitted and then explains why it is a property rather
than an accident. The `NO_STABLE_SIGNAL` honesty. These are the marks of someone
who has been burned by their own claims before, and they are worth more than the
feature list.

**What reads as unbuilt.** Nothing, from the README alone — and that is itself a
problem, in the opposite direction from usual. The README never says what was
cut. "Design decisions worth knowing" is eight confident bullets with no
counterweight, and a reader has to reach `REPORT.md` §7 to learn that the overlay
applier, `compensate?: Step[]`, the operator console and the desktop adapter do
not exist. Line 8 does point at `REQUIREMENTS.md` "for scope status", which
partly discharges it. But the README is the only document some reviewers read,
and on its own it reads as more finished than the author's own §7 claims. Given
how carefully calibrated everything else is, this is the one place the document
is *less* honest than the work behind it.

**What reads as overbuilt.** The design-decisions list is one or two bullets past
where a first read wants to stop; the select2 `value_derived` argument and the
redaction-key-is-the-secret argument are the two that earn their space, and the
others could be links. Minor.

**What is unclear.** Where the application comes from — the single biggest
question a reader has after line 36, and the document never answers it. And,
smaller: whether `store/` is committed output or generated (it is both, and
finding #3 is why that matters).

**Overall.** The prose quality is high enough that the setup gap is jarring — a
document this precise about `minConfidence` scales that cannot tell me how to
start the database reads as someone who never re-read their own work from zero.
That is exactly the failure this audit exists to catch, and it is the only
serious one.

---

## Recommendations (not applied)

Ordered by return on effort.

1. **Commit the compose file** — copy `~/spike-ax/docker-compose.yml` into the
   repo, and open Prerequisites with `docker compose up -d` and a note that it
   takes a minute to initialise. This one change converts every unrunnable claim
   in the document into a runnable one. It also resolves finding #2 (the file
   contains the password) and the seed-data question (`DOLI_INIT_DEMO: 1`
   supplies `aaa`).
2. **Give `DOLIBARR_PASS` its real value**, or say "as set in
   `docker-compose.yml`". A throwaway container password stated in a file already
   in the tree is not a secret.
3. **Reorder the demo path to put replay first**, and add one sentence to the
   discovery step: *"discovery overwrites `store/` and `evidence/<goal-id>/` in
   place — copy them first if you want to keep the shipped run."* Consider a
   `--dry-run` or a refuse-to-clobber guard as a follow-up; the README fix alone
   is enough to stop a reviewer destroying the deliverable.
4. **Add `npx playwright install chromium`** to the setup block.
5. **Fix or qualify `6 of 27`.** Either pin `FACID`, or write "6 of 27 when
   recorded against `facid=460`; the run picks whatever draft it finds, so your
   number will differ — 3 of 27 today. The point is that most hand-authored
   targets do not survive contact with the real app, and that gets truer over
   time, not less."
6. **Document the scripted planner** in two lines under the demo path:
   `npx tsx tools/discover.ts --goal get_customer_summary` with no `PLANNER` runs
   the whole discovery pipeline with no model and no key. This is the README's
   answer to "how to run without live services" and it is currently invisible.
7. **Add `--label`** to the replay examples, so the evidence directory names the
   document cites are reproducible.
8. **Add a short "What is not built" line** to the README — three items and a
   pointer to `REPORT.md` §7. The work is more honest than the README; close that
   gap in the cheap direction.
9. **One sentence on multi-tenant/`overlay/v1`** with a pointer to `REPORT.md`
   §4, and add `profiles/`, `src/adapters/planner/`, `src/domain/cost.ts`,
   `src/domain/profile.ts` to the Layout tree.
10. **Add the fourth arm.** A two-line `ESCALATED` block costs nothing and
    evidences the "idle is not done" claim currently only asserted.
11. **State Node ≥ 20**, and add a `cd interface-takehome` so the working
    directory is explicit.
12. Fix the output ordering on line 76, and note that the draft-invoice count
    grows by one per run.
