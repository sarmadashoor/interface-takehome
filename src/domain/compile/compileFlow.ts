/**
 * Flow compiler: Transcript → Capability.
 *
 * A distinct core module, not a method on the runner. The runner records what
 * happened; the compiler decides what it MEANS — which observed signals are
 * worth storing, how confident to be in each, whether a step is safe to retry,
 * which literals were parameters and which observations were outputs.
 *
 * Everything it decides, it writes down. `Signal.note` carries the reasoning for
 * that specific candidate, and `CompileReport` carries the rest. An artifact
 * whose scoring cannot be reviewed is an artifact nobody can safely approve.
 */
import type {
  Assertion,
  Capability,
  OutcomeSpec,
  ParamSpec,
  RiskClass,
  Signal,
  SignalStability,
  SignalValue,
  Step,
  Target,
  Watcher,
} from "../schema";
import type { AppProfile } from "../profile";
import type { DiscoveryGoal, Transcript, TranscriptEntry } from "../discovery/runner";
import type { FamilyWeights } from "../ports";
import { NEUTRAL_FAMILY_WEIGHTS, STABILITY_WEIGHT } from "../resolver";

export interface CompileOptions {
  goal: DiscoveryGoal;
  transcript: Transcript;
  profile: AppProfile;
  compilerVersion: string;
  discoveredAt: string;
  appVersionObserved: string;
  /**
   * The family weights of the surface this flow was observed on.
   *
   * Needed because `minConfidence` has to be on the SAME SCALE the resolver
   * scores with. Without it the compiler was setting the bar from raw
   * `Signal.confidence` while the resolver scored
   * `confidence × stability × familyWeight` — see mintTarget.
   */
  familyWeights?: FamilyWeights;
}

export interface IdempotenceDecision {
  stepIndex: number;
  idempotent: boolean;
  /** The reasoning, verbatim, for the compile report. */
  reason: string;
  /** Which rule fired. */
  rule: string;
}

export interface CompileReport {
  capabilityId: string;
  version: number;
  stepsCompiled: number;
  signalsMinted: number;
  /** Per step: what was observed, what was stored, and why. */
  steps: {
    index: number;
    intent: string;
    actionKind: string;
    observedFamilies: string[];
    mintedSignals: { id: string; family: string; confidence: number; stability: SignalStability; note: string }[];
    droppedFamilies: string[];
    idempotence: IdempotenceDecision;
  }[];
  inputsIdentified: { name: string; because: string }[];
  outputsIdentified: { name: string; because: string; extractedOk: boolean }[];
  watchersInjected: { name: string; from: "app-profile" }[];
  notes: string[];
}

/* ------------------------------------------------------------------ */
/* Signal minting                                                      */
/* ------------------------------------------------------------------ */

/**
 * Prior confidence per family, before stability is considered.
 *
 * These are the COMPILER's priors about how much identity a family carries, and
 * they are close to but not identical with the adapter's scoring weights: the
 * adapter says how much a family is worth when RESOLVING, the compiler says how
 * much to trust it when STORING. Both are grounded in spike-ax.
 */
const FAMILY_PRIOR: Record<SignalValue["family"], number> = {
  dom_id: 0.95,
  dom_name: 0.9,
  label_proximity: 0.65,
  structural_path: 0.55,
  ax_role_name: 0.5,
  coordinates: 0.3,
};

const FAMILY_NOTE: Record<SignalValue["family"], string> = {
  dom_id:
    "Server-rendered id. spike-ax measured 0 of ~400 interactive elements carrying a generated or positional identifier on this product, so an id present here is hand-written in PHP and stable across rows, sessions, restarts and value changes.",
  dom_name:
    "Server-rendered form field name, same provenance and stability as the id. Slightly lower prior only because a name is shared across a radio group by design, so it identifies a group more often than an element.",
  label_proximity:
    "Visible label taken from the sibling cell of the enclosing row — Dolibarr's legacy <td>Label</td><td>value</td> layout. On this product this beats the accessibility tree, which supplies no name for 16 of 23 form inputs.",
  structural_path:
    "Positional path. The only handle available for elements the server gives no identifier, notably list rows and display cells. Breaks on any sort, filter, or column change.",
  ax_role_name:
    "Accessibility role and name. Downweighted on this product: spike-ax found only ~32% of real nodes carry a usable name, 90% of those are ambiguous on list pages, and select2 names comboboxes by their CURRENT VALUE rather than their label.",
  coordinates:
    "Viewport coordinates. Last resort; invalidated by any layout, zoom, theme or scroll change.",
};

/**
 * Normalise rendered text before comparing a "label" against a value.
 *
 * Font Awesome icons occupy the Unicode Private Use Area, and spike-ax found
 * Dolibarr naming 194 nodes on one page with a bare PUA glyph. Where a glyph
 * PREFIXES real text the accessible name comes back as "\uf1ad aaa" while the
 * element's own text is "aaa", so a naive equality test misses the match and the
 * value gets stored. Stripping the PUA range is what makes the value_derived
 * test actually fire on this application.
 */
function normaliseRendered(s: string): string {
  return s.replace(/[\u{E000}-\u{F8FF}\u{F0000}-\u{FFFFD}]/gu, "").replace(/\s+/g, " ").trim();
}

/**
 * Stability classification. This is the judgement that matters most, because the
 * resolver downweights value_derived and positional regardless of family.
 */
function classifyStability(
  signal: SignalValue,
  observedText: string | undefined,
): { stability: SignalStability; why: string } {
  if (signal.family === "coordinates") {
    return { stability: "positional", why: "coordinates are positional by definition" };
  }
  if (signal.family === "structural_path") {
    return {
      stability: "positional",
      why: "a structural path encodes sibling order, so any reordering invalidates it",
    };
  }
  if (signal.family === "label_proximity") {
    // The sibling-cell heuristic reads the first cell of the enclosing row. In a
    // LIST that first cell is data, not a label, so the "label" comes back as
    // the record's own name. Same test as the ax case: if it equals the
    // element's rendered text, it is a value.
    const text = normaliseRendered(observedText ?? "");
    if (text !== "" && normaliseRendered(signal.labelText) === text) {
      return {
        stability: "value_derived",
        why: `the "label" ("${normaliseRendered(signal.labelText)}") is identical to the element's own rendered text, so the sibling cell is a DATA cell rather than a field label — typical of list rows, where the heuristic has nothing static to read`,
      };
    }
    return { stability: "stable", why: "sibling-cell label text differs from the element's value, so it reads as a field label" };
  }
  if (signal.family === "ax_role_name") {
    // THE select2 case. If the accessible name equals the element's own rendered
    // text, the name is the value, and it changes the moment the field is filled.
    const text = normaliseRendered(observedText ?? "");
    if (text !== "" && normaliseRendered(signal.name) === text) {
      return {
        stability: "value_derived",
        why: `the accessible name ("${normaliseRendered(signal.name)}") is identical to the element's own rendered text, so it is the field's VALUE, not its label — a locator keyed on it self-invalidates the moment the field is filled (spike-ax §4.3, select2)`,
      };
    }
    return { stability: "stable", why: "accessible name differs from the element's rendered value, so it reads as a label" };
  }
  return { stability: "stable", why: "server-rendered identifier or static label text" };
}

function mintSignals(
  observed: SignalValue[],
  observedText: string | undefined,
): { signals: Signal[]; dropped: string[] } {
  const counts = new Map<string, number>();
  const signals: Signal[] = [];
  const dropped: string[] = [];

  for (const sv of observed) {
    // Coordinates are observed but never stored: they cannot survive a viewport
    // change, and spike-handoff caught a stored y=1296 click landing on <html>
    // in a 1000px viewport. Recording the drop keeps the decision visible.
    if (sv.family === "coordinates") {
      dropped.push("coordinates");
      continue;
    }
    // An accessible name that is ONLY a private-use glyph is REFUSED at mint
    // time, exactly like coordinates, and for the same kind of reason: it is not
    // a weak identifier, it is not an identifier at all.
    //
    // spike-ax measured 194 and 109 nodes on single Dolibarr pages named by a
    // Font Awesome PUA codepoint — the icon font renders "" as a
    // magnifying glass, but the codepoint itself is unassigned in Unicode and
    // means nothing outside that font. Two things follow. It cannot discriminate
    // between elements (every icon button on the page is named from the same
    // small glyph set), and it cannot survive a theme or icon-library change,
    // which is a routine upgrade rather than a rare event.
    //
    // Normalising it would be the wrong fix: stripping the glyph leaves the
    // empty string, and storing an empty accessible name as though it were
    // evidence is worse than storing nothing. Refuse, and record the refusal.
    if (sv.family === "ax_role_name" && normaliseRendered(sv.name) === "" && sv.name !== "") {
      dropped.push("ax_role_name(private-use-glyph)");
      continue;
    }

    const n = (counts.get(sv.family) ?? 0) + 1;
    counts.set(sv.family, n);

    const { stability, why } = classifyStability(sv, observedText);

    // A value_derived accessible name is dropped, not stored, for two
    // independent reasons and either would be sufficient:
    //   1. It is worthless for targeting — it self-invalidates the moment the
    //      field is filled, which is the select2 finding from spike-ax.
    //   2. It IS the live data. Storing it bakes one tenant's customer name or
    //      invoice reference into an artifact meant to be shared across tenants.
    //      That is the "identifiers can carry secrets" lesson from spike-handoff
    //      one layer up: here the identifier is not a cookie name but a signal
    //      payload, and the artifact is the thing that leaks.
    if (stability === "value_derived") {
      dropped.push(`${sv.family}(value_derived)`);
      continue;
    }

    const prior = FAMILY_PRIOR[sv.family];
    signals.push({
      ...sv,
      id: `${sv.family}_${n}`,
      confidence: prior,
      stability,
      note: `${FAMILY_NOTE[sv.family]} Stability=${stability}: ${why}. Confidence ${prior} is the family prior; the resolver applies the stability and adapter-family weights on top.`,
    } as Signal);
  }
  return { signals, dropped };
}

/**
 * A target's bar, as a fraction of the best score it can actually achieve.
 *
 * 60% of the best candidate: a single degraded signal must not silently satisfy
 * the target, but ordinary variation must not refuse.
 *
 * EXPORTED SO A TEST CAN PIN IT, and pinned in BOTH directions — mutation
 * testing found that the only assertion on this number was
 * `minConfidence <= achievable`, which lowering the ratio always satisfies. The
 * bar could be set to zero across every artifact this compiler emits — the
 * resolver accepting any match at any score, the refusal mechanism gone — and no
 * test would have gone red. A one-sided bound pins the direction of the bug that
 * motivated it and defends nothing else.
 *
 * It is not a free constant: REPORT §4 quotes "60% of the best effective score"
 * as the reason artifacts are not adapter-portable, and `evidence/ablation/`
 * quotes the bars derived from it (0.513, 0.57) as measurements. Changing it
 * invalidates published figures, so the test says so.
 */
export const MIN_CONFIDENCE_RATIO = 0.6;

/**
 * The floor, for targets whose best achievable score is tiny.
 *
 * Low because effective scores are: a legitimate positional-only target tops out
 * around 0.055 on this adapter, and a floor above that would make it refuse
 * itself — the exact defect the block above describes.
 */
export const MIN_CONFIDENCE_FLOOR = 0.02;

function mintTarget(entry: TranscriptEntry, weights: FamilyWeights): Target | undefined {
  if (entry.observedSignals === undefined || entry.observedSignals.length === 0) return undefined;
  const { signals } = mintSignals(entry.observedSignals, entry.observedText);
  if (signals.length === 0) return undefined;

  // THE THRESHOLD MUST BE ON THE RESOLVER'S SCALE.
  //
  // This used to be `max(0.15, bestRawConfidence * 0.6)`, computed from
  // `Signal.confidence` alone. The resolver scores
  // `confidence × STABILITY_WEIGHT × familyWeight`. For a positional-only
  // target those are wildly different numbers: 0.55 raw becomes
  // 0.55 × 0.2 × 0.5 = 0.055 effective, against a stored bar of 0.33. The
  // target could not resolve even against the exact element it was recorded
  // from — it refused itself, on a perfect match.
  //
  // That is worse than a wrong number, because of where it surfaced: the
  // resolver reported `below_min_confidence`, which routes to AMBIGUITY and
  // therefore ESCALATES to a human. So a compiler arithmetic bug presented as
  // "the automation was unsure, please take over" — a harness defect wearing
  // the costume of a judgement call, which is §15.1 all over again.
  const effective = (sig: Signal): number =>
    sig.confidence * STABILITY_WEIGHT[sig.stability] * (weights[sig.family] ?? 1);
  const best = Math.max(...signals.map(effective));
  const minConfidence = Math.max(MIN_CONFIDENCE_FLOOR, Number((best * MIN_CONFIDENCE_RATIO).toFixed(3)));
  const hasTwoFamilies = new Set(signals.map((s) => s.family)).size >= 2;

  return {
    description: describeTarget(entry),
    candidates: signals.sort((a, b) => b.confidence - a.confidence),
    // Consensus only where two independent families actually exist to agree.
    resolution: hasTwoFamilies && best < 0.9 ? "require_consensus" : "highest_score",
    minConfidence,
  };
}

function describeTarget(entry: TranscriptEntry): string {
  const by = (f: string) => entry.observedSignals?.find((s) => s.family === f);
  const id = by("dom_id") as { value: string } | undefined;
  const name = by("dom_name") as { value: string } | undefined;
  const label = by("label_proximity") as { labelText: string } | undefined;
  if (label) return `the "${label.labelText}" field or value`;
  if (id) return `the element with server-rendered id "${id.value}"`;
  if (name) return `the form field named "${name.value}"`;
  return `the element acted on at step ${entry.iteration}`;
}

/* ------------------------------------------------------------------ */
/* Idempotence — an explicit reasoning step, never inferred by rote     */
/* ------------------------------------------------------------------ */

/**
 * Deciding this by action kind would be exactly the double-submit hazard we
 * already closed once: a click is idempotent when it is a search button and
 * catastrophic when it is "Create draft". The decision is made from what the
 * step DID — did it create a record, did the URL change to a new identity, does
 * the control's name mean commit — and the reason is recorded either way.
 */
const COMMIT_NAMES = /^(save|addline|add|create|valid|confirm|submit|delete|clone|send)/i;

export function decideIdempotence(
  entry: TranscriptEntry,
  index: number,
  risk: RiskClass,
): IdempotenceDecision {
  const kind = entry.action.kind;

  if (kind === "extract" || kind === "waitFor") {
    return {
      stepIndex: index,
      idempotent: true,
      rule: "read-only-action",
      reason: `"${kind}" only reads; running it twice changes nothing on the server.`,
    };
  }

  // A capability that DECLARES risk:read cannot create or modify anything, so
  // no step inside it can be a commit. Without this, opening a record from a
  // list looks like creation to the URL-identity rule below — the URL gains a
  // socid because we navigated to a card, not because we made one. Caught by
  // reading the compiler's own output on the read capability.
  if (risk === "read") {
    return {
      stepIndex: index,
      idempotent: true,
      rule: "read-capability-cannot-commit",
      reason: `the capability declares risk:read, so no step within it creates or modifies server state; this "${kind}" can only navigate or filter, and re-running it is safe.`,
    };
  }

  const name = (entry.observedSignals?.find((s) => s.family === "dom_name") as { value: string } | undefined)?.value;
  if (name !== undefined && COMMIT_NAMES.test(name)) {
    return {
      stepIndex: index,
      idempotent: false,
      rule: "commit-control-name",
      reason: `the control's server-rendered name is "${name}", which names a commit action. Re-dispatching it would submit the form a second time and create a duplicate record.`,
    };
  }

  // A navigation that lands on a NEW record identity means the step created
  // something. This is the strongest available evidence and it is behavioural,
  // not nominal — it catches a commit control whose name we do not recognise.
  const before = entry.observedUrl;
  const after = entry.urlAfter ?? before;
  const newRecord = /[?&](facid|socid|id)=\d+/.exec(after);
  const hadRecord = /[?&](facid|socid|id)=\d+/.exec(before);
  if (kind === "click" && newRecord && (!hadRecord || hadRecord[0] !== newRecord[0])) {
    return {
      stepIndex: index,
      idempotent: false,
      rule: "created-new-record-identity",
      reason: `the click moved from ${before} to ${after}, which carries a record identity the previous page did not. The step created a record; re-running it would create a second one.`,
    };
  }

  if (kind === "navigate") {
    return {
      stepIndex: index,
      idempotent: true,
      rule: "get-navigation",
      reason: `navigation to "${entry.action.path}" is a GET with no side effect; re-running it re-renders the same page.`,
    };
  }

  if (kind === "fill" || kind === "select") {
    return {
      stepIndex: index,
      idempotent: true,
      rule: "field-write-is-last-write-wins",
      reason: `setting a form field is last-write-wins and is not submitted until a later step; re-running it leaves the same value in the same field.`,
    };
  }

  return {
    stepIndex: index,
    idempotent: false,
    rule: "unproven-click-defaults-closed",
    reason: `a click with no recognised commit name and no observed record creation. Defaulting to NOT idempotent: the cost of wrongly retrying a commit is a duplicate record, and the cost of wrongly forbidding a retry is one lost recovery attempt.`,
  };
}

/* ------------------------------------------------------------------ */
/* DATAFLOW: a literal in a later navigate is not always a constant.   */
/* ------------------------------------------------------------------ */

interface ProducedValue {
  /** The step whose action produced it. */
  stepIndex: number;
  param: string;
  value: string;
}

const paramsOf = (url: string | undefined): Map<string, string> => {
  const out = new Map<string, string>();
  if (url === undefined) return out;
  try {
    for (const [k, v] of new URL(url).searchParams) out.set(k, v);
  } catch {
    /* an unparseable url simply produces nothing */
  }
  return out;
};

/**
 * Which URL parameters each step PRODUCED — present after it acted, absent or
 * different before.
 *
 * This is the whole detection. A live run compiled
 * `navigate /compta/facture/card.php?facid=471` because that is literally where
 * the planner went; replayed, it would create a new invoice and then navigate to
 * invoice 471, which belongs to a previous run. The id was never a constant. It
 * was the identity of the record the commit at an earlier step created, and the
 * application announced it in the URL — which is exactly the evidence needed to
 * tell the two apart.
 */
function producedValues(entries: TranscriptEntry[]): ProducedValue[] {
  const out: ProducedValue[] = [];
  entries.forEach((entry, stepIndex) => {
    const before = paramsOf(entry.observedUrl);
    const after = paramsOf(entry.urlAfter);
    for (const [param, value] of after) {
      if (value === "" ) continue;
      if (before.get(param) === value) continue; // was already there; not produced here
      out.push({ stepIndex, param, value });
    }
  });
  return out;
}

/**
 * Rewrite a navigate path that embeds a produced value into a template, and say
 * which earlier step must capture it.
 *
 * Returns undefined when the path embeds nothing produced — the common case,
 * and the one that must stay untouched: a genuinely constant route like
 * `/societe/list.php?limit=1` is a constant and templating it would be wrong.
 */
function parameteriseNavigate(
  path: string,
  produced: ProducedValue[],
  selfIndex: number,
): { path: string; captures: { stepIndex: number; name: string; param: string }[] } | undefined {
  const captures: { stepIndex: number; name: string; param: string }[] = [];
  let rewritten = path;

  for (const p of produced) {
    // Only values produced STRICTLY EARLIER. A step cannot consume what it
    // produces, and a later step's value does not exist yet at replay time.
    if (p.stepIndex >= selfIndex) continue;

    // 1. Exact match on the same parameter name: `facid=472` consuming a
    //    `facid` produced earlier. Unambiguous, so it is tried first.
    const exact = `${p.param}=${p.value}`;
    if (rewritten.includes(exact)) {
      rewritten = rewritten.split(exact).join(`${p.param}={${p.param}}`);
      captures.push({ stepIndex: p.stepIndex, name: p.param, param: p.param });
      continue;
    }

    // 2. THE SAME RECORD ID UNDER A DIFFERENT PARAMETER NAME. A live run
    //    produced `card.php?facid=472` and then navigated to
    //    `note.php?id=472` — same invoice, and the application simply calls the
    //    parameter something else on that tab. Matching only on `facid=` missed
    //    it and left one literal id in the artifact, which is the whole defect
    //    wearing a different parameter name.
    //
    //    GUARD: only values of two or more characters. A produced `page=1`
    //    would otherwise rewrite an unrelated `limit=1` into `limit={page}`,
    //    which breaks replay in a way that is much harder to see than the bug
    //    it was fixing. Single-character values carry no identity worth
    //    tracking, so excluding them costs nothing real.
    //
    //    RESIDUAL RISK, stated rather than hidden: two DIFFERENT fields that
    //    coincidentally hold the same multi-character value in one recording
    //    will still be conflated. The evidence for "these are the same thing"
    //    is only that the values match, and the compile report records the
    //    rewrite so a reviewer can catch what the compiler cannot.
    if (p.value.length < 2) continue;
    const byValue = new RegExp(`([?&][A-Za-z0-9_]+)=${p.value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?=&|$)`, "g");
    if (!byValue.test(rewritten)) continue;
    byValue.lastIndex = 0;
    rewritten = rewritten.replace(byValue, `$1={${p.param}}`);
    captures.push({ stepIndex: p.stepIndex, name: p.param, param: p.param });
  }

  return captures.length === 0 ? undefined : { path: rewritten, captures };
}

/* ------------------------------------------------------------------ */
/* Compile                                                             */
/* ------------------------------------------------------------------ */

export function compileFlow(opts: CompileOptions): { capability: Capability; report: CompileReport } {
  const { goal, transcript, profile } = opts;
  const notes: string[] = [];

  /**
   * THE GOAL'S DECLARED OUTPUTS BOUND THE CONTRACT. A planner does not get to
   * widen it by reading extra fields.
   *
   * A live run had the planner extract into `vatId` and `profId1Siren`, neither
   * of which the goal requested (and both of which read empty). The output rules
   * below correctly declined to declare them — but the extract STEPS were still
   * emitted, leaving `action.into` pointing at names the contract does not have.
   * The integrity checker caught it as `UNKNOWN_OUTPUT_REF` ×2 and the artifact
   * shipped zod-valid but NOT replayable.
   *
   * DROP THE STEP RATHER THAN FAIL THE COMPILE, and the distinction is not a
   * preference:
   *
   *  - `extract` is read-only and idempotent, so removing one is provably
   *    behaviour-preserving. The flow still does exactly what it did to the
   *    application; it just stops claiming to read something nobody asked for.
   *  - Discovery is exploratory. A planner reading an extra field is ordinary
   *    overreach, and throwing away an otherwise-correct flow over it would make
   *    the compiler brittle in the one place it should be forgiving.
   *
   * The scope matters: this is safe BECAUSE the action is a read. A non-read
   * step referencing something undeclared would change behaviour if dropped, and
   * there the right answer would be to fail. That case cannot arise today — only
   * `extract` carries an output reference — and if a future action kind does,
   * this rule must not be extended to it by default.
   */
  const weights: FamilyWeights = opts.familyWeights ?? NEUTRAL_FAMILY_WEIGHTS;
  const declaredOutputs = new Set(Object.keys(goal.outputs));
  const dispatched = transcript.entries.filter((e) => e.dispatched).filter((e) => {
    if (e.action.kind !== "extract" || declaredOutputs.has(e.action.into)) return true;
    notes.push(
      `Step dropped: an extract read into "${e.action.into}", which the goal never requested as an output. ` +
        `The contract is the goal's declaration, not whatever the planner chose to read, so the step is removed ` +
        `rather than emitted with a dangling output reference. Dropping is safe here because extract is read-only ` +
        `— the flow's effect on the application is unchanged.`,
    );
    return false;
  });
  const steps: Step[] = [];
  const reportSteps: CompileReport["steps"] = [];
  const inputsIdentified: CompileReport["inputsIdentified"] = [];
  const outputsIdentified: CompileReport["outputsIdentified"] = [];
  let signalsMinted = 0;

  const usedInputs = new Set<string>();
  const producedOutputs = new Map<string, boolean>();
  const produced = producedValues(dispatched);
  const pendingCaptures: { stepIndex: number; name: string; param: string }[] = [];

  dispatched.forEach((entry, index) => {
    const target = mintTarget(entry, weights);
    const { dropped } = entry.observedSignals
      ? mintSignals(entry.observedSignals, entry.observedText)
      : { dropped: [] as string[] };
    const idem = decideIdempotence(entry, index, goal.risk);

    // Which literals became typed parameters: a fill/select whose ValueRef names
    // a goal parameter. The runner supplied the value; the compiler records the
    // BINDING, so no literal value is ever baked into the artifact.
    if ((entry.action.kind === "fill" || entry.action.kind === "select") && entry.action.value.from === "input") {
      const name = entry.action.value.name;
      if (goal.parameters[name] !== undefined && !usedInputs.has(name)) {
        usedInputs.add(name);
        inputsIdentified.push({
          name,
          because: `step ${index} (${entry.action.kind}) bound this field to the goal parameter "${name}" rather than a literal, so it is a typed input. The value itself is never stored.`,
        });
      }
    }

    if (entry.action.kind === "extract") {
      const into = entry.action.into;
      producedOutputs.set(into, entry.extractedOk === true);
    }

    const postcondition: Assertion[] = [{ kind: "path_matches", pattern: urlPattern(entry.urlAfter ?? entry.observedUrl) }];

    // DATAFLOW. A navigate whose path embeds a value an EARLIER step produced is
    // parameterised, and that earlier step is given the capture that supplies
    // it. Without this the artifact hard-codes one run's record id.
    let action = entry.action;
    if (action.kind === "navigate") {
      const parameterised = parameteriseNavigate(action.path, produced, index);
      if (parameterised) {
        action = { ...action, path: parameterised.path };
        for (const c of parameterised.captures) {
          pendingCaptures.push(c);
          notes.push(
            `Step ${index} navigates to a URL containing "${c.param}", which step ${c.stepIndex} produced ` +
              `— the value is a RESULT of this run, not a constant. The path is parameterised as ` +
              `"{${c.name}}" and step ${c.stepIndex} now captures it from the URL. Hard-coding it would make ` +
              `every replay navigate to the record created by the run that was recorded.`,
          );
        }
      }
    }

    const step: Step = {
      index,
      intent: entry.rationale,
      action,
      postcondition,
      idempotent: idem.idempotent,
      onFail: "fail",
    };
    if (target) step.target = target;
    // retry is offered only where re-running is provably safe. Nothing else
    // gets one — `retry` on a non-idempotent step is an integrity error.
    if (idem.idempotent && entry.action.kind === "navigate") {
      step.retry = { attempts: 2, backoffMs: 500 };
    }
    steps.push(step);

    const minted = target?.candidates ?? [];
    signalsMinted += minted.length;
    reportSteps.push({
      index,
      intent: entry.rationale,
      actionKind: entry.action.kind,
      observedFamilies: (entry.observedSignals ?? []).map((s) => s.family),
      mintedSignals: minted.map((s) => ({
        id: s.id,
        family: s.family,
        confidence: s.confidence,
        stability: s.stability,
        note: s.note,
      })),
      droppedFamilies: dropped,
      idempotence: idem,
    });
  });

  // Attach captures to the steps that produce them. Done after the loop because
  // a capture is requested by a LATER step than the one that must perform it.
  for (const c of pendingCaptures) {
    const producer = steps[c.stepIndex];
    if (producer === undefined) continue;
    producer.capture = { ...producer.capture, [c.name]: { from: "url_param", param: c.param } };
  }

  // ---- outputs -------------------------------------------------------
  const outputs: Record<string, ParamSpec> = {};
  for (const [name, spec] of Object.entries(goal.outputs)) {
    const ok = producedOutputs.get(name);
    if (ok === undefined) {
      notes.push(
        `Output "${name}" was requested by the goal but no extract step ran for it. It is omitted from the contract rather than declared and never produced.`,
      );
      continue;
    }
    // An output the run could not actually read is declared OPTIONAL, not
    // dropped and not required: the field exists on the page, discovery reached
    // it, and it returned nothing. Declaring it required would make every replay
    // fail; dropping it would hide that the caller may want it.
    outputs[name] = ok ? spec : { ...spec, required: false };
    if (!ok) {
      notes.push(
        `Output "${name}" resolved its element but produced no usable value, so it is declared required:false. Under the extract rules an absent optional output is a SUCCESS with the key omitted, which is the correct semantics for a field this application leaves blank.`,
      );
    }
    outputsIdentified.push({
      name,
      because: ok
        ? `an extract step read a non-empty value into "${name}".`
        : `an extract step targeted "${name}" but read nothing; declared optional so replay omits it rather than failing.`,
      extractedOk: ok,
    });
  }

  // ---- inputs --------------------------------------------------------
  const inputs: Record<string, ParamSpec> = {};
  for (const name of usedInputs) inputs[name] = goal.parameters[name]!.spec;
  for (const name of Object.keys(goal.parameters)) {
    if (!usedInputs.has(name)) {
      notes.push(`Parameter "${name}" was offered to the run but never bound to a field, so it is not part of the contract.`);
    }
  }

  // ---- watchers: profile-injected, product-level ---------------------
  const watchers: Watcher[] = profile.watchers.map((w) => ({ ...w }));
  const watchersInjected = watchers.map((w) => ({ name: w.name, from: "app-profile" as const }));

  // ---- checkpoint ----------------------------------------------------
  const last = dispatched[dispatched.length - 1];
  const checkpoint: Assertion[] = [
    { kind: "path_matches", pattern: urlPattern(transcript.finalUrl || last?.urlAfter || goal.entryPath) },
  ];

  const capability: Capability = {
    schema: "capability/v1",
    id: goal.capabilityId,
    version: 1,
    title: goal.title,
    description: goal.description,
    app: {
      product: profile.product,
      versionObserved: opts.appVersionObserved,
      entryPath: goal.entryPath,
    },
    contract: {
      inputs,
      outputs,
      // Every code an injected watcher can emit must be declared, or the caller
      // is handed an outcome it was never told to handle. Descriptions come from
      // the goal where it supplied one, else from the app profile. Codes the
      // goal declared but nothing emits are dropped, so the caller is also never
      // told to handle something that cannot happen.
      outcomes: emittedOutcomes(watchers, goal.outcomes, profile.outcomes),
      risk: goal.risk,
    },
    steps,
    checkpoint,
    watchers,
    provenance: {
      discoveredAt: opts.discoveredAt,
      runId: transcript.goalId,
      // The planner verbatim. When ANTHROPIC_API_KEY is set this reads
      // "anthropic:claude-opus-5"; it never claims a model that did not run.
      model: transcript.planner,
      compilerVersion: opts.compilerVersion,
      humanEdited: false,
    },
    approval: "draft",
  };

  return {
    capability,
    report: {
      capabilityId: capability.id,
      version: capability.version,
      stepsCompiled: steps.length,
      signalsMinted,
      steps: reportSteps,
      inputsIdentified,
      outputsIdentified,
      watchersInjected,
      notes,
    },
  };
}

function emittedOutcomes(
  watchers: Watcher[],
  fromGoal: OutcomeSpec[],
  fromProfile: OutcomeSpec[],
): OutcomeSpec[] {
  const codes = new Set(
    watchers.filter((w) => w.classify === "business_outcome" && w.outcomeCode).map((w) => w.outcomeCode!),
  );
  const described = new Map<string, string>();
  for (const o of fromProfile) described.set(o.code, o.description);
  for (const o of fromGoal) described.set(o.code, o.description); // goal wins
  return [...codes].sort().map((code) => ({
    code,
    description: described.get(code) ?? `Product-level outcome "${code}" emitted by an injected watcher.`,
  }));
}

/** Turn a concrete URL into a path pattern, replacing record ids with `:id`. */
/**
 * Turn an observed URL into a postcondition pattern.
 *
 * This used to parameterise `facid|socid|id` specifically — a denylist of three
 * names that happened to cover the two flows we had. It is now the same rule as
 * `redaction.redactUrl`: **path and parameter names are schema, parameter values
 * are content**, with no exceptions to get wrong. A filtered list URL carrying
 * `search_nom=aaa` would otherwise have baked the caller's own search term into
 * a shared artifact, and no name-based list would have caught it.
 *
 * The assertion gets weaker in one respect — `save_lastsearch_values=1` becomes
 * `save_lastsearch_values=:value` — and that costs nothing worth having. A
 * postcondition's job is "we are on the third-party card, with a socid", not
 * "with socid exactly 32 and this display flag set to 1".
 */
function urlPattern(url: string): string {
  const withoutOrigin = url.replace(/^https?:\/\/[^/]+/, "");
  const [path, query] = withoutOrigin.split("?", 2);
  if (query === undefined || query === "") return path ?? withoutOrigin;
  const names = query.split("&").map((kv) => kv.split("=")[0]);
  return `${path}?${names.map((n) => `${n}=:value`).join("&")}`;
}
