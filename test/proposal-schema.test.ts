/**
 * THE DRIFT GUARD, one layer out from schema.zod.ts.
 *
 * `schema.zod.ts` guards the TypeScript types against the zod mirror at compile
 * time. This guards the zod mirror against the JSON Schema we hand the model —
 * the boundary where drift actually cost a live run: `PROPOSAL_JSON_SCHEMA` said
 * `coerce` was optional on an extract, `ActionZ` required it, the model obeyed
 * the schema it was given and we rejected the answer as a `dead_end`.
 *
 * The strong form of the test is the last describe block: every sample is judged
 * by BOTH contracts and the verdicts must agree. A structural test alone would
 * not have caught the original bug, because both documents were internally
 * consistent — they simply disagreed with each other.
 */
import { describe, it, expect } from "vitest";
import { z } from "zod";
import { PROPOSAL_JSON_SCHEMA, ProposalWireZ, parseProposal } from "../src/domain/discovery/proposal.zod";
import { UnsupportedZodConstruct, zodToJsonSchema } from "../src/domain/discovery/jsonSchema";

/* ------------------------------------------------------------------ */
/* A validator for the JSON-Schema subset this converter emits.        */
/* Test-only and deliberately narrow: it understands exactly the       */
/* keywords zodToJsonSchema can produce, and nothing else.             */
/* ------------------------------------------------------------------ */

type Schema = Record<string, any>;

function jsonSchemaAccepts(schema: Schema, value: unknown): boolean {
  if (Array.isArray(schema["anyOf"])) {
    return (schema["anyOf"] as Schema[]).some((s) => jsonSchemaAccepts(s, value));
  }
  const t = schema["type"] as string | undefined;

  if (t === "object") {
    if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
    const obj = value as Record<string, unknown>;
    const props = (schema["properties"] ?? {}) as Record<string, Schema>;
    for (const key of (schema["required"] ?? []) as string[]) {
      if (!(key in obj)) return false;
    }
    if (schema["additionalProperties"] === false) {
      for (const key of Object.keys(obj)) if (!(key in props)) return false;
    }
    for (const [key, v] of Object.entries(obj)) {
      const child = props[key];
      if (child !== undefined && !jsonSchemaAccepts(child, v)) return false;
    }
    return true;
  }
  if (t === "array") {
    if (!Array.isArray(value)) return false;
    return value.every((v) => jsonSchemaAccepts(schema["items"] as Schema, v));
  }
  if (schema["enum"] !== undefined && !(schema["enum"] as unknown[]).includes(value)) return false;
  if (t === "string") {
    if (typeof value !== "string") return false;
    const min = schema["minLength"] as number | undefined;
    return min === undefined || value.length >= min;
  }
  if (t === "number") return typeof value === "number";
  if (t === "integer") return typeof value === "number" && Number.isInteger(value);
  if (t === "boolean") return typeof value === "boolean";
  return true;
}

/** Locate the anyOf branch for one action kind. */
const variant = (kind: string): Schema =>
  ((PROPOSAL_JSON_SCHEMA as Schema)["properties"]["action"]["anyOf"] as Schema[]).find(
    (v) => v["properties"]["kind"]["enum"][0] === kind,
  )!;

/* ================================================================== */

describe("the regression that cost a live run", () => {
  it("an extract REQUIRES coerce in the schema the model is given", () => {
    // The whole bug in one assertion. This was `required: ["kind"]`.
    expect(variant("extract")["required"]).toEqual(["kind", "into", "coerce"]);
  });

  it("rejects the exact proposal that died, at the schema and at the validator alike", () => {
    const died = {
      action: { kind: "extract", into: "invoiceRef" },
      handle: "g3-17",
      rationale: "Read the provisional invoice reference.",
    };
    expect(jsonSchemaAccepts(PROPOSAL_JSON_SCHEMA as Schema, died)).toBe(false);
    expect(parseProposal(JSON.stringify(died)).ok).toBe(false);
    // Agreeing to reject is the point: before the fix the schema said yes here
    // and the validator said no, so the model was blamed for our disagreement.
  });

  it("accepts it once coerce is present, at both", () => {
    const fixed = {
      action: { kind: "extract", into: "invoiceRef", coerce: "string" },
      handle: "g3-17",
      rationale: "Read the provisional invoice reference.",
    };
    expect(jsonSchemaAccepts(PROPOSAL_JSON_SCHEMA as Schema, fixed)).toBe(true);
    expect(parseProposal(JSON.stringify(fixed)).ok).toBe(true);
  });
});

describe("the schema is derived, not restated", () => {
  it("is an anyOf per action kind, so each variant carries its own requirements", () => {
    const kinds = ((PROPOSAL_JSON_SCHEMA as Schema)["properties"]["action"]["anyOf"] as Schema[]).map(
      (v) => v["properties"]["kind"]["enum"][0],
    );
    expect(kinds).toEqual(["navigate", "click", "fill", "select", "extract", "waitFor"]);
  });

  it("every variant's required list equals its zod shape's non-optional keys", () => {
    // The generic form of the coerce bug: any variant could drift.
    const options = (ProposalWireZ.shape.action as unknown as { options: z.ZodTypeAny[] }).options;
    for (const option of options) {
      const shape = (option as z.ZodObject<z.ZodRawShape>).shape;
      const kind = ((shape["kind"] as z.ZodLiteral<string>).value) as string;
      const requiredInZod = Object.entries(shape)
        .filter(([, v]) => !(v as z.ZodTypeAny).isOptional())
        .map(([k]) => k);
      expect(variant(kind)["required"]).toEqual(requiredInZod);
    }
  });

  it("carries the model-facing prose without putting it in the zod mirror", () => {
    expect((PROPOSAL_JSON_SCHEMA as Schema)["properties"]["handle"]["description"]).toMatch(
      /copied verbatim/,
    );
    expect(variant("extract")["properties"]["coerce"]["description"]).toMatch(/Required on every extract/);
  });

  it("keeps the model from authoring a Target — additionalProperties is false", () => {
    expect((PROPOSAL_JSON_SCHEMA as Schema)["additionalProperties"]).toBe(false);
    expect(jsonSchemaAccepts(PROPOSAL_JSON_SCHEMA as Schema, {
      action: { kind: "click" },
      rationale: "r",
      target: { candidates: [] },
    })).toBe(false);
  });
});

describe("the two contracts agree on every sample", () => {
  const samples: unknown[] = [
    { action: { kind: "navigate", path: "/x" }, rationale: "r" },
    { action: { kind: "navigate" }, rationale: "r" },
    { action: { kind: "click" }, handle: "h", rationale: "r" },
    { action: { kind: "fill", value: { from: "input", name: "customerRef" } }, handle: "h", rationale: "r" },
    { action: { kind: "fill", value: { from: "input" } }, handle: "h", rationale: "r" },
    { action: { kind: "fill", value: { from: "literal", value: "x" } }, handle: "h", rationale: "r" },
    { action: { kind: "fill", value: { from: "literal", value: 7 } }, handle: "h", rationale: "r" },
    { action: { kind: "fill", value: { from: "elsewhere", value: "x" } }, handle: "h", rationale: "r" },
    { action: { kind: "select", value: { from: "input", name: "a" } }, handle: "h", rationale: "r" },
    { action: { kind: "extract", into: "a", coerce: "string" }, handle: "h", rationale: "r" },
    { action: { kind: "extract", into: "a", coerce: "number", locale: "comma_decimal" }, handle: "h", rationale: "r" },
    { action: { kind: "extract", into: "a", coerce: "number", locale: "swahili" }, handle: "h", rationale: "r" },
    { action: { kind: "extract", into: "a" }, handle: "h", rationale: "r" },
    { action: { kind: "extract", coerce: "string" }, handle: "h", rationale: "r" },
    { action: { kind: "waitFor" }, rationale: "r" },
    { action: { kind: "teleport" }, rationale: "r" },
    { action: { kind: "click" }, handle: "h" },
    { action: { kind: "click" }, handle: "h", rationale: "" },
    { action: { kind: "click" }, handle: "h", rationale: "r", done: true },
    { action: { kind: "click" }, handle: "h", rationale: "r", done: "yes" },
    { action: { kind: "click" }, handle: "h", rationale: "r", selector: "#x" },
    { rationale: "r" },
  ];

  it.each(samples.map((s, i) => [i, s] as const))("sample %i", (_i, sample) => {
    const bySchema = jsonSchemaAccepts(PROPOSAL_JSON_SCHEMA as Schema, sample);
    // parseProposal layers cross-field rules (handle required for click, etc.)
    // on top of the shape; the shape itself is what the JSON Schema mirrors.
    const byZod = ProposalWireZ.safeParse(sample).success;
    expect(bySchema).toBe(byZod);
  });
});

describe("the converter refuses what it does not understand", () => {
  it("throws rather than silently emitting a permissive schema", () => {
    // A converter that emitted `{}` for an unknown construct would recreate the
    // original bug: a schema more permissive than the validator judging it.
    expect(() => zodToJsonSchema(z.object({ when: z.date() }))).toThrow(UnsupportedZodConstruct);
    expect(() => zodToJsonSchema(z.record(z.string()))).toThrow(UnsupportedZodConstruct);
  });

  it("names the offending path so the fix is obvious", () => {
    expect(() => zodToJsonSchema(z.object({ outer: z.object({ when: z.date() }) }))).toThrow(
      /outer\.when/,
    );
  });
});
