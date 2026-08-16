# Spikes

Two throwaway investigations, run before any of this was designed. They are
committed verbatim — not rewritten, not tidied — because **their measurements are
the empirical backbone of the design argument**, and `NOTES.md`, `REPORT.md` and
`REPORT-notes.md` all cite them. Without them the numbers in the write-up are
assertions a reviewer has to take on trust.

| file | question | verdict |
|---|---|---|
| `spike-1-accessibility-tree.md` | Is the Chromium accessibility tree usable as the PRIMARY element-targeting signal on Dolibarr? | **No.** ~32% of real nodes usefully named, ~90% of those ambiguous on a list page, 16 of 23 form inputs unnamed, and **0 of ~400 interactive elements carrying a generated identifier** — the measurement the whole family-weighting scheme rests on. |
| `spike-2-live-session-handoff.md` | Can automation pause, let a human drive the SAME live session, detect handback, and resume? | **Yes**, with two caveats that became requirements: nothing prevents automation acting while a human holds the session (an automated write landed under the human's hands in **15 ms**), and `isTrusted` cannot tell automation from a person. Ownership is therefore a code invariant or it does not exist. |

**Shorthand used throughout the write-ups.** `NOTES.md`, `REPORT.md` and
`REPORT-notes.md` cite these by their original working-directory names, often
with a section number — "spike-ax §4.3", "spike-handoff §7". The mapping:

| cited as | file here |
|---|---|
| `spike-ax` | `spikes/spike-1-accessibility-tree.md` |
| `spike-handoff` | `spikes/spike-2-live-session-handoff.md` |

Both were timeboxed (1h and 2h) and are deliberately unpolished: no abstractions,
no schema, no reuse. Spike 1's verdict is a **negative** result, and the design
that followed is built on it rather than around it.

The scripts themselves are not committed — they were throwaway, and the findings
are the deliverable. Paths inside these documents refer to the spike working
directories as they were and will not resolve here; the raw artifacts they name
stayed local.

**Credentials:** both files were scanned before committing. Spike 2 is clean —
its own §7 records finding a real `DOLSESSID_<per-install hash>` in its output
and redacting it in place, which is why the string does not appear. Spike 1
quotes its compose file, so it contains the same demo credentials already
committed in this repo's `docker-compose.yml` (`adminpass123`, `rootpass`,
`dolibarrpass`) — a local throwaway instance, nothing new disclosed.
