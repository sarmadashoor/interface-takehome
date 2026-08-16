/**
 * THE HUMAN.
 *
 *   npx tsx tools/human.ts [--handoff-dir runs/handoff] [--cdp http://localhost:9222]
 *
 * A separate OS process holding its own independent CDP connection to the SAME
 * live browser the automation is driving. It waits for an intervention, reads
 * the context, fixes the problem, and signals handback.
 *
 * FIDELITY BOUNDARY, stated plainly because it is the weak point of this whole
 * demonstration: no mouse is physically moved. What this DOES faithfully
 * reproduce, and what spike-handoff verified rather than assumed:
 *
 *   - it is a genuinely separate process on a channel the automation does not
 *     own and is never told about;
 *   - it drives the page with real keystrokes and clicks, so the events arrive
 *     `isTrusted: true` and the page cannot distinguish them from a person —
 *     which is also precisely why `isTrusted` is useless for attribution, and
 *     why ownership has to be our own invariant;
 *   - the automation learns what happened only by observation.
 *
 * What it does not reproduce: a real person's input enters through the
 * browser's own UI layer, whereas CDP input enters at the renderer.
 *
 * The task it performs is the one the fault proxy creates: **log back in on the
 * same session, then return to where the run was.** Returning matters as much
 * as logging in — Dolibarr drops you on the home page after login, so an
 * operator who only fixes the credential strands the run on the wrong screen.
 * `intervention.json` carries `currentUrl` for exactly this reason.
 */
import { chromium } from "playwright";
import { existsSync, writeFileSync, mkdirSync } from "node:fs";
import { readIntervention, signalHandback } from "../src/adapters/operator/FileOperator";

function requireEnv(name: string): string {
  const v = process.env[name];
  if (v === undefined || v === "") throw new Error(`${name} is not set.`);
  return v;
}

const arg = (flag: string, fallback: string): string => {
  const i = process.argv.indexOf(flag);
  return i >= 0 ? (process.argv[i + 1] ?? fallback) : fallback;
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const dir = arg("--handoff-dir", "runs/handoff");
  const cdp = arg("--cdp", "http://localhost:9222");
  const waitMs = Number(arg("--wait", "120000"));
  mkdirSync(dir, { recursive: true });

  console.log(`[human] watching ${dir}/intervention.json`);
  const startedAt = Date.now();

  /**
   * ONLY ACCEPT AN INTERVENTION RAISED AFTER THIS PROCESS STARTED.
   *
   * Without this, following the README top to bottom fails. Its ESCALATED
   * example leaves an `intervention.json` behind; the handoff example then
   * starts this process, which polls every 250ms and reads that file long
   * before the new replay has launched a browser — so it attaches to the
   * PREVIOUS run's dead CDP endpoint and dies with
   * `connectOverCDP: connect ECONNREFUSED 127.0.0.1:9222`.
   *
   * The operator also clears stale control state when a run starts, but that
   * alone does not fix this: the human wins the race. It is already polling
   * while the replay is still booting node and Chromium, so it sees the old
   * file in the window before the operator is even constructed. The reader has
   * to be able to run these commands in the documented order, twice, without
   * tidying up in between — so BOTH sides have to distrust leftovers.
   */
  const isFresh = (i: { raisedAt?: string } | undefined): boolean => {
    if (i === undefined) return false;
    const raised = i.raisedAt === undefined ? NaN : Date.parse(i.raisedAt);
    return Number.isFinite(raised) && raised >= startedAt;
  };

  let announcedStale = false;
  let intervention = readIntervention(dir);
  while (!isFresh(intervention)) {
    if (intervention !== undefined && !announcedStale) {
      announcedStale = true;
      console.log(`[human] ignoring a stale intervention from a previous run; waiting for a new one`);
    }
    if (Date.now() - startedAt > waitMs) throw new Error("[human] no intervention appeared");
    await sleep(250);
    intervention = readIntervention(dir);
  }
  // isFresh() has already established this is defined; the narrowing does not
  // survive the loop condition, so it is restated once here.
  const live = intervention!;

  console.log(`[human] intervention ${live.interventionId}`);
  console.log(`[human]   capability: ${live.capabilityId}`);
  console.log(`[human]   goal:       ${live.goal}`);
  console.log(`[human]   step:       ${live.step}`);
  console.log(`[human]   why:        ${live.reason}`);
  console.log(`[human]   state:      ${live.currentUrl}`);
  console.log(`[human]   evidence:   ${live.evidence.map((e) => e.path).join(", ") || "(none)"}`);

  // Attach as a SECOND, independent client to the same browser.
  const browser = await chromium.connectOverCDP(cdp);
  const context = browser.contexts()[0];
  if (context === undefined) throw new Error("[human] no browser context to attach to");
  const page = context.pages()[0];
  if (page === undefined) throw new Error("[human] no page to attach to");
  console.log(`[human] attached over CDP; the session is at ${page.url()}`);

  // ---- fix it: log back in on the SAME session -------------------------
  const timeline: { at: string; did: string }[] = [];
  const note = (did: string) => {
    timeline.push({ at: new Date().toISOString(), did });
    console.log(`[human] ${did}`);
  };

  await page.waitForSelector("#username", { timeout: 15_000 });
  note("saw the login form — the session had lapsed");

  // Real keystrokes: click to focus, then type. This is what makes the events
  // trusted, and what makes the capture stream see a human rather than a fill.
  await page.click("#username");
  await page.keyboard.type(requireEnv("DOLIBARR_USER"), { delay: 20 });
  await page.click("#password");
  await page.keyboard.type(requireEnv("DOLIBARR_PASS"), { delay: 20 });
  note("typed credentials (values never recorded — keystrokes ARE the value)");

  await page.click('input[type="submit"], button[type="submit"]');
  await page.waitForLoadState("domcontentloaded");
  note(`submitted the login form; landed on ${new URL(page.url()).pathname}`);

  // ---- return the session to where the run was --------------------------
  if (live.currentUrl) {
    await page.goto(live.currentUrl, { waitUntil: "domcontentloaded" });
    note(`navigated back to where the run was: ${new URL(page.url()).pathname}`);
  }

  // A moment of doing nothing, deliberately: the operator's idle clock should
  // start ticking and must NOT be mistaken for a handback.
  await sleep(1500);
  note("sat idle briefly — idle is not done, and must not auto-resume");

  writeFileSync(`${dir}/human-timeline.json`, JSON.stringify(timeline, null, 2));

  // ---- explicit handback ------------------------------------------------
  signalHandback(dir);
  note("signalled handback (out-of-band sentinel file)");

  // Disconnecting must not disturb the automation's own handles.
  await browser.close();
  console.log(`[human] detached. ${existsSync(`${dir}/handback.signal`) ? "signal is on disk" : "signal consumed"}`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
