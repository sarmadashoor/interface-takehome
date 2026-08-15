# REQUIREMENTS — the scope contract

One row per requirement from the brief's Section 3, plus the three named
deliverables. From here, **every task closes a row in this ledger and updates it
in the same pass.**

Rules for this file:

- **Accurate, not generous.** *Partial* means partial. A row is `DONE` only when
  the linked evidence demonstrates the requirement without needing a caveat
  spoken aloud.
- Every row names a **file path or code path**, not a description. A row whose
  evidence column says "see the code" is not filled in.
- Open defects live in `NOTES.md` and `evidence/MANIFEST.md` §4. This file
  points at them; it does not restate them.

Status key: `DONE` · `PARTIAL` · `NOT STARTED` · `BLOCKED`

---

## ⚠️ Section 3 rows are unfilled — the brief text is not in this working copy

**3.1 through 3.7 cannot be written accurately yet.** The brief's Section 3 has
not been supplied to this repository or to the session that is maintaining it. I
searched `~/Desktop/takehome/` (empty), the repository tree, and `NOTES.md` — the
`3.1`–`3.11` numbering that appears in `NOTES.md` §3 is my own schema-friction
list from the v1.1 review and is unrelated to the brief.

The rows below are therefore **placeholders with the requirement text missing**,
not assessments. Inventing seven plausible requirement titles and grading the
repo against them would produce exactly the generous-not-accurate ledger this
file exists to prevent — and worse, it would look complete.

**To fill these in:** paste the brief's Section 3 text. Each row then gets its
requirement statement, an honest status, and a concrete evidence path in the same
pass. Everything needed to grade them already exists; only the statements are
missing.

| # | Requirement | Status | Evidence |
|---|---|---|---|
| 3.1 | *awaiting brief text* | `BLOCKED` — cannot assess | — |
| 3.2 | *awaiting brief text* | `BLOCKED` — cannot assess | — |
| 3.3 | *awaiting brief text* | `BLOCKED` — cannot assess | — |
| 3.4 | *awaiting brief text* | `BLOCKED` — cannot assess | — |
| 3.5 | *awaiting brief text* | `BLOCKED` — cannot assess | — |
| 3.6 | *awaiting brief text* | `BLOCKED` — cannot assess | — |
| 3.7 | *awaiting brief text* | `BLOCKED` — cannot assess | — |

---

## Deliverables

These three are named in the task itself, so they are assessed for real.

| # | Deliverable | Status | Evidence |
|---|---|---|---|
| D1 | `README.md` | **`PARTIAL`** | `README.md` |
| D2 | `REPORT.md` | **`NOT STARTED`** | `REPORT-notes.md` (source material, seeded) |
| D3 | `/evidence/` | **`PARTIAL`** | `evidence/MANIFEST.md` + 21 files |

### D1 — README.md · `PARTIAL`

The file exists, is substantial, and its architecture section is accurate and
genuinely useful (the three enforced rules, the layout map, the commands).

It is **stale in three specific and material ways**, all of which understate the
project:

| line | says | actually |
|---|---|---|
| 4–6 | *"this repo is the domain core only … **No Playwright, no LLM calls**, no CLI"* | there is a Playwright adapter and a live Anthropic planner; four live runs are in `evidence/` |
| 13 | *"`npm run check` runs **183 tests**"* | **257 tests**, 13 files |
| — | no mention of `DOLIBARR_USER` / `DOLIBARR_PASS` | required since credentials were externalised (`NOTES.md` §16); the tools now throw without them |

Not `DONE` because a reader following the README today would conclude the
discovery half of the project does not exist, and would fail to run the tools.

**To close:** rewrite the framing paragraph, correct the test count, document the
two environment variables, and add a short "what the live runs produced" pointer
to `evidence/run-summary.md`.

### D2 — REPORT.md · `NOT STARTED`

The file does not exist. `REPORT-notes.md` was created in this pass as the source
it will be assembled from, seeded with nine sections of argument already made and
evidenced:

| section | status in the source notes |
|---|---|
| 1. What was built / what is *enforced* | SOLID |
| 2. Targeting: why not the accessibility tree | SOLID |
| 3. Perception is a summarisation problem | SOLID |
| 4. Harness bugs are indistinguishable from findings | SOLID |
| 5. Redaction: the capture/outbound asymmetry | SOLID design, PARTIAL coverage |
| 6. Metadata is content until proven otherwise | SOLID |
| 7. The artifact is reviewable, not just runnable | SOLID mechanism |
| 8. Open findings, stated as gaps | OPEN by definition |
| 9. What I would do next | PARTIAL — needs pruning |

**Blocked in one respect:** `REPORT-notes.md` headings are grouped by argument
rather than mapped to the brief's required report outline, which is also missing.
The arguments will not change when the outline arrives — only which heading each
sits under.

### D3 — /evidence/ · `PARTIAL`

21 files, every one of them listed in `evidence/MANIFEST.md`, none extra. The
manifest was written **before** the runner existed and its two later additions
(`cost.json`, `perception-report.json`) are recorded as dated amendments rather
than back-dated into the original list.

Both discovery goals reach `goal_met` against live Dolibarr 23.0.3, driven by
`anthropic:claude-opus-5`, with `Provenance.model` recording that verbatim.

Not `DONE`, because the evidence documents three open findings against the
artifacts it describes — all in `MANIFEST.md` §4, none of them surprises:

| ref | finding | severity |
|---|---|---|
| §4.7 | `create_draft_invoice` bakes `facid=471` into `steps[6].action.path` | **breaks replay**, not just hygiene |
| §4.5 | `get_customer_summary` ships 2 `UNKNOWN_OUTPUT_REF` errors (compiled pre-fix; not re-runnable from its own redacted transcript) | not replayable |
| §4.6 | `socid=32` remains in that goal's evidence, written before `redactUrl()` | hygiene |

Also recorded, and a property rather than a defect (§4.8): **14 real draft
invoices, ids 458–471**, accumulated because discovering a write capability is
itself a write.

**To close:** fix the dataflow defect behind §4.7 and re-run
`create_draft_invoice`; re-run `get_customer_summary` to clear §4.5 and §4.6.

---

## Cross-cutting state, for reference

Not requirements — the standing facts a row can rely on without re-verifying.

| | |
|---|---|
| `npm run check` | 0 dependency violations (48 modules / 150 deps), typecheck clean on both projects, **257 tests** |
| Architecture guards | verified by deliberately breaking each and confirming exit code 1 — `NOTES.md` §5 |
| Version control | one commit `d5f54dc`, working tree clean, **no remote** |
| Credentials | none in the tree; swept pre-commit — `NOTES.md` §16 |
| Live app | Dolibarr 23.0.3, `localhost:8080`, arm64-native containers |
