/**
 * Verify the numbers the documents state about this repository.
 *
 * WHY THIS EXISTS. Six self-counts drifted across three commits: the REPORT word
 * count (wrong four separate times), the test count, the module and dependency
 * counts, the replay-run count, and the leak count. None of them was a
 * measurement — every one is something the repository can compute about itself in
 * under a second. They drifted because updating prose after changing code is a
 * thing a person has to remember, and remembering is the weakest control in the
 * project (NOTES.md §19 makes the same argument about the credential sweep).
 *
 * The architecture rules were moved from "promised" to "enforced" by
 * `.dependency-cruiser.cjs`, so a violated boundary fails the build rather than a
 * review. This is that move, applied to the prose.
 *
 *   npm run verify-claims
 *
 * Each check recomputes a value and compares it to what a document states,
 * extracted by a regex anchored on the surrounding sentence. **A pattern that no
 * longer matches is a FAILURE, not a skip** — otherwise rewording a sentence
 * silently disables its check, which is the same defect one layer up.
 */
import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";

interface Check {
  what: string;
  actual: number;
  /** Where the claim lives, for the failure message. */
  file: string;
  /** Must capture the stated number in group 1. */
  pattern: RegExp;
  /** Rendered into the fix hint. */
  format?: (n: number) => string;
}

const groupSep = (n: number): string => n.toLocaleString("en-US");

/* ------------------------------------------------------------------ */
/* Recomputed values                                                   */
/* ------------------------------------------------------------------ */

/** `wc -w` semantics exactly: whitespace-separated, empties dropped. */
function wordCount(path: string): number {
  return readFileSync(path, "utf8").split(/\s+/).filter(Boolean).length;
}

/**
 * Run a command and return stdout, whether or not it exited non-zero.
 *
 * `execFileSync` THROWS on a non-zero exit, and vitest exits non-zero whenever a
 * test fails — so this script used to die with an unhandled exception that
 * printed the entire vitest JSON report twice, about 150KB of it, in place of a
 * message. The thrown object carries `stdout`, which is the very JSON the caller
 * wanted; it was being discarded in favour of a stack trace.
 *
 * Masked inside `npm run check`, where the test step fails first. It bit anyone
 * running `npm run verify-claims` on its own, which is the documented way to use
 * it.
 */
function runCapturingOutput(cmd: string, args: string[]): { stdout: string; failed: boolean } {
  try {
    const stdout = execFileSync(cmd, args, {
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
      stdio: ["ignore", "pipe", "ignore"],
    });
    return { stdout, failed: false };
  } catch (e) {
    const stdout = (e as { stdout?: string | Buffer }).stdout;
    if (stdout === undefined) {
      throw new Error(
        `could not run \`${cmd} ${args.join(" ")}\`: ${String((e as Error).message).slice(0, 300)}`,
      );
    }
    return { stdout: typeof stdout === "string" ? stdout : stdout.toString("utf8"), failed: true };
  }
}

/** The count vitest itself reports, plus whether the run was green. */
function testRun(): { total: number; failed: number } {
  // vitest's own JSON reporter, so this is the number `npm run test` prints
  // rather than a count of `it(` in the source — loops generate tests too.
  const { stdout } = runCapturingOutput("npx", ["vitest", "run", "--reporter=json"]);
  const start = stdout.indexOf("{");
  if (start < 0) throw new Error("vitest produced no JSON report; run `npm run test` to see why");
  const parsed = JSON.parse(stdout.slice(start)) as { numTotalTests: number; numFailedTests: number };
  return { total: parsed.numTotalTests, failed: parsed.numFailedTests };
}

function cruiseCounts(): { modules: number; dependencies: number } {
  // The same invocation `npm run lint` uses, so the numbers are the ones a
  // reader sees when they run it. Non-zero exit means a dependency VIOLATION,
  // and the report is still on stdout — the counts are what we are after and
  // they are accurate either way, so a violation is `npm run lint`'s business.
  const { stdout: out } = runCapturingOutput(
    "npx",
    ["depcruise", "src", "test", "tools", "--config", ".dependency-cruiser.cjs", "--output-type", "json"],
  );
  const parsed = JSON.parse(out) as {
    summary: { totalCruised: number; totalDependenciesCruised: number };
  };
  return {
    modules: parsed.summary.totalCruised,
    dependencies: parsed.summary.totalDependenciesCruised,
  };
}

function replayRunCount(): number {
  return readdirSync("evidence/replay", { withFileTypes: true }).filter((e) => e.isDirectory()).length;
}

/* ------------------------------------------------------------------ */
/* The claims                                                          */
/* ------------------------------------------------------------------ */

const cruise = cruiseCounts();
const run = testRun();
const tests = run.total;

const checks: Check[] = [
  {
    what: "REPORT.md word count, as stated in the reading order",
    actual: wordCount("REPORT.md"),
    file: "README.md",
    pattern: /\*\*`REPORT\.md`\*\* — the design argument\. ([\d,]+) words/,
    format: groupSep,
  },
  {
    what: "test count in the setup block",
    actual: tests,
    file: "README.md",
    pattern: /lint \+ typecheck \+ ([\d,]+) tests/,
    format: groupSep,
  },
  {
    what: "test count in the evidence table",
    actual: tests,
    file: "REQUIREMENTS.md",
    pattern: /\*\*([\d,]+) tests\*\*/,
    format: groupSep,
  },
  {
    what: "module count",
    actual: cruise.modules,
    file: "REQUIREMENTS.md",
    pattern: /0 dependency violations \(([\d,]+) modules/,
    format: groupSep,
  },
  {
    what: "dependency count",
    actual: cruise.dependencies,
    file: "REQUIREMENTS.md",
    pattern: /0 dependency violations \([\d,]+ modules \/ ([\d,]+) deps\)/,
    format: groupSep,
  },
  {
    what: "shipped replay runs, in the evidence table",
    actual: replayRunCount(),
    file: "README.md",
    pattern: /\| The (\w+) replay runs —/,
    format: (n) => ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten"][n] ?? String(n),
  },
  {
    what: "shipped replay runs, in the REPORT preamble",
    actual: replayRunCount(),
    file: "REPORT.md",
    pattern: /replayed (\w+) times with no model in the loop/,
    format: (n) => ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten"][n] ?? String(n),
  },
  {
    what: "shipped replay runs, in the MANIFEST",
    actual: replayRunCount(),
    file: "evidence/MANIFEST.md",
    pattern: /The (\w+) runs shipped here are/,
    format: (n) => ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten"][n] ?? String(n),
  },
];

/* ------------------------------------------------------------------ */

const failures: string[] = [];
const lines: string[] = [];

for (const c of checks) {
  // Whitespace-collapsed, so a claim that happens to wrap across two lines still
  // matches. Every pattern below can then be written as it reads on the page.
  const text = readFileSync(c.file, "utf8").replace(/\s+/g, " ");
  const m = c.pattern.exec(text);
  const fmt = c.format ?? String;
  const expected = fmt(c.actual);

  if (m === null) {
    failures.push(
      `  ${c.file}: the sentence carrying "${c.what}" no longer matches its pattern.\n` +
        `    pattern: ${c.pattern}\n` +
        `    A reworded claim is not a passed claim. Update the pattern in tools/verify-claims.ts\n` +
        `    together with the sentence, so the check keeps checking something.`,
    );
    lines.push(`  MISSING  ${c.file.padEnd(20)} ${c.what}`);
    continue;
  }

  const stated = m[1]!;
  if (stated.replace(/,/g, "") === expected.replace(/,/g, "")) {
    lines.push(`  ok       ${c.file.padEnd(20)} ${c.what}: ${stated}`);
  } else {
    failures.push(
      `  ${c.file}: ${c.what}\n` +
        `    states:   ${stated}\n` +
        `    actual:   ${expected}\n` +
        `    matched:  ${JSON.stringify(m[0])}`,
    );
    lines.push(`  DRIFTED  ${c.file.padEnd(20)} ${c.what}: states ${stated}, actual ${expected}`);
  }
}

console.log("verify-claims — numbers the documents state about this repository\n");
console.log(lines.join("\n"));

if (run.failed > 0) {
  // The counts above are still accurate — vitest reports totals whether or not
  // the run was green — so they are checked and reported as usual. But a red
  // suite is the more important fact and must not be buried under a tick.
  console.error(
    `\n${run.failed} of ${run.total} tests are FAILING. The counts above are still the real ones,\n` +
      `but fix the suite first: npm run test`,
  );
  process.exit(1);
}

if (failures.length > 0) {
  console.error(`\n${failures.length} claim(s) do not match the repository:\n`);
  console.error(failures.join("\n\n"));
  console.error(
    "\nThese are counts the repo computes about itself. Update the prose, not this script,\n" +
      "unless the sentence itself changed.",
  );
  process.exit(1);
}

console.log(`\nAll ${checks.length} claims match.`);
