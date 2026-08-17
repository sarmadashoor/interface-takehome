/**
 * Vertical slice: discovery → compile → artifact + evidence.
 *
 * Run:  npx tsx tools/discover.ts
 * With a real planner:  ANTHROPIC_API_KEY=sk-... PLANNER=anthropic npx tsx tools/discover.ts
 *
 * Emits exactly the files listed in evidence/MANIFEST.md.
 */
import { chromium } from "playwright";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { PlaywrightSurface } from "../src/adapters/playwright/PlaywrightSurface";
import { ScriptedPlanner, type ScriptStep } from "../src/adapters/planner/ScriptedPlanner";
import { AnthropicPlanner } from "../src/adapters/anthropic/AnthropicPlanner";
import { runDiscovery, type DiscoveryGoal, type Transcript } from "../src/domain/discovery/runner";
import { compileFlow, type CompileReport } from "../src/domain/compile/compileFlow";
import { safeParseAppProfile, safeParseCapability } from "../src/domain/schema.zod";
import { checkCapabilityIntegrity, errorsOnly } from "../src/domain/integrity";
import { buildEvidenceFields, declaredKeys, outboundPolicyFor, redactUrl } from "../src/domain/redaction";
import { checkDispatchAllowed, validateAllowlist, type ActionAllowlist } from "../src/domain/chokepoint";
import { priceUsage, replayCost, ZERO_USAGE, type PlannerUsage } from "../src/domain/cost";
import type { Planner } from "../src/domain/ports.discovery";
import type { OwnershipState } from "../src/domain/ownership";
import type { ParamSpec } from "../src/domain/schema";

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
const CUSTOMER = "aaa";

const p = (
  type: ParamSpec["type"],
  description: string,
  sensitivity: ParamSpec["sensitivity"] = "internal",
  required = true,
): ParamSpec => ({ type, required, description, sensitivity });

/* ------------------------------------------------------------------ */
/* Goal 1 — read-only. Runs FIRST: proves the loop without writing.     */
/* ------------------------------------------------------------------ */

const GOAL_SUMMARY: DiscoveryGoal = {
  id: "get_customer_summary",
  capabilityId: "dolibarr.get_customer_summary",
  title: "Get customer summary",
  description:
    "Look up a customer (third party) by name and read back the identifying fields shown on its card. Read-only: nothing is created or modified.",
  entryPath: "/societe/list.php",
  risk: "read",
  parameters: { customerRef: { value: CUSTOMER, spec: p("string", "Third-party name to search for.") } },
  outputs: {
    // Requested, and deliberately left requested even though discovery could
    // not reach it. See the compiler notes in the compile report.
    name: p("string", "Registered third-party name as shown on the card."),
    customerCode: p("string", "Dolibarr customer code."),
    currency: p("string", "Customer's currency."),
    // Deliberately requested even though the label heuristic does not reach it.
    // Discovery reporting that it cannot read this is more useful than quietly
    // dropping it from the goal — see NOTES.md.
    town: p("string", "Town from the third-party address block."),
  },
  outcomes: [
    { code: "NOT_FOUND", description: "No third party matches the supplied name." },
    { code: "PERMISSION_DENIED", description: "The account may not read third parties; escalate to a supervisor." },
  ],
  maxSteps: 14,
  // Raised from 120s. Run 2 stopped on `timeout` at 12 of a permitted 14 steps,
  // so the STEP budget — the bound that actually expresses "this capability
  // should be reachable in N actions" — was never the thing that fired. A
  // wall-clock bound that pre-empts the step bound measures the network and the
  // model's latency, not the app. 10 minutes is deliberately generous: it is a
  // backstop against a hang, not a budget.
  timeoutMs: 600_000,
};

const SCRIPT_SUMMARY: ScriptStep[] = [
  { rationale: "Open the third-party list, the entry point for customer lookup.", action: { kind: "navigate", path: "/societe/list.php" } },
  {
    rationale: "Type the customer name into the list's name filter.",
    action: { kind: "fill", value: { from: "input", name: "customerRef" } },
    find: { domName: "search_nom" },
  },
  {
    rationale: "Submit the filter to narrow the list to the matching customer.",
    action: { kind: "click" },
    find: { domName: "button_search_x" },
  },
  {
    rationale: "Open the matching customer's card from the filtered result row.",
    action: { kind: "click" },
    find: { textContains: "$customerRef", pathContains: "> a" },
    whenUrlContains: "societe/list.php",
  },
  // NO STEP FOR `name` either, for the same reason as `town` below: on the
  // customer card the registered name is rendered inside the header block and
  // is not a discrete addressable element — the only elements whose text
  // contains it are an unrelated menu entry and event-log rows.
  { rationale: "Read the Dolibarr customer code.", action: { kind: "extract", into: "customerCode", coerce: "string" }, find: { labelEquals: "Customer Code" }, whenUrlContains: "societe/card.php" },
  { rationale: "Read the customer's currency.", action: { kind: "extract", into: "currency", coerce: "string" }, find: { labelEquals: "Currency" }, whenUrlContains: "societe/card.php" },
  // NO STEP FOR `town`. Discovery found no way to reach it: the label heuristic
  // reads the first cell of the enclosing <tr>, which works on the invoice card
  // (a clean two-column table) but not on the customer card, where the address
  // sits in a free-form block. `town` stays in the goal's requested outputs on
  // purpose — the compiler then records that it was asked for and never
  // produced, which is a more useful artifact than quietly dropping it.
];

/* ------------------------------------------------------------------ */
/* Goal 2 — reversible_write. Creates real state (PROV numbers grow).   */
/* ------------------------------------------------------------------ */

const GOAL_INVOICE: DiscoveryGoal = {
  id: "create_draft_invoice",
  capabilityId: "dolibarr.create_draft_invoice",
  title: "Create draft customer invoice",
  description:
    "Create a DRAFT customer invoice for a third party and read back its reference and header fields. The invoice is left in draft and is not validated, so nothing is posted to accounting.",
  entryPath: "/compta/facture/card.php?action=create",
  risk: "reversible_write",
  parameters: { customerRef: { value: CUSTOMER, spec: p("string", "Third-party to invoice.") } },
  outputs: {
    invoiceRef: p("string", "Provisional invoice reference assigned while the invoice is a draft."),
    invoiceType: p("string", "Invoice type as displayed.", "public"),
    invoiceDate: p("string", "Invoice date as displayed.", "public"),
  },
  outcomes: [
    { code: "NOT_FOUND", description: "The customer could not be resolved." },
    { code: "PERMISSION_DENIED", description: "The account may not create invoices; escalate to a supervisor." },
  ],
  maxSteps: 12,
  // See GOAL_SUMMARY: wall clock is a hang backstop, the step budget is the bound.
  timeoutMs: 600_000,
};

const SCRIPT_INVOICE: ScriptStep[] = [
  { rationale: "Open the new-invoice form.", action: { kind: "navigate", path: "/compta/facture/card.php?action=create" } },
  {
    rationale: "Choose the customer to invoice.",
    action: { kind: "select", value: { from: "input", name: "customerRef" } },
    find: { domId: "socid" },
  },
  {
    rationale: "Submit the form to create the draft invoice.",
    action: { kind: "click" },
    find: { domName: "save" },
  },
  { rationale: "Read the provisional invoice reference from the card header.", action: { kind: "extract", into: "invoiceRef", coerce: "string" }, find: { pathContains: "div#id-left" }, whenUrlContains: "facid=" },
  { rationale: "Read the invoice type.", action: { kind: "extract", into: "invoiceType", coerce: "string" }, find: { labelEquals: "Type" }, whenUrlContains: "facid=" },
  { rationale: "Read the invoice date.", action: { kind: "extract", into: "invoiceDate", coerce: "string" }, find: { labelEquals: "Invoice date" }, whenUrlContains: "facid=" },
];

/* ------------------------------------------------------------------ */

async function main() {
  const profileParsed = safeParseAppProfile(JSON.parse(readFileSync("profiles/dolibarr.json", "utf8")));
  if (!profileParsed.ok) throw new Error(`app profile invalid: ${JSON.stringify(profileParsed.issues)}`);
  const profile = profileParsed.value;

  // Validated, not cast — same reason as tools/replay.ts. Discovery is the path
  // where a MODEL picks the actions, so a silently-broken allowlist matters more
  // here, not less.
  const allowlistPath = process.env["ALLOWLIST"] ?? "config/allowlist.json";
  const allowlistParsed = validateAllowlist(JSON.parse(readFileSync(allowlistPath, "utf8")));
  if (!allowlistParsed.ok) {
    console.error(`\nREFUSED before launching: ${allowlistPath} is not a usable allowlist\n`);
    for (const p of allowlistParsed.problems) console.error(`  ${p.path}: ${p.message}`);
    process.exit(2);
  }
  const allowlist: ActionAllowlist = allowlistParsed.allowlist;

  const usingAnthropic = process.env["PLANNER"] === "anthropic";
  if (usingAnthropic && !process.env["ANTHROPIC_API_KEY"]) {
    throw new Error("PLANNER=anthropic requires ANTHROPIC_API_KEY");
  }

  // The run list and the clobber check happen BEFORE the browser launches.
  // Refusing after logging in would still be correct and would still waste a
  // browser, a login, and the reviewer's attention on an error that was
  // knowable from the filesystem alone.
  const allRuns: { goal: DiscoveryGoal; script: ScriptStep[]; mode: "unattended" | "attended" }[] = [
    // READ-ONLY FIRST. Proves the loop end to end without writing anything.
    { goal: GOAL_SUMMARY, script: SCRIPT_SUMMARY, mode: "unattended" },
    // Writes state. PROV numbers will accumulate; that is expected.
    { goal: GOAL_INVOICE, script: SCRIPT_INVOICE, mode: "attended" },
  ];

  /**
   * `GOALS=a,b` re-runs a subset.
   *
   * The ordering above is NOT a preference, so a subset run must not be able to
   * reorder it: read-only runs first so the loop is proven before anything
   * writes. Filtering preserves that order rather than following the order the
   * caller typed.
   *
   * Cross-cutting evidence is MERGED, not overwritten, when a subset runs — see
   * mergeRows/mergeSummary below. A partial re-run that silently deleted the
   * other goal's evidence would be a worse bug than the one being fixed.
   */
  // 3.1: a goal and its target are INPUT, not source. `--goal <id>` selects a
  // registered goal; `--goal-file <path>` supplies one wholesale, so a goal the
  // repository has never seen can be run without editing this file. `--entry`
  // overrides the target entry point for either.
  //
  // The registry remains, because the two shipped goals are also the fixtures
  // the evidence refers to and they must stay runnable by name.
  const argv = process.argv.slice(2);
  const argOf = (flag: string): string | undefined => {
    const i = argv.indexOf(flag);
    return i >= 0 ? argv[i + 1] : undefined;
  };

  const goalFile = argOf("--goal-file");
  if (goalFile !== undefined) {
    const supplied = JSON.parse(readFileSync(goalFile, "utf8")) as DiscoveryGoal;
    const entry = argOf("--entry");
    if (entry !== undefined) supplied.entryPath = entry;
    allRuns.length = 0;
    allRuns.push({ goal: supplied, script: [], mode: supplied.risk === "read" ? "unattended" : "attended" });
    console.log(`(goal supplied from ${goalFile}: ${supplied.id} -> ${supplied.entryPath})`);
  }

  const entryOverride = argOf("--entry");
  if (entryOverride !== undefined && goalFile === undefined) {
    for (const r of allRuns) r.goal.entryPath = entryOverride;
  }

  const force = argv.includes("--force");
  /**
   * Where this run writes its `store/` and `evidence/`. Defaults to the
   * repository root, because that IS how the committed artifacts were produced.
   *
   * `--out runs/scripted` gives a reviewer a full discover -> compile -> artifact
   * run that touches nothing shipped, which is what makes the free scripted
   * demo safe to run before they have read anything.
   */
  const outRoot = argOf("--out") ?? ".";
  const storeDir = `${outRoot}/store`;
  const evidenceDir = `${outRoot}/evidence`;

  const only = (argOf("--goal") ?? process.env["GOALS"] ?? "")
    .split(",")
    .map((g) => g.trim())
    .filter((g) => g !== "");
  const runs = only.length === 0 ? allRuns : allRuns.filter((r) => only.includes(r.goal.id));
  if (runs.length === 0) throw new Error(`GOALS matched nothing; known goals: ${allRuns.map((r) => r.goal.id).join(", ")}`);
  const partial = runs.length !== allRuns.length;
  if (partial) console.log(`(partial run: ${runs.map((r) => r.goal.id).join(", ")} — other goals' evidence is preserved)`);

  // ---- REFUSE TO CLOBBER SHIPPED ARTIFACTS ----------------------------
  //
  // `store/` and `evidence/` are the DELIVERABLE. REPORT.md cites specific
  // numbers out of them, and the README asks a reviewer to replay them. Without
  // this check, the first thing a reviewer who runs discovery does — before
  // replaying anything — is spend real money to destroy the artifacts the
  // write-up is about, irreversibly, with no prompt.
  //
  // Refusing by default is the only safe direction here: re-running discovery
  // is always available behind a flag, whereas the overwritten artifact is gone
  // and cannot be regenerated identically (the planner is not deterministic).
  const wouldClobber = runs.flatMap(({ goal }) => {
    const paths = [`${storeDir}/${goal.capabilityId}.v1.json`, `${evidenceDir}/${goal.id}`];
    return paths.filter((p) => existsSync(p)).map((p) => ({ goal: goal.id, path: p }));
  });
  if (wouldClobber.length > 0 && !force) {
    const list = wouldClobber.map((w) => `  ${w.path}`).join("\n");
    throw new Error(
      `discovery would overwrite artifacts that are already committed:\n${list}\n\n` +
        `These are the deliverable — REPORT.md cites them and the README asks you to replay them.\n` +
        `Write somewhere else instead:  --out runs/scripted\n` +
        `Replay needs no API key and costs nothing:\n` +
        `  npx tsx tools/replay.ts ${runs[0]!.goal.capabilityId} customerRef=aaa\n\n` +
        `To re-discover anyway (this calls the model and costs roughly $0.70 per goal):\n` +
        `  ... --force`,
    );
  }
  if (wouldClobber.length > 0) {
    console.log(`(--force: overwriting ${wouldClobber.length} existing artifact/evidence path(s))`);
  }


  const browser = await chromium.launch({ headless: true });
  const { surface, context } = await PlaywrightSurface.create(browser, { baseUrl: BASE });
  const page = surface.page;

  await page.goto(`${BASE}/`, { waitUntil: "domcontentloaded" });
  await page.fill('input[name="username"]', USER);
  await page.fill('input[name="password"]', PASS);
  await page.click('input[type="submit"], button[type="submit"]');
  await page.waitForLoadState("domcontentloaded");
  console.log("logged in ->", page.url());

  // Ownership is AUTOMATION throughout this run; the guard is still asserted on
  // every action. See policy-refusals.json for what the guard actually refused.
  const ownership = (): OwnershipState => "AUTOMATION";
  const policyRefusals: unknown[] = [];
  // PERCEPTION REPORT. One row per (goal, url) the run actually observed, with
  // the count BEFORE chrome exclusion and AFTER, plus the planner's cap so a
  // reviewer can see at a glance whether the observation was still truncated.
  // Recording "still over the cap" is the point; the cap is not raised to hide it.
  const perceptionRows: unknown[] = [];
  mkdirSync(evidenceDir, { recursive: true });
  mkdirSync(storeDir, { recursive: true });

  const summary: string[] = ["# Discovery run summary", ""];
  summary.push(`Planner: **${usingAnthropic ? "anthropic (live)" : "scripted (deterministic)"}**`);
  summary.push(`App: dolibarr 23.0.3 @ ${BASE}`, "");

  for (const { goal, script, mode } of runs) {
    console.log(`\n=== ${goal.id} (risk=${goal.risk}, mode=${mode}) ===`);
    const dir = `${evidenceDir}/${goal.id}`;
    mkdirSync(dir, { recursive: true });

    // The outbound policy is derived from the goal's own parameters: the
    // caller's non-restricted inputs may echo, restricted ones never may.
    const anthropic = usingAnthropic
      ? new AnthropicPlanner({ outbound: outboundPolicyFor(goal.parameters) })
      : undefined;
    const planner: Planner =
      anthropic ??
      new ScriptedPlanner(goal.id, script, Object.fromEntries(Object.entries(goal.parameters).map(([k, v]) => [k, v.value])));
    const plannerId = (planner as { id?: string }).id ?? "unknown";

    // ---- POLICY PROBE: attempt the write goal unattended first. -------
    // A reversible_write being discovered has approval "draft" (it does not
    // exist yet), so unattended discovery must be refused. This is a real
    // refusal recorded in evidence, not a unit test.
    if (goal.risk !== "read") {
      const probe = await runDiscovery(goal, {
        allowlist,
        surface,
        planner: new ScriptedPlanner(`${goal.id}-probe`, script, {}),
        plannerId: "policy-probe",
        ownership,
        now: () => Date.now(),
        mode: "unattended",
      });
      const refused = probe.entries.find((e) => e.refusal);
      if (refused) {
        policyRefusals.push({
          goal: goal.id,
          mode: "unattended",
          iteration: refused.iteration,
          actionKind: refused.action.kind,
          kind: refused.refusal!.kind,
          reason: refused.refusal!.reason,
        });
        console.log(`  policy probe: REFUSED unattended -> ${refused.refusal!.reason}`);
      } else {
        console.log("  policy probe: not refused (unexpected)");
      }
      // RESET TO THE ENTRY POINT, THROUGH THE CHOKEPOINT.
      //
      // This was a raw `page.goto`, which made it the one navigation in the
      // whole system that reached the live application without passing
      // `checkDispatchAllowed` — in discovery, the path where a MODEL chooses
      // what happens next. Replay routes its equivalent entry navigation
      // through `dispatch` (executor.ts, goToEntryPoint) precisely so an entry
      // point outside the permitted routes is refused; discovery had no such
      // guard. Same function, same context the runner builds, so an entry path
      // this deployment may not reach is refused here too rather than silently
      // loaded. Login stays outside: it is session setup, not an agent action.
      const entryAction = { kind: "navigate" as const, path: goal.entryPath };
      const entryRefusal = checkDispatchAllowed({
        ownership: ownership(),
        risk: goal.risk,
        approval: "draft",
        mode,
        allowlist,
        action: entryAction,
        origin: surface.profile.origin,
      });
      if (entryRefusal) {
        throw new Error(
          `entry navigation to "${goal.entryPath}" refused at the chokepoint: ${entryRefusal.reason}`,
        );
      }
      const entryResult = await surface.act(entryAction);
      if (!entryResult.ok) {
        throw new Error(`entry navigation to "${goal.entryPath}" failed: ${entryResult.reason}`);
      }
    }

    const transcript: Transcript = await runDiscovery(goal, {
      allowlist,
      surface,
      planner,
      plannerId,
      ownership,
      now: () => Date.now(),
      mode,
      onEvent: (e) => {
        if (e.kind === "acted") console.log(`  [${e.detail["iteration"]}] ${e.detail["kind"]} ok=${e.detail["ok"]} -> ${e.detail["url"]}`);
        if (e.kind === "refused") console.log(`  [${e.detail["iteration"]}] REFUSED ${e.detail["reason"]}`);
      },
    });
    console.log(`  stop: ${transcript.stop.reason} @${transcript.stop.atIteration} — ${transcript.stop.detail}`);

    const PLANNER_CAP = 120;
    const seenUrls = new Set<string>();
    for (const e of transcript.entries) {
      // Dedup on the REDACTED url: two visits to different records are the
      // same page for this report's purposes, and keying on the raw url would
      // put one row per record id into the evidence.
      const url = redactUrl(e.observedUrl);
      if (e.perception === undefined || seenUrls.has(url)) continue;
      seenUrls.add(url);
      perceptionRows.push({
        goal: goal.id,
        url,
        addressableBeforeFiltering: e.perception.addressable,
        excludedAsChrome: e.perception.excludedAsChrome,
        keptAfterFiltering: e.perception.kept,
        plannerCap: PLANNER_CAP,
        stillExceedsCap: e.perception.kept > PLANNER_CAP,
        byTier: e.perception.byTier,
      });
    }

    // ---- cost: what discovery spent, and what replay will spend ----
    const usage: PlannerUsage = anthropic?.usage ?? ZERO_USAGE;
    const modelForCost = anthropic ? anthropic.id.replace(/^anthropic:/, "") : "(none — scripted planner, no model calls)";
    const discoveryCost = priceUsage(modelForCost, usage);
    const cost = {
      goal: goal.id,
      discovery: discoveryCost,
      // Recorded every run, not only when a model was used. The contrast is the
      // point: discovery pays once, replay pays nothing, forever — and replay's
      // zero is structural (dependency-cruiser forbids replay from reaching the
      // Planner port), not merely observed.
      replay: replayCost(),
    };
    writeFileSync(`${dir}/cost.json`, JSON.stringify(cost, null, 2));

    // ---- compile ----
    const { capability, report } = compileFlow({
      goal,
      transcript,
      profile,
      compilerVersion: "flow-compiler/0.2.0",
      // The surface the flow was observed on, so minConfidence lands on the
      // same scale the resolver will score with at replay time.
      familyWeights: surface.profile.familyWeights,
      discoveredAt: transcript.startedAt,
      appVersionObserved: profile.versionObserved,
    });

    const validated = safeParseCapability(capability);
    const integrity = validated.ok ? checkCapabilityIntegrity(validated.value) : [];
    const integrityErrors = errorsOnly(integrity);

    // ---- evidence, all redacted at capture ----
    const declared = declaredKeys(capability.contract.inputs, capability.contract.outputs);
    const redactionReport: unknown[] = [];
    const safeEntries = transcript.entries.map((e) => {
      const { fields, report: rr } = buildEvidenceFields(declared, {
        stepIndex: e.iteration,
        // A URL's path is schema; its query VALUES are content. Redacted here
        // rather than at the surface so the runner still navigates for real.
        url: redactUrl(e.observedUrl),
        title: e.observedTitle, // dropped by the allowlist; kept here to prove it
        actionKind: e.action.kind,
        reason: e.rationale,
      });
      redactionReport.push({ iteration: e.iteration, ...rr });
      return {
        ...e,
        observedUrl: redactUrl(e.observedUrl),
        urlAfter: e.urlAfter === undefined ? undefined : redactUrl(e.urlAfter),
        // The extracted VALUE never enters evidence — only whether it read.
        result: e.result?.ok === true ? { ok: true } : e.result,
        observedText: undefined,
        observedTitle: "[redacted-page-title]",
        observedSignals: e.observedSignals?.map(redactSignal),
        evidenceFields: fields,
      };
    });

    writeFileSync(
      `${dir}/transcript.json`,
      JSON.stringify({ ...transcript, finalUrl: redactUrl(transcript.finalUrl), entries: safeEntries }, null, 2),
    );
    writeFileSync(
      `${dir}/proposals.jsonl`,
      transcript.entries
        .map((e) => JSON.stringify({ iteration: e.iteration, accepted: true, action: e.action, handle: e.handle }))
        .concat(transcript.rejectedProposals.map((r) => JSON.stringify({ ...r, accepted: false })))
        .join("\n") + "\n",
    );
    writeFileSync(`${dir}/stop.json`, JSON.stringify(transcript.stop, null, 2));
    writeFileSync(`${dir}/redaction-report.json`, JSON.stringify(redactionReport, null, 2));
    writeFileSync(`${dir}/compile-report.md`, renderCompileReport(report, transcript, integrityErrors));
    writeFileSync(
      `${dir}/signal-provenance.json`,
      JSON.stringify(report.steps.map((s) => ({ step: s.index, signals: s.mintedSignals })), null, 2),
    );
    writeFileSync(`${dir}/steps.md`, renderSteps(transcript));

    const artifactPath = `${storeDir}/${capability.id}.v${capability.version}.json`;
    writeFileSync(artifactPath, JSON.stringify(capability, null, 2) + "\n");

    summary.push(`## ${goal.id}`);
    summary.push(`- risk **${goal.risk}**, run mode **${mode}**`);
    summary.push(`- steps taken: **${transcript.entries.filter((e) => e.dispatched).length}** (max ${goal.maxSteps})`);
    summary.push(`- stop: **${transcript.stop.reason}** at iteration ${transcript.stop.atIteration} — ${transcript.stop.detail}`);
    summary.push(`- compiled: ${report.stepsCompiled} steps, ${report.signalsMinted} signals, ${report.watchersInjected.length} watchers injected`);
    summary.push(`- artifact: \`${artifactPath}\` — zod ${validated.ok ? "VALID" : "INVALID"}, integrity errors: ${integrityErrors.length}`);
    summary.push(`- non-idempotent steps: ${report.steps.filter((s) => !s.idempotence.idempotent).map((s) => s.index).join(", ") || "none"}`);
    const firstPerception = transcript.entries.find((e) => e.perception)?.perception;
    if (firstPerception) {
      summary.push(
        `- perception (entry page): ${firstPerception.addressable} addressable -> ` +
          `${firstPerception.kept} kept (${firstPerception.excludedAsChrome} excluded as chrome)` +
          `${firstPerception.kept > 120 ? " — **still above the 120 cap**, see perception-report.json" : ""}`,
      );
    }
    summary.push(
      `- discovery cost: ${usage.requests} request(s), ${usage.inputTokens} in / ${usage.outputTokens} out tokens, ` +
        `${discoveryCost.usd.total === null ? "n/a" : `$${discoveryCost.usd.total.toFixed(4)}`} — **replay cost: $0.0000, forever**`,
    );
    summary.push("");
    console.log(`  -> ${artifactPath} (zod ${validated.ok ? "valid" : "INVALID"}, ${integrityErrors.length} integrity errors)`);
    if (!validated.ok) console.log("  issues:", JSON.stringify(validated.issues).slice(0, 400));
  }

  const ranIds = new Set(runs.map((r) => r.goal.id));
  writeFileSync(`${evidenceDir}/policy-refusals.json`, JSON.stringify(mergeRows(`${evidenceDir}/policy-refusals.json`, policyRefusals, ranIds), null, 2));
  writeFileSync(`${evidenceDir}/perception-report.json`, JSON.stringify(mergeRows(`${evidenceDir}/perception-report.json`, perceptionRows, ranIds), null, 2));
  writeFileSync(
    `${evidenceDir}/app-profile-injection.json`,
    JSON.stringify(
      { profile: profile.product, versionObserved: profile.versionObserved, watchers: profile.watchers.map((w) => ({ name: w.name, classify: w.classify, outcomeCode: w.outcomeCode })), injectedInto: allRuns.map((r) => r.goal.capabilityId) },
      null,
      2,
    ),
  );
  writeFileSync(`${evidenceDir}/run-summary.md`, mergeSummary(`${evidenceDir}/run-summary.md`, summary, ranIds, partial));

  await context.close();
  await browser.close();
  console.log("\nevidence written.");
}

/**
 * Signal payloads are not uniformly safe to record.
 *
 * `dom_id`, `dom_name` and `structural_path` are server-authored schema — they
 * describe the application, not the record being operated on. An
 * `ax_role_name`'s name and an element's text are RENDERED CONTENT, and on this
 * application the accessible name is frequently the field's current value, so
 * recording it verbatim would put a live customer name or invoice reference
 * into evidence. Family and role are kept; the rendered payload is not.
 */
function redactSignal(s: Record<string, unknown>): Record<string, unknown> {
  if (s["family"] === "ax_role_name") {
    return { family: "ax_role_name", role: s["role"], name: "[redacted-rendered-text]" };
  }
  return s;
}

function renderSteps(t: Transcript): string {
  const out = [`# ${t.capabilityId} — discovered steps`, "", `Planner: ${t.planner}`, `Entry: ${t.entryPath}`, ""];
  t.entries.forEach((e) => {
    out.push(`### ${e.iteration}. ${e.action.kind}${e.dispatched ? "" : " (not dispatched)"}`);
    out.push(`- intent: ${e.rationale}`);
    if (e.handle) out.push(`- element: ${describe(e)}`);
    if (e.refusal) out.push(`- **REFUSED** (${e.refusal.kind}): ${e.refusal.reason}`);
    if (e.result) out.push(`- result: ${e.result.ok ? "ok" : `FAILED — ${e.result.reason}`}`);
    if (e.extractedInto) out.push(`- extracted into \`${e.extractedInto}\`: ${e.extractedOk ? "value read" : "**no value**"}`);
    out.push(`- url after: ${e.urlAfter === undefined ? "(unchanged)" : redactUrl(e.urlAfter)}`);
    out.push("");
  });
  out.push(`**Stop:** ${t.stop.reason} at ${t.stop.atIteration} — ${t.stop.detail}`);
  return out.join("\n");
}

function describe(e: { observedSignals?: { family: string }[] }): string {
  return (e.observedSignals ?? []).map((s) => s.family).join(", ") || "(no signals)";
}

function renderCompileReport(r: CompileReport, t: Transcript, integrityErrors: unknown[]): string {
  const out = [
    `# Compile report — ${r.capabilityId} v${r.version}`,
    "",
    `Source transcript: ${t.goalId} (planner \`${t.planner}\`, stop \`${t.stop.reason}\`)`,
    `Compiled ${r.stepsCompiled} steps, minted ${r.signalsMinted} signals.`,
    `Integrity errors: ${integrityErrors.length}`,
    "",
    "## Inputs identified",
    ...(r.inputsIdentified.length ? r.inputsIdentified.map((i) => `- \`${i.name}\` — ${i.because}`) : ["- none"]),
    "",
    "## Outputs identified",
    ...(r.outputsIdentified.length ? r.outputsIdentified.map((o) => `- \`${o.name}\` — ${o.because}`) : ["- none"]),
    "",
    "## Watchers injected from the app profile",
    ...r.watchersInjected.map((w) => `- \`${w.name}\` (${w.from})`),
    "",
    "## Per-step reasoning",
    "",
  ];
  for (const s of r.steps) {
    out.push(`### Step ${s.index} — ${s.actionKind}`);
    out.push(`*Intent:* ${s.intent}`);
    out.push("");
    out.push(`**Idempotence: \`${s.idempotence.idempotent}\`** (rule \`${s.idempotence.rule}\`)`);
    out.push(`> ${s.idempotence.reason}`);
    out.push("");
    out.push(`Observed families: ${s.observedFamilies.join(", ") || "(none)"}${s.droppedFamilies.length ? ` — dropped: ${s.droppedFamilies.join(", ")}` : ""}`);
    if (s.mintedSignals.length === 0) {
      out.push("");
      out.push("No target minted (action needs no element).");
    } else {
      out.push("");
      for (const m of s.mintedSignals) {
        out.push(`- **\`${m.id}\`** (${m.family}) conf ${m.confidence}, stability \`${m.stability}\``);
        out.push(`  - ${m.note}`);
      }
    }
    out.push("");
  }
  if (r.notes.length) {
    out.push("## Compiler notes");
    out.push(...r.notes.map((n) => `- ${n}`));
  }
  return out.join("\n");
}

/**
 * Merge goal-keyed evidence rows across a partial run.
 *
 * Rows for goals that just ran are replaced; rows for goals that did not are
 * kept exactly as they were. The alternative — rewriting the file from this
 * run's rows alone — would quietly delete evidence for a goal whose run still
 * stands, which is the kind of loss that is only noticed much later.
 */
function mergeRows(path: string, fresh: unknown[], ranIds: Set<string>): unknown[] {
  let existing: unknown[] = [];
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (Array.isArray(parsed)) existing = parsed;
  } catch {
    /* no prior file, or unreadable: treat as empty rather than fail the run */
  }
  const kept = existing.filter((r) => {
    const id = (r as { goal?: unknown }).goal;
    return typeof id !== "string" || !ranIds.has(id);
  });
  return [...kept, ...fresh];
}

/**
 * Same idea for the human-readable summary: replace the `## <goal>` sections
 * that just ran, keep the rest, and say plainly at the top that the file is a
 * composite of runs at different times — otherwise a reader would take two
 * sections as one run.
 */
function mergeSummary(path: string, fresh: string[], ranIds: Set<string>, partial: boolean): string {
  if (!partial) return fresh.join("\n");
  let previous = "";
  try {
    previous = readFileSync(path, "utf8");
  } catch {
    return fresh.join("\n");
  }
  const sectionsOf = (text: string): Map<string, string> => {
    const out = new Map<string, string>();
    for (const chunk of text.split(/^## /m).slice(1)) {
      out.set(chunk.split("\n", 1)[0]!.trim(), "## " + chunk.trimEnd());
    }
    return out;
  };
  const merged = sectionsOf(previous);
  for (const [id, body] of sectionsOf(fresh.join("\n"))) merged.set(id, body);
  const header = fresh.slice(0, fresh.findIndex((l) => l.startsWith("## ")));
  return [
    ...header,
    `> Composite: sections were produced by different runs. Only ${[...ranIds].join(", ")} ran most recently; the others are preserved from their own run.`,
    "",
    ...merged.values(),
    "",
  ].join("\n");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
