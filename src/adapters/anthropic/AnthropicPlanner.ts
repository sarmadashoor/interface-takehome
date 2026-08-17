/**
 * Anthropic implementation of the Planner port.
 *
 * Used ONLY by discovery. `.dependency-cruiser.cjs` forbids src/domain/replay/**
 * from importing ports.discovery.ts, so no LLM can enter the replay decision
 * loop — that is a build failure, not a code-review convention.
 *
 * The model returns JSON constrained by `output_config.format`, and that JSON
 * crosses `parseProposal` (the domain's zod boundary) inside this adapter before
 * a typed `PlannerProposal` is returned. Unvalidated model output never leaves
 * this file.
 */
import Anthropic from "@anthropic-ai/sdk";
import type { Observation, ObservedElement } from "../../domain/ports";
import type {
  Planner,
  PlannerGoal,
  PlannerHistoryEntry,
  PlannerProposal,
} from "../../domain/ports.discovery";
import { PlannerTruncatedError } from "../../domain/ports.discovery";
import { PROPOSAL_JSON_SCHEMA, parseProposal } from "../../domain/discovery/proposal.zod";
import {
  redactObservationForPlanner,
  redactUrl,
  type OutboundPolicy,
} from "../../domain/redaction";
import type { PlannerUsage } from "../../domain/cost";

/** Opus 5 is the default: discovery is exactly the long-horizon agentic work it
 *  is strongest at, and the run is short enough that per-token cost is noise. */
export const DEFAULT_PLANNER_MODEL = "claude-opus-5";

export interface AnthropicPlannerOptions {
  model?: string;
  /**
   * Ceiling on thinking + visible text COMBINED.
   *
   * The first live run set this to 4096 and both goals died at
   * `stop_reason: max_tokens` with no text block. The visible answer is a small
   * JSON object — under ~200 tokens — but on Claude Opus 5 adaptive thinking is
   * ON BY DEFAULT and shares this budget, and measured output averaged
   * 1059-1515 tokens per request, almost all of it thinking. On the deepest step
   * thinking consumed the whole ceiling before the model reached the answer.
   *
   * The fix is headroom, NOT disabling thinking: with thinking off this model is
   * documented to leak `<thinking>` tags into the visible response, which would
   * corrupt the JSON this planner has to parse.
   */
  maxTokens?: number;
  /**
   * Opus 5 supports low|medium|high|xhigh|max. Default here is `medium`, not the
   * API's `high`.
   *
   * Measured on the first live run: ~85% of output tokens went to thinking while
   * the visible structured action stayed under 200 tokens (1059-1515 output
   * tokens/request against a ~200-token answer). Per-turn action selection from
   * a perceived element list is not a reasoning-intensive task — the judgement
   * in this system lives in the artifact schema and the compiler, not in the
   * planner's per-step choice of which handle to click.
   *
   * `medium` is also the more defensible production setting: discovery runs once
   * per capability, but it runs against a live ERP, and a cheaper planner makes
   * re-discovery after app drift routine rather than a budget conversation.
   */
  effort?: "low" | "medium" | "high" | "xhigh" | "max";
  /** Cap on elements shown per observation. A Dolibarr page yields 300-500;
   *  sending all of them wastes context on nav chrome. */
  maxElements?: number;
  apiKey?: string;
  /**
   * REQUIRED. Which caller-supplied values may echo back, and which must never
   * appear. There is deliberately no default: defaulting would mean a caller
   * who forgot to think about disclosure gets the permissive behaviour, and on
   * this path that means a page of customer records leaving the building.
   */
  outbound: OutboundPolicy;
}

const SYSTEM = `You are driving a real web application to discover how to accomplish a goal.

You will be shown, each turn, the current page and a list of elements. Each element
has an opaque HANDLE and the signals observed for it (server-rendered id/name,
accessible role+name, nearby label text, structural path, coordinates).

Respond with exactly ONE next action as JSON.

Rules:
- Choose elements only by a handle copied verbatim from the CURRENT observation.
  Never invent a handle, and never reuse one from an earlier turn — handles are
  regenerated on every observation.
- Prefer elements identified by a server-rendered id or name. On this application
  an accessible name is frequently absent or is the field's CURRENT VALUE rather
  than its label, so it is weak evidence of identity.
- To enter a value that came from the goal's parameters, use
  {"from":"input","name":"<parameter name>"} — never paste a literal value you
  were not given.
- Use "extract" to read a value the goal asks for as an output, naming it in "into".
- Set "done": true only when every requested output has been extracted and the
  goal is genuinely complete. Do not set it optimistically.
- One action per turn. Do not batch.`;

export class AnthropicPlanner implements Planner {
  readonly id: string;
  #client: Anthropic;
  #opts: Required<Omit<AnthropicPlannerOptions, "apiKey">>;

  readonly usage: PlannerUsage = {
    requests: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadInputTokens: 0,
    cacheCreationInputTokens: 0,
  };

  constructor(opts: AnthropicPlannerOptions) {
    this.#client = new Anthropic(opts.apiKey === undefined ? {} : { apiKey: opts.apiKey });
    this.#opts = {
      model: opts.model ?? DEFAULT_PLANNER_MODEL,
      maxTokens: opts.maxTokens ?? 16_000,
      effort: opts.effort ?? "medium",
      maxElements: opts.maxElements ?? 120,
      outbound: opts.outbound,
    };
    this.id = `anthropic:${this.#opts.model}`;
  }

  /**
   * Build the exact request body that would be sent, WITHOUT sending it.
   *
   * Split out so the outbound payload can be asserted on in a unit test with no
   * API key and no network. A test that only inspects `summarise()` would not
   * prove what leaves the process; this is the actual object handed to the SDK.
   */
  buildRequest(goal: PlannerGoal, observation: Observation, history: PlannerHistoryEntry[]) {
    // THE OUTBOUND BOUNDARY. The raw observation stops here; everything below
    // this line sees only the redacted view.
    const safe = redactObservationForPlanner(observation, this.#opts.outbound);

    const prompt = [
      `GOAL: ${goal.description}`,
      `PARAMETERS AVAILABLE (refer to these by name; you are not shown their values):`,
      JSON.stringify(goal.inputs, null, 2),
      ``,
      `HISTORY (${history.length} actions so far):`,
      history.length === 0
        ? "(none — this is the first action)"
        : history
            // The history URLs need the same treatment as the current one, and
            // are worse if missed: they ACCUMULATE, so by step 8 the payload
            // carried every record id the run had touched. `observedUrl` comes
            // straight off the raw observation (runner.ts), so it arrives here
            // unredacted.
            .map((h, i) => `${i}. ${h.action.kind}${h.handle ? ` @${h.handle}` : ""} -> ${redactUrl(h.observedUrl)} ${h.ok ? "ok" : "FAILED"} :: ${h.rationale}`)
            .join("\n"),
      ``,
      `CURRENT PAGE: ${safe.url}`,
      `TITLE: ${safe.title}`,
      `NOTE: values belonging to records you were not asked about are shown as`,
      `"${"[redacted-rendered-content]"}". That is expected; identify elements by id, name, label or path.`,
      `ELEMENTS (${safe.elements.length} total, showing up to ${this.#opts.maxElements}):`,
      JSON.stringify(safe.elements.slice(0, this.#opts.maxElements).map(summarise), null, 1),
    ].join("\n");

    return {
      model: this.#opts.model,
      max_tokens: this.#opts.maxTokens,
      system: SYSTEM,
      output_config: {
        effort: this.#opts.effort,
        format: { type: "json_schema" as const, schema: PROPOSAL_JSON_SCHEMA as unknown as Record<string, unknown> },
      },
      messages: [{ role: "user" as const, content: prompt }],
    };
  }

  async propose(
    goal: PlannerGoal,
    observation: Observation,
    history: PlannerHistoryEntry[],
  ): Promise<PlannerProposal> {
    const request = this.buildRequest(goal, observation, history);
    const response = await this.#client.messages.create(request);

    this.usage.requests += 1;
    this.usage.inputTokens += response.usage.input_tokens ?? 0;
    this.usage.outputTokens += response.usage.output_tokens ?? 0;
    this.usage.cacheReadInputTokens += response.usage.cache_read_input_tokens ?? 0;
    this.usage.cacheCreationInputTokens += response.usage.cache_creation_input_tokens ?? 0;

    // A safety decline is a real outcome, not a crash — check before reading content.
    if (response.stop_reason === "refusal") {
      throw new Error(`planner refused: ${response.stop_details?.category ?? "unspecified"}`);
    }

    // TRUNCATION GUARD. Checked BEFORE looking for a text block, because a
    // truncated response's most visible symptom is a missing text block, and
    // reporting that as "no text block" buries the actual cause. Loud, typed,
    // and carries the budget it blew so the fix is obvious from the message.
    if (response.stop_reason === "max_tokens") {
      throw new PlannerTruncatedError(
        this.#opts.maxTokens,
        response.usage.output_tokens ?? 0,
        this.#opts.model,
      );
    }

    const text = response.content.find((b) => b.type === "text");
    if (text === undefined || text.type !== "text") {
      throw new Error(`planner returned no text block (stop_reason=${response.stop_reason})`);
    }

    // THE BOUNDARY. Raw model output goes in; a typed Action comes out or nothing does.
    const parsed = parseProposal(text.text);
    if (!parsed.ok) {
      throw new Error(`planner output failed validation: ${parsed.issues.join("; ")}`);
    }
    return parsed.proposal;
  }
}

/** Trim an observed element to what a planner can act on. Coordinates are
 *  dropped: they are never a good reason to choose an element, and they are
 *  the bulk of the payload. */
function summarise(el: ObservedElement): Record<string, unknown> {
  const out: Record<string, unknown> = { handle: el.handle };
  for (const s of el.signals) {
    switch (s.family) {
      case "dom_id":
        out["id"] = s.value;
        break;
      case "dom_name":
        out["name"] = s.value;
        break;
      case "ax_role_name":
        out["role"] = s.role;
        out["axName"] = s.name;
        break;
      case "label_proximity":
        out["label"] = s.labelText;
        break;
      case "structural_path":
        out["path"] = s.path;
        break;
      case "coordinates":
        break;
    }
  }
  if (el.text !== undefined) out["text"] = el.text.slice(0, 80);
  return out;
}
