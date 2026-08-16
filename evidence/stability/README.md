# Multi-run stability — is "deterministic" actually deterministic?

`dolibarr.get_customer_summary` replayed **20 times** back to back against live
Dolibarr 23.0.3, no state cleared between runs, no model involved.

**Read-only capability only.** `create_draft_invoice` was deliberately not run
N times: each replay creates a real draft invoice, and 20 of them is a database
full of litter to prove a point the read-only flow proves as well. The write
capability was exercised **once** in this pass, as the ablation baseline
(`evidence/ablation/`), adding exactly **1** invoice — counted before and after
in the database, not estimated.

## Result

| | |
|---|---|
| pass rate | **20 / 20** |
| outputs | `customerCode` on every run, identical set |
| event sequence | **1 distinct shape** across all 20 runs — not merely the same verdict, the same events in the same order |
| wall clock | **1,964 – 2,023 ms**, spread 59 ms (~3%) |

## Resolution confidence variance, per target

| step | n | score min | score max | stdev | families that matched |
|---|---|---|---|---|---|
| 2 (fill search box) | 20 | 0.855 | 0.855 | **0.0000** | dom_name, structural_path, ax_role_name |
| 3 (submit) | 20 | 0.855 | 0.855 | **0.0000** | dom_name, structural_path |
| 4 (open the row) | 20 | 0.055 | 0.055 | **0.0000** | structural_path |
| 5 (extract code) | 20 | 0.390 | 0.390 | **0.0000** | label_proximity, structural_path |

**Zero variance on every target.** Not "low" — the scores are bit-identical run
to run, and so is the set of families that matched.

## What this does and does not show

**Does:** on a stable application, the replay path is deterministic in the strong
sense. Nothing in the resolution is time-, order- or state-dependent, and the
same artifact against the same page produces the same decisions and the same
event stream every time. That is the central claim of the project, and it is now
20 data points rather than an assertion.

**No flake was observed.** Reporting that plainly: 20 runs is enough to catch a
coarse flake and not enough to catch a rare one. A 1-in-50 timing flake would
likely have been missed.

**Does not:** say anything about stability *across* application change, which is
the failure mode that matters more. Step 4 resolves at **0.055 on
`structural_path` alone** — invariant across 20 runs of an unchanged page, and
the first thing that breaks when a column is added or the list is re-sorted. A
perfect stability score on a static application is exactly what a fragile
positional locator also produces. `NO_STABLE_SIGNAL` in the artifact is the
honest counterweight, and it is why that warning ships rather than being tuned
away.

Raw data: `stability-results.json`, per-run `events.jsonl` / `result.json` under
`replay/`.
