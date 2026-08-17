/**
 * Output-path policy for the replay tool.
 *
 * Separate from `replay.ts` because that file is a CLI entry point — it calls
 * `main()` on load, so importing it to test one pure function runs the whole
 * program. A path rule this consequential should be testable without launching
 * anything.
 */

/**
 * Where the handoff record goes when `--handoff-dir` is not given.
 *
 * THE FOOTGUN THIS CLOSES. The default was always `<out>/handoff`, which is
 * right for scratch and catastrophic for the deliverable: `--out evidence`
 * derived `evidence/handoff/` — the COMMITTED record of the one successful
 * control transfer — and a later run quietly overwrote it. That happened. The
 * run doing the overwriting was an escalation nobody answered, so the evidence
 * of a human taking over and handing back was replaced by the evidence of a
 * human never arriving, and only `git status` noticed.
 *
 * It is the same deliverable-vs-scratch line already drawn for `evidence/` and
 * `runs/`, which the handoff directory alone sat on the wrong side of:
 * `evidence/` is written once, deliberately, and read forever; anything a
 * reviewer's own run produces has to land somewhere it cannot collide.
 *
 * So a run whose output IS the deliverable gets a per-run handoff directory,
 * beside the rest of that run's evidence and named by it. Everywhere else keeps
 * `<out>/handoff`, because `runs/handoff` is what `tools/human.ts` watches by
 * default and the documented handoff demo pairs the two with no flags at all.
 *
 * Overwriting the shipped record stays possible and now has to be asked for by
 * name: `--handoff-dir evidence/handoff` is how it was made and how it would be
 * regenerated.
 */
export function defaultHandoffDir(outDir: string, runId: string): string {
  const normalised = outDir.replace(/^\.\//, "").replace(/\/+$/, "");
  const insideDeliverable = normalised === "evidence" || normalised.startsWith("evidence/");
  return insideDeliverable ? `${normalised}/replay/${runId}/handoff` : `${outDir}/handoff`;
}
