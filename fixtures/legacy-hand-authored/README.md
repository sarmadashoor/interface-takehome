# Legacy hand-authored fixtures — NOT the source of truth

These three files were written by hand, blind, from spike-ax notes, before any
adapter existed. Their job was to give the schema a concrete shape to be designed
against, and that job is done.

**The source of truth is now `store/`**, populated by the flow compiler from real
discovery runs against live Dolibarr (`npx tsx tools/discover.ts`).

They are kept because they are the evidence for a finding, not because they are
correct. Validated against the live app they resolved **6 of 27 targets**; the
compiled artifacts in `store/` resolve by construction, because every signal in
them was observed rather than imagined. Specific fictions these files contain,
each corrected by discovery:

- `button_search` — the real control is `button_search_x`.
- `path_matches "index.php?mainmenu=login"` for session expiry — Dolibarr does
  **not** change the URL when a session lapses. The profile now detects the
  login form instead.
- `#thirdpartyname`, `#town`, `#invoiceref`, `#invoicestatus`, `#total_ht`,
  `#linecount`, `#facid` — none exist. Dolibarr gives display cells no ids at all.
- `table#tablelines > tr.oddeven` — the real path is
  `table#tablelines > tbody > tr.pair:nth-of-type(2)`.

See NOTES.md §9 (the C4 validation) and §10 for the full account.
