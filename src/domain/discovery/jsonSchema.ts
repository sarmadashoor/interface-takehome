/**
 * ONE contract, two audiences.
 *
 * The planner's wire shape has to be stated twice: once as a JSON Schema for the
 * model to generate against, and once as a zod schema for us to judge the answer
 * with. When those two are hand-written they drift, and the drift is invisible
 * until it costs a run.
 *
 * It did. `PROPOSAL_JSON_SCHEMA` was hand-maintained with `required: ["kind"]`
 * on the action object, because a flat object cannot say "coerce is required
 * only when kind is extract". `ActionZ` requires `coerce` on every extract. The
 * model emitted an extract with no `coerce` — exactly conforming to the schema
 * it was given — and the validator rejected it. The run recorded `dead_end`,
 * which reads as "the model could find no way forward on this application". It
 * was our contract disagreeing with itself.
 *
 * So the JSON Schema is now DERIVED. `schema.zod.ts` already guards
 * types-vs-zod at compile time; this is that same guard one layer out, at the
 * boundary where the model actually reads the contract.
 *
 * DESIGN RULE: this converter THROWS on any construct it does not handle.
 * A converter that silently emits `{}` for something it does not understand
 * would recreate the original bug in a subtler form — a schema that is *too
 * permissive* and a validator that is not. Refusing loudly means adding a zod
 * construct without teaching the converter is a test failure, not a live one.
 *
 * Pure: no zod validation is performed here, only introspection of `_def`.
 */
import { z } from "zod";

export interface JsonSchemaOptions {
  /**
   * Field descriptions, keyed by dotted path from the root (`"handle"`,
   * `"action.path"`, `"action.value.from"`).
   *
   * Kept OUT of the zod mirror deliberately. `schema.zod.ts` mirrors the
   * authoritative artifact schema and nothing else; how we explain a field to a
   * model is the planner adapter's business, and burying prose in the mirror
   * would make the drift guard harder to read for no benefit.
   */
  describe?: Record<string, string>;
}

type Json = Record<string, unknown>;

/* zod does not export its internal def shapes, so introspection is narrow and
 * local. Every access below is guarded by a typeName check first. */
interface AnyDef {
  typeName: string;
  checks?: { kind: string; value?: number }[];
  values?: readonly string[];
  value?: unknown;
  options?: z.ZodTypeAny[];
  innerType?: z.ZodTypeAny;
  type?: z.ZodTypeAny;
}

const defOf = (s: z.ZodTypeAny): AnyDef => (s as unknown as { _def: AnyDef })._def;

/** Unwrap the wrappers that do not change the JSON shape. */
function unwrap(schema: z.ZodTypeAny): z.ZodTypeAny {
  let cur = schema;
  for (;;) {
    const t = defOf(cur).typeName;
    if (t === "ZodOptional" || t === "ZodNullable" || t === "ZodDefault" || t === "ZodBranded") {
      cur = defOf(cur).innerType as z.ZodTypeAny;
      continue;
    }
    if (t === "ZodEffects") {
      // superRefine/transform wrappers keep the underlying shape.
      cur = (defOf(cur) as unknown as { schema: z.ZodTypeAny }).schema;
      continue;
    }
    return cur;
  }
}

function isOptional(schema: z.ZodTypeAny): boolean {
  const t = defOf(schema).typeName;
  return t === "ZodOptional" || t === "ZodDefault";
}

export class UnsupportedZodConstruct extends Error {
  constructor(typeName: string, path: string) {
    super(
      `zodToJsonSchema does not handle ${typeName} (at "${path || "(root)"}"). ` +
        `Teach the converter rather than hand-writing the JSON Schema — a hand-written ` +
        `copy is what caused the coerce/extract drift.`,
    );
    this.name = "UnsupportedZodConstruct";
  }
}

export function zodToJsonSchema(
  schema: z.ZodTypeAny,
  opts: JsonSchemaOptions = {},
  path = "",
): Json {
  const described = (out: Json): Json => {
    const d = opts.describe?.[path];
    return d === undefined ? out : { ...out, description: d };
  };

  const inner = unwrap(schema);
  const def = defOf(inner);

  switch (def.typeName) {
    case "ZodString": {
      const out: Json = { type: "string" };
      const min = def.checks?.find((c) => c.kind === "min")?.value;
      if (typeof min === "number") out["minLength"] = min;
      return described(out);
    }
    case "ZodNumber": {
      const isInt = def.checks?.some((c) => c.kind === "int") ?? false;
      const out: Json = { type: isInt ? "integer" : "number" };
      const min = def.checks?.find((c) => c.kind === "min")?.value;
      const max = def.checks?.find((c) => c.kind === "max")?.value;
      if (typeof min === "number") out["minimum"] = min;
      if (typeof max === "number") out["maximum"] = max;
      return described(out);
    }
    case "ZodBoolean":
      return described({ type: "boolean" });

    case "ZodLiteral": {
      // `enum: [value]` rather than `const`: identical meaning, and the wider
      // of the two in terms of what JSON-Schema consumers accept.
      const v = def.value;
      return described({ type: typeof v === "number" ? "number" : "string", enum: [v] });
    }

    case "ZodEnum":
      return described({ type: "string", enum: [...(def.values ?? [])] });

    case "ZodArray":
      return described({
        type: "array",
        items: zodToJsonSchema(def.type as z.ZodTypeAny, opts, `${path}[]`),
      });

    case "ZodObject": {
      const shape = (inner as z.ZodObject<z.ZodRawShape>).shape;
      const properties: Json = {};
      const required: string[] = [];
      for (const [key, value] of Object.entries(shape)) {
        const child = value as z.ZodTypeAny;
        properties[key] = zodToJsonSchema(child, opts, path === "" ? key : `${path}.${key}`);
        // THE LINE THE BUG WAS IN. Required is computed from the zod shape, so
        // "coerce is required on extract" is transcribed rather than restated.
        if (!isOptional(child)) required.push(key);
      }
      const out: Json = { type: "object", properties, required, additionalProperties: false };
      return described(out);
    }

    case "ZodDiscriminatedUnion":
    case "ZodUnion": {
      const options = (def.options ?? []) as z.ZodTypeAny[];
      // anyOf, not a flattened object. Flattening is precisely what made the
      // per-variant requirements inexpressible.
      //
      // Branches do NOT extend the description path. The variants of a
      // discriminated union share field names by construction, so `action.coerce`
      // should describe `coerce` wherever it appears rather than in one
      // arbitrarily-indexed branch.
      return described({ anyOf: options.map((o) => zodToJsonSchema(o, opts, path)) });
    }

    default:
      throw new UnsupportedZodConstruct(def.typeName, path);
  }
}
