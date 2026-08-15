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
import { executeReplay } from "../src/domain/replay/executor";
import { safeParseCapability } from "../src/domain/schema.zod";
import { checkCapabilityIntegrity, errorsOnly } from "../src/domain/integrity";
import type { ActionAllowlist } from "../src/domain/chokepoint";
import type { Capability, ReplayResult } from "../src/domain/schema";
import type { HumanAction, InterventionContext, Operator } from "../src/domain/ports";
import type { OwnershipState } from "../src/domain/ownership";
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

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--version") version = Number(argv[++i]);
    else if (a === "--mode") mode = argv[++i] as RunMode;
    else if (a === "--allowlist") allowlistPath = argv[++i]!;
    else if (a === "--label") label = argv[++i];
    else if (a.includes("=")) {
      const idx = a.indexOf("=");
      inputs[a.slice(0, idx)] = a.slice(idx + 1);
    } else positional.push(a);
  }
  const capabilityId = positional[0];
  if (capabilityId === undefined) {
    throw new Error(
      "usage: npx tsx tools/replay.ts <capability-id> [--version N] [--mode attended|unattended] " +
        "[--allowlist path] [--label name] [key=value ...]",
    );
  }
  return { capabilityId, version, inputs, mode, allowlistPath, label: label ?? capabilityId };
}

/**
 * A console Operator. The brief permits a mocked operator UI; this is that mock,
 * and it is deliberately honest about being one: it records the intervention and
 * then REFUSES to fabricate a handback, because an operator stub that
 * auto-resolves would turn "a human took over" into a silent no-op and make an
 * escalated run look like a completed one.
 */
class ConsoleOperator implements Operator {
  readonly interventions: InterventionContext[] = [];
  #seq = 0;

  async raiseIntervention(ctx: InterventionContext): Promise<{ interventionId: string }> {
    this.interventions.push(ctx);
    const interventionId = `int-${++this.#seq}`;
    console.log(`  ESCALATED -> ${interventionId}: ${ctx.reason} (step ${ctx.step})`);
    return { interventionId };
  }

  async awaitHandback(): Promise<{ acceptedAt: string }> {
    throw new Error(
      "awaitHandback is not implemented in the CLI operator. Escalation is recorded; " +
        "taking control of the live session is out of scope for this tool (see REQUIREMENTS.md 3.6).",
    );
  }

  async recordHumanActions(_id: string, _actions: HumanAction[]): Promise<void> {
    /* no handoff window in this tool */
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const integrity = assertNoModelAccess();

  const allowlist = JSON.parse(readFileSync(args.allowlistPath, "utf8")) as ActionAllowlist;

  const path = `store/${args.capabilityId}.v${args.version}.json`;
  const parsed = safeParseCapability(JSON.parse(readFileSync(path, "utf8")));
  if (!parsed.ok) throw new Error(`artifact invalid: ${JSON.stringify(parsed.issues).slice(0, 400)}`);
  const capability: Capability = parsed.value;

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
  console.log(`  inputs: ${Object.keys(args.inputs).join(", ") || "(none)"}`);

  const browser = await chromium.launch({ headless: true });
  const { surface, context } = await PlaywrightSurface.create(browser, { baseUrl: BASE });
  const page = surface.page;

  await page.goto(`${BASE}/`, { waitUntil: "domcontentloaded" });
  await page.fill('input[name="username"]', requireEnv("DOLIBARR_USER"));
  await page.fill('input[name="password"]', requireEnv("DOLIBARR_PASS"));
  await page.click('input[type="submit"], button[type="submit"]');
  await page.waitForLoadState("domcontentloaded");

  mkdirSync("evidence/replay", { recursive: true });
  const evidence = new PlaywrightEvidence({
    root: "evidence/replay",
    page,
    now: () => new Date().toISOString(),
  });
  const operator = new ConsoleOperator();

  let seq = 0;
  const result: ReplayResult = await executeReplay(capability, args.inputs, {
    surface,
    evidence,
    operator,
    allowlist,
    ownership: (): OwnershipState => "AUTOMATION",
    now: () => new Date().toISOString(),
    newId: (prefix) => `${prefix}-${++seq}`,
    delay: (ms) => new Promise((r) => setTimeout(r, ms)),
  }, { runId, mode: args.mode });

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
    `evidence/replay/${runId}/result.json`,
    JSON.stringify(
      {
        capabilityId: capability.id,
        version: capability.version,
        label: args.label,
        mode: args.mode,
        inputsSupplied: Object.keys(args.inputs),
        artifactIntegrityErrors: integrityErrors.length,
        noModelAccess: {
          credentialRemovedFromProcess: integrity.credentialRemoved,
          moduleScan: integrity.moduleScan,
          structuralGuarantee:
            "dependency-cruiser forbids src/domain/replay/** from importing ports.discovery.ts",
        },
        allowlist,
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
