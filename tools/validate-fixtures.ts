/**
 * C4 — validate the hand-authored fixtures against the LIVE application.
 *
 * Both fixtures were written blind, from spike-ax notes, without ever resolving
 * a single Target against a running page. This walks every Target in both and
 * reports whether it resolves and at what score.
 *
 * It deliberately does NOT repair anything. A Target that does not resolve is a
 * finding about the fixture, and the output is the evidence.
 *
 * Run: npx tsx tools/validate-fixtures.ts
 */
import { chromium } from "playwright";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { PlaywrightSurface } from "../src/adapters/playwright/PlaywrightSurface";
import { resolveTarget, scoreElements } from "../src/domain/resolver";
import { safeParseCapability } from "../src/domain/schema.zod";
import type { Capability, Target } from "../src/domain/schema";
import type { Observation } from "../src/domain/ports";

const BASE = "http://localhost:8080";
/**
 * Dolibarr credentials come from the environment, never from source.
 *
 * These were hard-coded until the pre-commit credential sweep found them. They
 * are a throwaway local fixture and it made no practical difference — which is
 * the whole reason they survived nine passes of review. A credential does not
 * announce that it matters, and "it is only the dev password" is the sentence
 * that precedes committing the one that does. No default value: an unset
 * variable must be a loud failure, not a silent fallback to a known string.
 */
const USER = requireEnv("DOLIBARR_USER");
const PASS = requireEnv("DOLIBARR_PASS");

function requireEnv(name: string): string {
  const v = process.env[name];
  if (v === undefined || v === "") {
    throw new Error(
      `${name} is not set. This tool drives a live Dolibarr and takes its credentials ` +
        `from the environment so that none are stored in the repository. ` +
        `Set DOLIBARR_USER and DOLIBARR_PASS before running.`,
    );
  }
  return v;
}

/** Every Target in a capability, with a readable location. */
function collectTargets(cap: Capability): { where: string; step: number | null; target: Target }[] {
  const out: { where: string; step: number | null; target: Target }[] = [];
  const fromAssertions = (
    as: { kind: string; target?: Target }[] | undefined,
    where: string,
    step: number | null,
  ) => {
    (as ?? []).forEach((a, i) => {
      if (a.target) out.push({ where: `${where}[${i}] ${a.kind}`, step, target: a.target });
    });
  };
  for (const s of cap.steps) {
    if (s.target) out.push({ where: `step ${s.index} action:${s.action.kind}`, step: s.index, target: s.target });
    fromAssertions(s.precondition, `step ${s.index} precondition`, s.index);
    fromAssertions(s.postcondition, `step ${s.index} postcondition`, s.index);
  }
  fromAssertions(cap.checkpoint, "checkpoint", null);
  cap.watchers.forEach((w, i) => {
    if (w.detect.kind !== "path_matches") {
      out.push({ where: `watcher ${w.name} detect`, step: null, target: w.detect.target });
    }
    if (w.recovery?.target) {
      out.push({ where: `watcher ${w.name} recovery`, step: null, target: w.recovery.target });
    }
  });
  return out;
}

/**
 * For a target that did not resolve, what does the page ACTUALLY offer?
 * Compares each authored candidate's payload against every payload of the same
 * family present on the page, and reports the closest few. This is what turns
 * "no_candidates_matched" into an actionable finding.
 */
function nearestOffers(target: Target, observation: Observation): string[] {
  const payload = (s: { family: string } & Record<string, unknown>): string =>
    s.family === "ax_role_name"
      ? `${String(s["role"])}/${String(s["name"])}`
      : String(s["value"] ?? s["labelText"] ?? s["path"] ?? `${String(s["x"])},${String(s["y"])}`);

  const out: string[] = [];
  for (const cand of target.candidates) {
    const want = payload(cand as never);
    const sameFamily: string[] = [];
    for (const el of observation.elements) {
      for (const sv of el.signals) {
        if (sv.family === cand.family) sameFamily.push(payload(sv as never));
      }
    }
    // crude similarity: shared substring of >= 4 chars, else nothing
    const near = [...new Set(sameFamily)]
      .filter((v) => {
        const a = v.toLowerCase();
        const b = want.toLowerCase();
        if (a === b) return true;
        for (let i = 0; i + 4 <= b.length; i++) if (a.includes(b.slice(i, i + 4))) return true;
        return false;
      })
      .slice(0, 4);
    out.push(`${cand.family}:"${want}" -> ${near.length ? near.map((n) => `"${n}"`).join(", ") : "(nothing similar on page)"}`);
  }
  return out;
}

interface Row {
  capability: string;
  where: string;
  description: string;
  page: string;
  resolved: boolean;
  score: number | null;
  reason: string;
  matchedFamilies: string[];
  /** Which candidate families the LIVE page actually offers for the best match. */
  offered: string[];
  /** What the page offers instead, per authored candidate. */
  nearest?: string[];
}

const rows: Row[] = [];

async function main() {
  const browser = await chromium.launch({ headless: true });
  const { surface, context } = await PlaywrightSurface.create(browser, { baseUrl: BASE });
  const page = surface.page;
  const weights = surface.profile.familyWeights;

  // login
  await page.goto(`${BASE}/`, { waitUntil: "domcontentloaded" });
  await page.fill('input[name="username"]', USER);
  await page.fill('input[name="password"]', PASS);
  await page.click('input[type="submit"], button[type="submit"]');
  await page.waitForLoadState("domcontentloaded");
  console.log("logged in ->", page.url());

  // Find a real draft invoice so the facid=* targets have somewhere to resolve.
  await page.goto(`${BASE}/compta/facture/list.php`, { waitUntil: "domcontentloaded" });
  const draftHref = await page
    .locator('a[href*="facid="], a[href*="/compta/facture/card.php?id="]')
    .first()
    .getAttribute("href")
    .catch(() => null);
  const facid =
    process.env["FACID"] ?? draftHref?.match(/(?:facid|id)=(\d+)/)?.[1] ?? null;
  console.log("draft invoice for card-page targets:", facid ?? "NONE FOUND");

  // Which live page each fixture Target should be evaluated against.
  const pageFor = (capId: string, step: number | null): string => {
    if (capId === "dolibarr.get_customer_summary") {
      if (step === null) return "/societe/card.php";
      return step <= 2 ? "/societe/list.php" : "/societe/card.php";
    }
    if (step === null) return facid ? `/compta/facture/card.php?facid=${facid}` : "/compta/facture/card.php?action=create";
    return step <= 2
      ? "/compta/facture/card.php?action=create"
      : facid
        ? `/compta/facture/card.php?facid=${facid}`
        : "/compta/facture/card.php?action=create";
  };

  // A concrete third-party card, for the get_customer_summary card targets.
  await page.goto(`${BASE}/societe/list.php`, { waitUntil: "domcontentloaded" });
  const socHref = await page
    .locator('a[href*="societe/card.php?socid="]')
    .first()
    .getAttribute("href")
    .catch(() => null);
  const socid = socHref?.match(/socid=(\d+)/)?.[1] ?? null;
  console.log("third party for card-page targets:", socid ?? "NONE FOUND");

  const resolvePath = (p: string): string =>
    p === "/societe/card.php" && socid ? `/societe/card.php?socid=${socid}` : p;

  const fixtures: [string, Capability][] = [];
  for (const f of [
    "fixtures/legacy-hand-authored/dolibarr.get_customer_summary.v1.json",
    "fixtures/legacy-hand-authored/dolibarr.create_draft_invoice.v1.json",
  ]) {
    const parsed = safeParseCapability(JSON.parse(readFileSync(f, "utf8")));
    if (!parsed.ok) throw new Error(`${f} invalid: ${JSON.stringify(parsed.issues)}`);
    fixtures.push([f, parsed.value]);
  }

  const obsCache = new Map<string, Observation>();
  const observe = async (path: string): Promise<Observation> => {
    const cached = obsCache.get(path);
    if (cached) return cached;
    await page.goto(new URL(path, BASE).toString(), { waitUntil: "domcontentloaded" });
    await page.waitForLoadState("networkidle").catch(() => undefined);
    const o = await surface.perceive();
    obsCache.set(path, o);
    console.log(`  observed ${path} -> ${o.elements.length} elements`);
    return o;
  };

  for (const [, cap] of fixtures) {
    console.log(`\n=== ${cap.id} ===`);
    for (const { where, step, target } of collectTargets(cap)) {
      const path = resolvePath(pageFor(cap.id, step));
      const observation = await observe(path);
      const r = resolveTarget(target, observation, weights);
      const scored = scoreElements(target, observation, weights);
      const offered = new Set<string>();
      if (scored[0]) for (const s of scored[0].element.signals) offered.add(s.family);

      rows.push({
        capability: cap.id,
        where,
        description: target.description,
        page: path,
        resolved: r.ok,
        score: r.ok ? +r.score.toFixed(3) : scored[0] ? +scored[0].score.toFixed(3) : null,
        reason: r.ok ? "resolved" : r.reason,
        matchedFamilies: r.ok ? r.matchedFamilies : scored[0]?.matchedFamilies ?? [],
        offered: [...offered],
        ...(r.ok ? {} : { nearest: nearestOffers(target, observation) }),
      });
      const mark = r.ok ? "OK  " : "FAIL";
      console.log(
        `  ${mark} ${where.padEnd(34)} ${r.ok ? `score ${r.score.toFixed(3)}` : r.reason}`,
      );
    }
  }

  // Which families does the live page actually offer, across everything seen?
  const familyCoverage: Record<string, number> = {};
  let totalElements = 0;
  for (const o of obsCache.values()) {
    totalElements += o.elements.length;
    for (const el of o.elements) {
      for (const s of el.signals) familyCoverage[s.family] = (familyCoverage[s.family] ?? 0) + 1;
    }
  }

  mkdirSync("tools/out", { recursive: true });
  writeFileSync(
    "tools/out/fixture-validation.json",
    JSON.stringify({ rows, familyCoverage, totalElements, socid, facid }, null, 2),
  );

  const resolved = rows.filter((r) => r.resolved).length;
  console.log(`\n${resolved}/${rows.length} targets resolved against the live app`);
  console.log("family coverage across", totalElements, "observed elements:", familyCoverage);

  await context.close();
  await browser.close();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
