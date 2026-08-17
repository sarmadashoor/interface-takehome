/**
 * Caller input validation, against `Contract.inputs`.
 *
 * THE HOLE THIS CLOSES. Supplied inputs used to reach the executor unchecked:
 * a `Record<string, string>` parsed from the command line and handed straight
 * to `executeReplay`. Nothing compared it to the contract. A single mistyped
 * key — `customerref` for `customerRef` — left the declared input missing, and
 * the executor's value resolver turns a missing input into the EMPTY STRING.
 *
 * On the shipped `get_customer_summary` that fills an empty search box, which
 * filters nothing, so the next step clicks the first row of an unfiltered list
 * and the postcondition (`path_matches /societe/card.php?socid=:value`) passes
 * for *any* customer. The run reported SUCCESS, with an extracted
 * `customerCode` belonging to a record nobody asked for. A typo produced
 * confidently wrong data, which is the worst arm available.
 *
 * So: refuse before anything launches. Same house style as the resolver and
 * `coerce` — where the answer is not determined, refuse rather than proceed on
 * a guess. `required` is enforced here for inputs exactly as the executor
 * already fails closed on undeclared OUTPUTS.
 *
 * `pattern`, `minimum` and `maximum` are enforced here too. They were declared
 * in ParamSpec and read by exactly one caller — `discovery/jsonSchema.ts`,
 * building the JSON Schema shown to the PLANNER — so the artifact constrained
 * what a model was told and not what a caller could actually pass.
 *
 * Pure: no I/O, no throwing. Returns every problem it finds rather than the
 * first, because a caller fixing three typos wants three messages.
 */
import type { Contract, ParamSpec } from "./schema";

export type InputProblemCode =
  | "UNKNOWN_INPUT"
  | "MISSING_REQUIRED_INPUT"
  | "EMPTY_REQUIRED_INPUT"
  | "TYPE_MISMATCH"
  | "PATTERN_MISMATCH"
  | "BELOW_MINIMUM"
  | "ABOVE_MAXIMUM"
  | "INVALID_PATTERN";

export interface InputProblem {
  code: InputProblemCode;
  /** The input this concerns. Absent only for whole-contract problems. */
  key: string;
  message: string;
}

export type InputValidation =
  | { ok: true; values: Record<string, string | number | boolean> }
  | { ok: false; problems: InputProblem[] };

/** Levenshtein distance, capped — only used to say "did you mean". */
function editDistance(a: string, b: string): number {
  const rows = a.length + 1;
  const cols = b.length + 1;
  let prev = Array.from({ length: cols }, (_, j) => j);
  for (let i = 1; i < rows; i++) {
    const cur = [i, ...Array<number>(cols - 1).fill(0)];
    for (let j = 1; j < cols; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      cur[j] = Math.min(prev[j]! + 1, cur[j - 1]! + 1, prev[j - 1]! + cost);
    }
    prev = cur;
  }
  return prev[cols - 1]!;
}

/**
 * The nearest declared input name, when one is close enough to be a typo.
 *
 * This exists because the motivating bug IS a typo, and "unknown input
 * customerref" without "did you mean customerRef" makes the reader hunt for a
 * capitalisation difference by eye. Case-insensitive equality is the common
 * case and is always reported.
 */
function suggest(key: string, declared: string[]): string | undefined {
  const lower = key.toLowerCase();
  const exactIgnoringCase = declared.find((d) => d.toLowerCase() === lower);
  if (exactIgnoringCase !== undefined) return exactIgnoringCase;
  const threshold = Math.max(1, Math.floor(key.length / 3));
  let best: { name: string; d: number } | undefined;
  for (const d of declared) {
    const dist = editDistance(lower, d.toLowerCase());
    if (dist <= threshold && (best === undefined || dist < best.d)) best = { name: d, d: dist };
  }
  return best?.name;
}

/**
 * Coerce one supplied value to its declared type.
 *
 * Command-line inputs arrive as strings, so "type mismatch" cannot mean
 * `typeof v !== spec.type` — it means the string does not denote a value of
 * that type. `"12"` is a valid `integer`; `"12.5"` and `"twelve"` are not.
 * Booleans accept only `true`/`false`, deliberately: accepting `1`, `yes` and
 * `on` invents a convention the contract never declared.
 */
function coerceToType(
  raw: unknown,
  spec: ParamSpec,
): { ok: true; value: string | number | boolean } | { ok: false; detail: string } {
  const asString = typeof raw === "string" ? raw : String(raw);
  switch (spec.type) {
    case "string":
      return { ok: true, value: asString };
    case "number":
    case "integer": {
      if (typeof raw === "number") {
        if (spec.type === "integer" && !Number.isInteger(raw)) {
          return { ok: false, detail: `expected an integer, got ${raw}` };
        }
        return Number.isFinite(raw)
          ? { ok: true, value: raw }
          : { ok: false, detail: `expected a finite ${spec.type}, got ${raw}` };
      }
      const trimmed = asString.trim();
      // Number("") is 0 and Number(" ") is 0. Neither is a number a caller meant.
      if (trimmed === "") return { ok: false, detail: `expected a ${spec.type}, got an empty value` };
      const n = Number(trimmed);
      if (!Number.isFinite(n)) {
        return { ok: false, detail: `expected a ${spec.type}, got ${JSON.stringify(asString)}` };
      }
      if (spec.type === "integer" && !Number.isInteger(n)) {
        return { ok: false, detail: `expected an integer, got ${JSON.stringify(asString)}` };
      }
      return { ok: true, value: n };
    }
    case "boolean": {
      if (typeof raw === "boolean") return { ok: true, value: raw };
      const t = asString.trim().toLowerCase();
      if (t === "true") return { ok: true, value: true };
      if (t === "false") return { ok: true, value: false };
      return {
        ok: false,
        detail: `expected "true" or "false", got ${JSON.stringify(asString)}`,
      };
    }
  }
}

/**
 * Validate and coerce supplied inputs against a capability's declared contract.
 *
 * Returns coerced VALUES on success: a `number` input declared as such reaches
 * the executor as a number rather than as the string the command line gave,
 * so the artifact's declared type is the type that actually flows.
 */
export function validateInputs(
  contract: Pick<Contract, "inputs">,
  supplied: Record<string, unknown>,
): InputValidation {
  const specs = contract.inputs;
  const declared = Object.keys(specs);
  const problems: InputProblem[] = [];
  const values: Record<string, string | number | boolean> = {};

  // 1. Unknown keys. Checked FIRST and reported as an error rather than
  //    ignored: silently dropping an input a caller believed they were passing
  //    is precisely the failure this module exists to stop.
  for (const key of Object.keys(supplied)) {
    if (Object.hasOwn(specs, key)) continue;
    const did = suggest(key, declared);
    problems.push({
      code: "UNKNOWN_INPUT",
      key,
      message:
        `"${key}" is not an input of this capability` +
        (did !== undefined ? ` — did you mean "${did}"?` : "") +
        ` (declared: ${declared.join(", ") || "none"})`,
    });
  }

  // 2. Everything the contract declares.
  for (const [key, spec] of Object.entries(specs)) {
    const present = Object.hasOwn(supplied, key);
    const raw = supplied[key];

    if (!present || raw === undefined || raw === null) {
      if (spec.required) {
        problems.push({
          code: "MISSING_REQUIRED_INPUT",
          key,
          message: `required input "${key}" (${spec.type}) was not supplied — ${spec.description}`,
        });
      }
      continue;
    }

    // An explicitly empty required value is the same silent-wrong-record bug
    // as a missing one, reached by a different route (`customerRef=`).
    if (spec.required && typeof raw === "string" && raw.trim() === "") {
      problems.push({
        code: "EMPTY_REQUIRED_INPUT",
        key,
        message: `required input "${key}" was supplied but is empty`,
      });
      continue;
    }

    const coerced = coerceToType(raw, spec);
    if (!coerced.ok) {
      problems.push({
        code: "TYPE_MISMATCH",
        key,
        message: `input "${key}" declared ${spec.type}: ${coerced.detail}`,
      });
      continue;
    }

    // 3. ParamSpec constraints. Previously declared and never enforced.
    const value = coerced.value;

    if (spec.pattern !== undefined && typeof value === "string") {
      let re: RegExp;
      try {
        // Unanchored, following JSON Schema's `pattern` semantics — the same
        // meaning jsonSchema.ts already gives it when describing inputs to the
        // planner. One reading of the field, not two.
        re = new RegExp(spec.pattern);
      } catch (e) {
        problems.push({
          code: "INVALID_PATTERN",
          key,
          message: `input "${key}" declares an invalid pattern ${JSON.stringify(spec.pattern)}: ${String((e as Error).message)}`,
        });
        continue;
      }
      if (!re.test(value)) {
        problems.push({
          code: "PATTERN_MISMATCH",
          key,
          message: `input "${key}" = ${JSON.stringify(value)} does not match required pattern ${JSON.stringify(spec.pattern)}`,
        });
        continue;
      }
    }

    if (typeof value === "number") {
      if (spec.minimum !== undefined && value < spec.minimum) {
        problems.push({
          code: "BELOW_MINIMUM",
          key,
          message: `input "${key}" = ${value} is below the declared minimum ${spec.minimum}`,
        });
        continue;
      }
      if (spec.maximum !== undefined && value > spec.maximum) {
        problems.push({
          code: "ABOVE_MAXIMUM",
          key,
          message: `input "${key}" = ${value} is above the declared maximum ${spec.maximum}`,
        });
        continue;
      }
    }

    values[key] = value;
  }

  return problems.length > 0 ? { ok: false, problems } : { ok: true, values };
}

/** One block of text, for a CLI that is about to refuse to start. */
export function formatInputProblems(problems: InputProblem[]): string {
  return problems.map((p) => `  ${p.code} ${p.key}: ${p.message}`).join("\n");
}
