/**
 * REPLAY CLI — the production execution path, against a live application.
 *
 *   npx tsx tools/replay.ts <capability-id> [--version N] [key=value ...]
 *                           [--allowlist path] [--mode attended|unattended]
 *
 * Example:
 *   npx tsx tools/replay.ts dolibarr.get_customer_summary customerRef=aaa
 *
 * NO LLM IN THE DECISION LOOP. Three independent things say so, and they say it
 * in increasing order of trustworthiness:
 *
 *   1. This file imports no planner and no SDK. (A convention.)
 *   2. `.dependency-cruiser.cjs` forbids `src/domain/replay/**` from importing
 *      `ports.discovery.ts`, so the executor could not reach a Planner even by
 *      mistake. `npm run lint` fails otherwise. (A build failure.)
 *   3. `assertPlannerUnreachable()` below walks this process's own resolved
 *      module graph at runtime and fails the run if the Anthropic SDK or the
 *      Planner port was loaded at all. (An observation of what actually ran.)
 *
 * (2) is the strong guarantee and (3) is the honest one: a build rule proves
 * what the source says, and only inspecting the loaded modules proves what this
 * particular process did. They fail for different reasons, which is the point of
 * having both.
 */
import { chromium } from "playwright";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { PlaywrightSurface } from "../src/adapters/playwright/PlaywrightSurface";
import { PlaywrightEvidence } from "../src/adapters/playwright/PlaywrightEvidence";
import { FaultProxySurface, type ArmedFault } from "../src/adapters/playwright/FaultProxySurface";
import { FileOperator } from "../src/adapters/operator/FileOperator";
import { FsStore } from "../src/adapters/fs/FsStore";
import { defaultHandoffDir } from "./paths";
import { executeReplay } from "../src/domain/replay/executor";
import { checkCapabilityIntegrity, errorsOnly } from "../src/domain/integrity";
import { formatInputProblems, validateInputs } from "../src/domain/inputs";
import { checkDispatchAllowed, validateAllowlist, type ActionAllowlist } from "../src/domain/chokepoint";
import type { Capability, ReplayResult, SignalFamily } from "../src/domain/schema";
import type { Surface } from "../src/domain/ports";

import type { RunMode } from "../src/domain/policy";

const BASE = "http://localhost:8080";

function requireEnv(name: string): string {
  const v = process.env[name];
  if (v === undefined || v === "") {
    throw new Error(
      `${name} is not set. This tool drives a live Dolibarr and takes its credentials ` +
        `from the environment so that none are stored in the repository.`,
    );
  }
  return v;
}

/**
 * Runtime assertions that this process cannot reach a model.
 *
 * Two checks, and they are NOT equally strong. Saying which is which matters
 * more than having both:
 *
 *   A. CREDENTIAL REMOVAL — strong, and the one to trust. `ANTHROPIC_API_KEY`
 *      is deleted from this process's environment before anything else runs,
 *      and its absence is then asserted. Even if a planner module were somehow
 *      reachable, it has nothing to authenticate with. This is a property of
 *      the running process, not of the source.
 *
 *   B. MODULE-GRAPH SCAN — best-effort, and INCONCLUSIVE under ESM. It reads
 *      the CJS require cache, which is empty when the process was loaded as
 *      ESM. An empty cache means "this check learned nothing", NOT "nothing was
 *      loaded", and it is reported that way. A check that printed
 *      "0 forbidden" off an empty cache would be worse than no check at all —
 *      it reads as a pass.
 *
 * The real guarantee remains `.dependency-cruiser.cjs`: `src/domain/replay/**`
 * cannot import `ports.discovery.ts`, so the executor could not reach a Planner
 * even by mistake, and `npm run lint` fails if that changes.
 */
function assertNoModelAccess(): { credentialRemoved: boolean; moduleScan: string } {
  // A. Remove the credential, then assert.
  const had = process.env["ANTHROPIC_API_KEY"] !== undefined;
  delete process.env["ANTHROPIC_API_KEY"];
  if (process.env["ANTHROPIC_API_KEY"] !== undefined) {
    throw new Error("REPLAY INTEGRITY VIOLATION: ANTHROPIC_API_KEY could not be removed from this process.");
  }

  // B. Best-effort module scan.
  const FORBIDDEN = ["@anthropic-ai/sdk", "ports.discovery", "AnthropicPlanner", "ScriptedPlanner"];
  let loaded: string[] = [];
  try {
    const req = eval("require") as { cache: Record<string, unknown> } | undefined;
    loaded = Object.keys(req?.cache ?? {});
  } catch {
    loaded = [];
  }
  const forbidden = loaded.filter((m) => FORBIDDEN.some((f) => m.includes(f)));
  if (forbidden.length > 0) {
    throw new Error(
      `REPLAY INTEGRITY VIOLATION: a planner module is loaded in this process:\n  ` +
        forbidden.join("\n  ") +
        `\nReplay must make no model calls. This is a hard stop, not a warning.`,
    );
  }

  return {
    credentialRemoved: had,
    moduleScan:
      loaded.length === 0
        ? "INCONCLUSIVE (empty require cache — this process is ESM, so the scan proves nothing)"
        : `${loaded.length} modules scanned, 0 forbidden`,
  };
}

function parseArgs(argv: string[]) {
  const positional: string[] = [];
  const inputs: Record<string, string> = {};
  let version = 1;
  let mode: RunMode = "unattended";
  let allowlistPath = "config/allowlist.json";
  let label: string | undefined;
  let fault: string | undefined;
  /**
   * WHERE THIS RUN WRITES. Defaults to `runs/`, NOT `evidence/`.
   *
   * `evidence/` is a deliverable: REPORT.md cites it and the README asks a
   * reviewer to read it. Before this, a plain replay appended to
   * `evidence/handoff/human-actions.jsonl` and dropped a new directory under
   * `evidence/replay/`, so the shipped record mutated the first time anyone
   * touched it — and the reviewer had no way to tell which parts they had
   * changed. Scratch output goes somewhere gitignored; `--out evidence` is how
   * the committed evidence was produced.
   */
  /**
   * How long to wait for a human before giving up. Exposed so the ESCALATED arm
   * is demonstrable in seconds rather than the two-minute production default —
   * and giving up is reported AS A TIMEOUT, never as consent to resume.
   */
  let handbackTimeoutMs: number | undefined;
  /** Families to zero in the adapter's weights — see PlaywrightSurfaceOptions. */
  let ablate: SignalFamily[] = [];
  let outDir = "runs";
  let handoffDir: string | undefined;

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--version") version = Number(argv[++i]);
    else if (a === "--mode") mode = argv[++i] as RunMode;
    else if (a === "--allowlist") allowlistPath = argv[++i]!;
    else if (a === "--label") label = argv[++i];
    else if (a === "--fault") fault = argv[++i];
    else if (a === "--handoff-dir") handoffDir = argv[++i]!;
    else if (a === "--out") outDir = argv[++i]!;
    else if (a === "--handback-timeout") handbackTimeoutMs = Number(argv[++i]);
    else if (a === "--ablate") ablate = (argv[++i] ?? "").split(",").map((f) => f.trim()).filter(Boolean) as SignalFamily[];
    else if (a.includes("=")) {
      const idx = a.indexOf("=");
      inputs[a.slice(0, idx)] = a.slice(idx + 1);
    } else positional.push(a);
  }
  const capabilityId = positional[0];
  if (capabilityId === undefined) {
    throw new Error(
      "usage: npx tsx tools/replay.ts <capability-id> [--version N] [--mode attended|unattended] " +
        "[--allowlist path] [--label name] [--out dir] [--fault session-expiry@N] " +
        "[--handback-timeout ms] [key=value ...]",
    );
  }
  // `--fault session-expiry@3` arms a real fault before the Nth surface action.
  let armed: ArmedFault | undefined;
  if (fault !== undefined) {
    const [kind, at] = fault.split("@");
    if (kind !== "session-expiry") throw new Error(`unknown fault "${kind}" (known: session-expiry)`);
    armed = { kind: "session-expiry", beforeAction: Number(at ?? 3) };
  }
  const resolvedLabel = label ?? capabilityId;
  return {
    capabilityId,
    version,
    inputs,
    mode,
    allowlistPath,
    label: resolvedLabel,
    armed,
    outDir,
    handoffDir: handoffDir ?? defaultHandoffDir(outDir, `replay-${resolvedLabel}`),
    handbackTimeoutMs,
    ablate,
  };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const integrity = assertNoModelAccess();

  // VALIDATED, not cast. This is the input that decides what automation may
  // touch; an unchecked cast made a typo'd field a TypeError thrown from inside
  // checkAllowlist mid-run, which the executor's catch does not handle.
  const allowlistParsed = validateAllowlist(JSON.parse(readFileSync(args.allowlistPath, "utf8")));
  if (!allowlistParsed.ok) {
    console.error(`\nREFUSED before launching: ${args.allowlistPath} is not a usable allowlist\n`);
    for (const p of allowlistParsed.problems) console.error(`  ${p.path}: ${p.message}`);
    console.error(
      `\nAn allowlist needs all three fields. To permit nothing, give them empty arrays:\n` +
        `  { "hosts": [], "routePrefixes": [], "actionKinds": [] }`,
    );
    process.exit(2);
  }
  const allowlist: ActionAllowlist = allowlistParsed.allowlist;

  // Through the Store PORT, not readFileSync against a path built here. The
  // port existed and nothing implemented it, which made the boundary in
  // REPORT.md's diagram a drawing rather than a seam. FsStore parses and
  // validates as part of loading, so what comes back is a Capability or an
  // error — never a half-parsed object with the right TypeScript type.
  const store = new FsStore("store");
  const loaded = await store.loadCapability(args.capabilityId, args.version);
  if (loaded === undefined) {
    throw new Error(
      `no artifact ${args.capabilityId} v${args.version} in store/ ` +
        `(looked for ${store.capabilityPath(args.capabilityId, args.version)})`,
    );
  }
  const capability: Capability = loaded;

  const integrityErrors = errorsOnly(checkCapabilityIntegrity(capability));
  if (integrityErrors.length > 0) {
    // Loud, and NOT fatal: replaying a known-bad artifact and watching it fail
    // is exactly the evidence a reviewer wants. Refusing to run would hide it.
    console.log(`  WARNING: artifact has ${integrityErrors.length} integrity error(s):`);
    for (const e of integrityErrors) console.log(`    ${e.code} ${e.path}: ${e.message}`);
  }

  const runId = `replay-${args.label}`;
  console.log(`\n=== replay ${capability.id} v${capability.version} (${args.label}) ===`);
  console.log(`  risk=${capability.contract.risk} approval=${capability.approval} mode=${args.mode}`);
  console.log(
    `  no-model check: ANTHROPIC_API_KEY ${integrity.credentialRemoved ? "was present and has been REMOVED" : "was already absent"}` +
      ` from this process; module scan: ${integrity.moduleScan}`,
  );
  console.log(`  allowlist: hosts=${allowlist.hosts.join(",")} routes=${allowlist.routePrefixes.join(",")}`);
  console.log(`  writing to: ${args.outDir}/  (shipped evidence in evidence/ is not touched)`);
  if (args.ablate.length > 0) console.log(`  ABLATED families (weight 0): ${args.ablate.join(", ")}`);
  console.log(`  inputs: ${Object.keys(args.inputs).join(", ") || "(none)"}`);

  // ---- INPUTS, VALIDATED AGAINST THE CONTRACT, BEFORE THE BROWSER STARTS ----
  //
  // This runs here rather than inside the executor deliberately: the cheapest
  // possible failure for a mistyped argument is one that costs no browser, no
  // login and no write to a live ERP. Everything downstream then gets values
  // that match the types the artifact declares.
  //
  // Unchecked, a single mistyped key (`customerref` for `customerRef`) left the
  // declared input missing, the executor resolved it to the empty string, the
  // search filtered nothing, and the run returned SUCCESS carrying a
  // customerCode from whichever record happened to sort first. See inputs.ts.
  const validated = validateInputs(capability.contract, args.inputs);
  if (!validated.ok) {
    console.error(`\nREFUSED before launching: inputs do not satisfy ${capability.id}'s contract\n`);
    console.error(formatInputProblems(validated.problems));
    console.error(
      `\ndeclared inputs:\n` +
        Object.entries(capability.contract.inputs)
          .map(
            ([k, sp]) =>
              `  ${k}: ${sp.type}${sp.required ? " (required)" : " (optional)"} — ${sp.description}`,
          )
          .join("\n"),
    );
    process.exit(2);
  }
  const inputs = validated.values;

  // Remote debugging is exposed so a SECOND, independent client — the human —
  // can attach to the same live browser. spike-handoff verified this does not
  // disturb Playwright's own pipe connection, and that the second client
  // disconnecting does not kill the browser or our handles.
  const browser = await chromium.launch({
    headless: true,
    args: ["--remote-debugging-port=9222"],
  });

  const operator = new FileOperator({
    dir: args.handoffDir,
    now: () => new Date().toISOString(),
    onLog: (line) => console.log(`  [operator] ${line}`),
    ...(args.handbackTimeoutMs === undefined ? {} : { handbackTimeoutMs: args.handbackTimeoutMs }),
  });

  const { surface: pwSurface, context } = await PlaywrightSurface.create(browser, {
    baseUrl: BASE,
    ablateFamilies: args.ablate,
    // Capture is installed at CONTEXT creation, which is the only placement
    // that survives the human navigating (spike-handoff §3).
    onHumanAction: operator.observeHumanAction,
  });
  const page = pwSurface.page;

  await page.goto(`${BASE}/`, { waitUntil: "domcontentloaded" });
  await page.fill('input[name="username"]', requireEnv("DOLIBARR_USER"));
  await page.fill('input[name="password"]', requireEnv("DOLIBARR_PASS"));
  await page.click('input[type="submit"], button[type="submit"]');
  await page.waitForLoadState("domcontentloaded");

  mkdirSync(`${args.outDir}/replay`, { recursive: true });
  const evidence = new PlaywrightEvidence({
    root: `${args.outDir}/replay`,
    page,
    now: () => new Date().toISOString(),
  });
  let seq = 0;
  // The fault proxy wraps the real surface. Nothing downstream knows.
  const surface: Surface = args.armed
    ? new FaultProxySurface(pwSurface, context, args.armed, (note) => console.log(`  [fault] ${note}`))
    : pwSurface;

  if (args.armed) {
    console.log(`  fault armed: ${args.armed.kind} before surface action ${args.armed.beforeAction}`);
  }

  // OWNERSHIP PROBE. While a human holds the session, automation must be
  // refused — and the refusal has to be OURS, because spike-handoff §5 proved
  // nothing in the browser provides one: an automated write landed in a field
  // under the human's hands in 15ms and Playwright reported success. This probe
  // asks the same chokepoint every real action asks, on a timer, and records
  // what it gets back.
  const probeRefusals: unknown[] = [];
  const probe = setInterval(() => {
    const state = operator.ownership();
    if (state === "AUTOMATION") return;
    const refusal = checkDispatchAllowed({
      ownership: state,
      risk: capability.contract.risk,
      approval: capability.approval,
      mode: args.mode,
      allowlist,
      action: { kind: "click", handle: "probe" },
      origin: surface.profile.origin,
    });
    if (refusal === undefined) return; // would be a serious defect; recorded as absent
    if (probeRefusals.length === 0) console.log(`  [probe] ${refusal.kind} refused: ${refusal.reason}`);
    probeRefusals.push({ at: new Date().toISOString(), ...refusal, actionKind: "click" });
    void evidence.record(runId, {
      at: new Date().toISOString(),
      kind: "ownership_refused",
      fields: {
        source: "ownership-probe",
        ownershipState: refusal.ownershipState,
        reason: refusal.reason,
        actionKind: "click",
      },
    });
  }, 500);

  const result: ReplayResult = await executeReplay(capability, inputs, {
    surface,
    evidence,
    operator,
    allowlist,
    ownership: operator.ownership,
    now: () => new Date().toISOString(),
    newId: (prefix) => `${prefix}-${++seq}`,
    delay: (ms) => new Promise((r) => setTimeout(r, ms)),
  }, { runId, mode: args.mode });

  clearInterval(probe);

  console.log(`  -> ${result.status.toUpperCase()}`);
  if (result.status === "success") console.log(`     outputs: ${Object.keys(result.outputs).join(", ") || "(none)"}`);
  if (result.status === "outcome") console.log(`     ${result.code}: ${result.detail}`);
  if (result.status === "failure") {
    console.log(`     step ${result.step}`);
    console.log(`     expected: ${result.expected}`);
    console.log(`     observed: ${result.observed}`);
  }
  if (result.status === "escalated") console.log(`     ${result.interventionId} at step ${result.step}: ${result.reason}`);
  console.log(`     blobs captured: ${evidence.captured.length}`);

  // The OUTPUT VALUES are not written to evidence — only their names. The
  // extracted value is the customer's data; that it was read is the finding.
  writeFileSync(
    `${args.outDir}/replay/${runId}/result.json`,
    JSON.stringify(
      {
        capabilityId: capability.id,
        version: capability.version,
        label: args.label,
        mode: args.mode,
        inputsSupplied: Object.keys(inputs),
        artifactIntegrityErrors: integrityErrors.length,
        noModelAccess: {
          credentialRemovedFromProcess: integrity.credentialRemoved,
          moduleScan: integrity.moduleScan,
          structuralGuarantee:
            "dependency-cruiser forbids src/domain/replay/** from importing ports.discovery.ts",
        },
        allowlist,
        ablatedFamilies: args.ablate,
        status: result.status,
        ...(result.status === "success" ? { outputsProduced: Object.keys(result.outputs) } : {}),
        ...(result.status === "outcome" ? { code: result.code, detail: result.detail } : {}),
        ...(result.status === "failure"
          ? { step: result.step, expected: result.expected, observed: result.observed }
          : {}),
        ...(result.status === "escalated"
          ? { step: result.step, reason: result.reason, interventionId: result.interventionId }
          : {}),
        diagnostics: evidence.captured.map((r) => r.path),
        handoff: {
          interventionsRaised: operator.interventions.length,
          finalOwnership: operator.ownership(),
          ownershipRefusalsWhileHumanHeldControl: probeRefusals.length,
          faultArmed: args.armed ?? null,
          faultFired: args.armed ? (surface as FaultProxySurface).fired : false,
        },
      },
      null,
      2,
    ),
  );

  await context.close();
  await browser.close();
  process.exitCode = result.status === "failure" ? 1 : 0;
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
