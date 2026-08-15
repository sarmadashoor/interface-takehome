/**
 * THE zod boundary for planner output.
 *
 * Every proposed action crosses this exactly once and becomes a typed `Action`
 * before anything else sees it. Unvalidated model output never reaches a
 * Surface — not because the runner is careful, but because the only path from a
 * planner to `surface.act` runs through `parseProposal` and then through the
 * chokepoint, and neither can be skipped without the types failing.
 *
 * The wire shape is deliberately NOT `PlannerProposal` verbatim: a model emits
 * a handle, never a Target (see ports.discovery.ts for why).
 */
import { z } from "zod";
import { ActionZ } from "../schema.zod";
import type { PlannerProposal } from "../ports.discovery";
import { zodToJsonSchema } from "./jsonSchema";

/**
 * `.strict()` is load-bearing. zod's default is to STRIP unknown keys, which
 * would make a planner that emits a `target`, a `confidence`, or a `selector`
 * look well-behaved while its extra output vanished silently. Rejecting instead
 * means a misbehaving planner is a visible dead end, not an invisible one — and
 * it is what makes "a model cannot author a scored Target" true rather than
 * merely unlikely.
 */
export const ProposalWireZ = z
  .object({
    action: ActionZ,
    handle: z.string().optional(),
    rationale: z.string().min(1),
    done: z.boolean().optional(),
  })
  .strict();

export type ProposalWire = z.infer<typeof ProposalWireZ>;

export type ProposalParse =
  | { ok: true; proposal: PlannerProposal }
  | { ok: false; issues: string[] };

/**
 * Parse raw planner output. Accepts a string (the usual case — a model returns
 * JSON text) or an already-parsed value.
 */
export function parseProposal(raw: unknown): ProposalParse {
  let candidate: unknown = raw;

  if (typeof raw === "string") {
    try {
      candidate = JSON.parse(raw);
    } catch {
      return { ok: false, issues: ["planner output was not valid JSON"] };
    }
  }

  const r = ProposalWireZ.safeParse(candidate);
  if (!r.success) {
    return {
      ok: false,
      issues: r.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`),
    };
  }

  // Cross-field rules the shape cannot express: an action that needs an element
  // must name one, and one that does not must not pretend to.
  const p = r.data;
  const needsHandle = ["click", "fill", "select", "extract"].includes(p.action.kind);
  if (needsHandle && (p.handle === undefined || p.handle === "")) {
    return { ok: false, issues: [`action "${p.action.kind}" requires a handle`] };
  }
  if (p.action.kind === "navigate" && p.handle !== undefined) {
    return { ok: false, issues: ['action "navigate" must not carry a handle'] };
  }

  const proposal: PlannerProposal = { action: p.action, rationale: p.rationale };
  if (p.handle !== undefined) proposal.handle = p.handle;
  if (p.done !== undefined) proposal.done = p.done;
  return { ok: true, proposal };
}

/**
 * Human-facing prose for the model, keyed by path in the wire shape.
 *
 * Deliberately separate from `schema.zod.ts`: that file mirrors the
 * authoritative artifact schema and nothing else. How we explain a field to a
 * model is this adapter boundary's concern, and prose buried in the mirror would
 * make the drift guard harder to read for no benefit.
 */
const PROPOSAL_DESCRIPTIONS: Record<string, string> = {
  action: "The single next action to take.",
  "action.path": "For navigate: a path relative to the app root.",
  "action.value": "The value to enter. Use {\"from\":\"input\",\"name\":\"<parameter>\"} for a caller-supplied value.",
  "action.into": "For extract: the output name to store the value under.",
  "action.coerce": "For extract: how to read the value. Required on every extract.",
  handle:
    "The handle of the element to act on, copied verbatim from the observation. Required for click/fill/select/extract; omit for navigate.",
  rationale: "One sentence on why this action advances the goal.",
  done: "True only when the goal is fully achieved.",
};

/**
 * The JSON Schema handed to the model — DERIVED from `ProposalWireZ`, never
 * hand-written.
 *
 * The previous hand-written copy said `required: ["kind"]` on the action object,
 * because a single flat object cannot express "coerce is required only when kind
 * is extract". `ActionZ` has always required it. A live run died on that gap:
 * the model emitted an extract with no `coerce`, exactly conforming to the
 * schema we gave it, and `parseProposal` rejected the answer — recorded as
 * `dead_end`, which reads as a model failure and was not one.
 *
 * Deriving fixes it structurally: `ActionZ` is a discriminated union, so the
 * generated schema is an `anyOf` of six variants and each variant carries its
 * OWN required list, transcribed from the zod shape rather than restated by
 * hand. Nothing can require something of us that we did not ask the model for.
 *
 * `test/proposal-schema.test.ts` asserts the two agree on every sample it can
 * construct, and fails if they ever diverge again.
 */
export const PROPOSAL_JSON_SCHEMA = zodToJsonSchema(ProposalWireZ, {
  describe: PROPOSAL_DESCRIPTIONS,
}) as Record<string, unknown>;
