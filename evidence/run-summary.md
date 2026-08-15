# Discovery run summary

Planner: **anthropic (live)**
App: dolibarr 23.0.3 @ http://localhost:8080

> Composite: sections were produced by different runs. Only create_draft_invoice ran most recently; the others are preserved from their own run.

## get_customer_summary
- risk **read**, run mode **unattended**
- steps taken: **7** (max 14)
- stop: **goal_met** at iteration 7 — Extract the third-party's nature/name identifying cell to complete the set of identifying fields read from the card.
- compiled: 7 steps, 12 signals, 5 watchers injected
- artifact: `store/dolibarr.get_customer_summary.v1.json` — zod VALID, integrity errors: 2
- non-idempotent steps: none
- perception (entry page): 374 addressable -> 254 kept (120 excluded as chrome) — **still above the 120 cap**, see perception-report.json
- discovery cost: 8 request(s), 112130 in / 978 out tokens, $0.5851 — **replay cost: $0.0000, forever**
## create_draft_invoice
- risk **reversible_write**, run mode **attended**
- steps taken: **7** (max 12)
- stop: **goal_met** at iteration 7 — Capture the remaining header field (payment due date) from the draft invoice card, completing the read-back of reference and header fields.
- compiled: 7 steps, 12 signals, 5 watchers injected
- artifact: `store/dolibarr.create_draft_invoice.v1.json` — zod VALID, integrity errors: 0
- non-idempotent steps: 1
- perception (entry page): 288 addressable -> 168 kept (120 excluded as chrome) — **still above the 120 cap**, see perception-report.json
- discovery cost: 8 request(s), 107375 in / 3296 out tokens, $0.6193 — **replay cost: $0.0000, forever**
