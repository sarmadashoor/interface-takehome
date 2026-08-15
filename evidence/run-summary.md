# Discovery run summary

Planner: **anthropic (live)**
App: dolibarr 23.0.3 @ http://localhost:8080

## get_customer_summary
- risk **read**, run mode **unattended**
- steps taken: **8** (max 14)
- stop: **goal_met** at iteration 8 — Prof Id 1 (SIREN) is a final identifying field on the customer card to read back, completing the read-only lookup.
- compiled: 6 steps, 8 signals, 5 watchers injected
- artifact: `store/dolibarr.get_customer_summary.v1.json` — zod VALID, integrity errors: 0
- non-idempotent steps: none
- perception (entry page): 374 addressable -> 254 kept (120 excluded as chrome) — **still above the 120 cap**, see perception-report.json
- discovery cost: 9 request(s), 139661 in / 951 out tokens, $0.7221 — **replay cost: $0.0000, forever**

## create_draft_invoice
- risk **reversible_write**, run mode **attended**
- steps taken: **9** (max 12)
- stop: **goal_met** at iteration 9 — The right content area contains the invoice banner with the draft invoice's reference, which is the last required output.
- compiled: 8 steps, 13 signals, 5 watchers injected
- artifact: `store/dolibarr.create_draft_invoice.v1.json` — zod VALID, integrity errors: 0
- non-idempotent steps: 1
- perception (entry page): 303 addressable -> 183 kept (120 excluded as chrome) — **still above the 120 cap**, see perception-report.json
- discovery cost: 10 request(s), 114069 in / 4315 out tokens, $0.6782 — **replay cost: $0.0000, forever**
