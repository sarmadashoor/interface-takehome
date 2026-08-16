# Locator ablation — can the fallback tiers carry a real flow?

The sharpest critique of this design: Dolibarr hand-writes a server-rendered `id`
on most interactive elements, so the scored multi-signal resolver may be winning
on tier one every time while `label_proximity`, `structural_path` and
`ax_role_name` never do any work. Until now that was argued, not tested.

**Method.** `--ablate dom_id,dom_name` zeroes those two families in the adapter's
*declared weights* — the term the heterogeneity argument claims is adapter-local
(REPORT §4). Nothing else changed: same artifacts, same thresholds, same live
application. Both capabilities replayed with and without.

## Result: both capabilities FAIL when ablated

| run | status | first refusal |
|---|---|---|
| `base-summary` | SUCCESS | — |
| `ablated-summary` | **ESCALATED** | step 2, `below_min_confidence`, best **0.175** vs bar **0.513** |
| `base-invoice` | SUCCESS | — |
| `ablated-invoice` | **ESCALATED** | step 0, `below_min_confidence`, best **0.390** vs bar **0.57** |

Not tuned to pass. The runs are reported as they came out.

## Which family actually carried each step (baseline)

`get_customer_summary`

| step | matched families | score | carried by |
|---|---|---|---|
| 2 (fill search box) | dom_name, structural_path, ax_role_name | 0.855 | **dom_name** |
| 3 (submit) | dom_name, structural_path | 0.855 | **dom_name** |
| 4 (open the row) | structural_path | **0.055** | **structural_path alone** |
| 5 (extract code) | label_proximity, structural_path | 0.390 | **label_proximity** |

`create_draft_invoice`

| step | matched families | score | carried by |
|---|---|---|---|
| 0 (select customer) | dom_id, dom_name, label_proximity, structural_path | 0.950 | **dom_id** |
| 1 (save) | dom_name, structural_path, ax_role_name | 0.855 | **dom_name** |
| 2, 3 (extract) | label_proximity, structural_path | 0.390 | **label_proximity** |
| 7 (extract ref) | dom_id, structural_path | 0.950 | **dom_id** |

## Findings

**1. The critique is half right, and the half it gets wrong is worth stating.**
Server-rendered identifiers do carry the *control* steps — filling a field,
submitting a form, selecting a customer. But **4 of 9 resolutions were already
carried by fallback tiers in the unmodified baseline**: every `extract` resolved
on `label_proximity`, and opening a record from a list row resolved on
`structural_path` **alone**, at 0.055. The fallback tiers were not decorative;
they were doing the reading half of both flows.

**2. But they cannot carry the control steps, and the reason is not what I
expected.** The ablated runs did not fail because no fallback signal matched —
one did, at 0.175 and 0.390. They failed because **the stored `minConfidence` was
unreachable**. The compiler sets the bar at 60% of the best *effective* score
available at compile time, and the best effective score then included `dom_id` at
weight 1.0. Remove the top family and the bar stays where a now-absent signal put
it.

**3. Which means the artifact is NOT adapter-portable, and REPORT §4 overstated
it.** The claim was that a different adapter "changes only the first term",
leaving artifacts unchanged. It does not: `minConfidence` is computed *from* the
adapter's family weights at compile time, so it silently encodes them. An
artifact compiled against a surface with server-rendered ids carries thresholds
that a surface without them cannot clear — even where a fallback signal is
present and correct.

The honest fix is not a lower threshold. It is to store the bar **relative to the
target's own achievable maximum** rather than as an absolute, so it re-scales
with whatever weights the executing adapter declares. That is a schema change and
is not made here; it is recorded in NOTES.md and REPORT §4 now says the limit
plainly.

**4. `below_min_confidence` routes to ambiguity, so both ablated runs
ESCALATED rather than failed** — the system asked for a human rather than
declaring drift. That is the correct arm: the element was present and the
resolver declined to commit.

Raw data: `ablation-results.json`, and per-run `events.jsonl` / `result.json`
under `replay/`.
