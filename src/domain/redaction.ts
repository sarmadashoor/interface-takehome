/**
 * Redaction.
 *
 * Empirical basis (spike-handoff §7): I logged cookie NAMES only, never values,
 * and still leaked an install fingerprint — Dolibarr's session cookie is named
 * `DOLSESSID_<40-hex per-install hash>`. The lesson is that IDENTIFIERS CARRY
 * SECRETS, so a denylist of "known bad value keys" is structurally the wrong
 * shape: it can only block what someone thought of in advance.
 *
 * So: ALLOWLIST. Nothing reaches an evidence event unless its key is either
 *   (a) declared in the capability's contract with a permitted sensitivity, or
 *   (b) an explicitly enumerated ambient key.
 * Anything else is dropped entirely — KEY AND VALUE — because the key itself
 * may be the secret.
 *
 * NO HASHING. A digest is not a redaction: low-entropy fields (a date, a
 * currency code, a boolean, a town name) are brute-forceable straight back to
 * the value, so a stored hash is a stored value wearing a hat. The unit tests
 * assert that two different restricted values produce IDENTICAL output, which
 * is only true if we are not digesting.
 */
import type { ParamSpec, SignalValue } from "./schema";
import type { Observation, ObservedElement } from "./ports";

/** The only ambient (non-contract) keys permitted into evidence. */
export const AMBIENT_KEY_ALLOWLIST = [
  "url",
  // "title" was here and has been REMOVED. A page title is ambient-looking but
  // carries record data on this application — Dolibarr titles an invoice card
  // "(PROV466) - Card". That is the third time in this project that a key which
  // reads as metadata turned out to carry content (after the DOLSESSID cookie
  // name and the value-derived signal payload), which is the argument for an
  // allowlist being reviewed rather than merely existing.
  "stepIndex",
  "actionKind",
  "watcherName",
  "outcomeCode",
  "assertionKind",
  "verdict",
  // Boolean. Marks the second evaluation of a checkpoint — the one taken after
  // a human held the session and handed back — so a reviewer can tell a run
  // that recovered through a person from one that never needed one. It was
  // already being emitted and silently dropped here, which meant the
  // distinction existed in the code and in no evidence file.
  "afterHandback",
  "resolvedHandle",
  // Which families actually carried a step. A closed vocabulary of six family
  // NAMES — it cannot carry a payload, and it is the only way to answer "did
  // the fallback tiers do any work" without re-running.
  "matchedFamilies",
  // Perception counts, for the truncated-observation diagnostic. Integers.
  "addressable",
  "excludedAsChrome",
  "kept",
  "score",
  "attempt",
  "maxAttempts",
  "ownershipState",
  "capabilityId",
  "capabilityVersion",
  "runId",
  "interventionId",
  "durationMs",
  "reason",
  // Handoff. Added deliberately and individually, each justified, because this
  // is the moment a human touched the session and the temptation to log "what
  // they did" in full is strongest.
  //
  //  - humanActionCount: volume, not content.
  //  - humanActionKinds:  the vocabulary is closed — click / input_began /
  //                       change / submit / navigate — so it cannot carry a
  //                       value.
  //  - humanActionFields: FIELD NAMES, which are server-authored schema for the
  //                       same reason `dom_name` is. NOT descriptors: a
  //                       descriptor falls back to the element's own text, and
  //                       on a list row that text is the record.
  //  - blobCount / acceptedAt / ceded state: counts and timestamps.
  "humanActionCount",
  "humanActionKinds",
  "humanActionFields",
  "blobCount",
  "acceptedAt",
  "detail",
] as const;

export type AmbientKey = (typeof AMBIENT_KEY_ALLOWLIST)[number];

const AMBIENT = new Set<string>(AMBIENT_KEY_ALLOWLIST);

/** Sensitivities permitted to reach evidence. "restricted" is never included. */
export const EVIDENCE_SENSITIVITY_ALLOWLIST: ParamSpec["sensitivity"][] = ["public", "internal"];

/** Single constant placeholder. Constant BY DESIGN: a per-value placeholder
 *  would be a side channel, and a digest would be reversible for low-entropy
 *  inputs. Every dropped value is indistinguishable from every other. */
export const REDACTED = "[redacted]";

export interface RedactionReport {
  /** Keys that survived. */
  kept: string[];
  /** Keys dropped entirely (key + value), because the key was not allowlisted. */
  droppedKeys: string[];
  /** Keys present but whose value was replaced (declared but restricted). */
  redactedValues: string[];
}

export interface RedactionResult {
  fields: Record<string, unknown>;
  report: RedactionReport;
}

/**
 * Build the field bag for an evidence event.
 *
 * @param declared  the capability contract's inputs/outputs merged — the only
 *                  domain-specific keys that may appear
 * @param candidate the raw fields someone wants to record
 */
export function buildEvidenceFields(
  declared: Record<string, ParamSpec>,
  candidate: Record<string, unknown>,
): RedactionResult {
  const fields: Record<string, unknown> = {};
  const kept: string[] = [];
  const droppedKeys: string[] = [];
  const redactedValues: string[] = [];

  for (const key of Object.keys(candidate)) {
    const spec = Object.prototype.hasOwnProperty.call(declared, key) ? declared[key] : undefined;

    if (spec !== undefined) {
      if (spec.sensitivity === "restricted") {
        // Declared, so the KEY is safe to name (it is authored in the artifact,
        // not harvested from the environment). The VALUE never appears.
        fields[key] = REDACTED;
        redactedValues.push(key);
        continue;
      }
      if (EVIDENCE_SENSITIVITY_ALLOWLIST.includes(spec.sensitivity)) {
        fields[key] = candidate[key];
        kept.push(key);
        continue;
      }
      // Unknown sensitivity: fail closed.
      fields[key] = REDACTED;
      redactedValues.push(key);
      continue;
    }

    if (AMBIENT.has(key)) {
      fields[key] = candidate[key];
      kept.push(key);
      continue;
    }

    // Not declared, not ambient. Drop key AND value — the key may be the secret.
    // This is the DOLSESSID_<hash> case.
    droppedKeys.push(key);
  }

  return { fields, report: { kept, droppedKeys, redactedValues } };
}

/**
 * For identifiers harvested from the environment (cookie names, header names,
 * storage keys). Returns the name only on an exact allowlist hit; otherwise a
 * constant placeholder that carries no information about what was dropped.
 */
export function redactIdentifier(name: string, allowlist: readonly string[]): string {
  return allowlist.includes(name) ? name : "[redacted-identifier]";
}

/** Merge a contract's inputs and outputs into one declared-key table. */
export function declaredKeys(
  inputs: Record<string, ParamSpec>,
  outputs: Record<string, ParamSpec>,
): Record<string, ParamSpec> {
  return { ...inputs, ...outputs };
}

/* ------------------------------------------------------------------ */
/* Outbound redaction — the planner path                               */
/* ------------------------------------------------------------------ */

/**
 * METADATA IS CONTENT UNTIL PROVEN OTHERWISE.
 *
 * Everything above redacts at CAPTURE, for evidence and logs. That is only half
 * the surface. The planner is handed a whole page observation and sends it to a
 * third-party API — on a bank screen that is account numbers and customer names
 * crossing the institution's boundary. Capture-time redaction does nothing about
 * it, because the observation never passes through an evidence event.
 *
 * The rule here is the same allowlist rule, applied to rendered strings: a
 * rendered string is CONTENT unless something proves it is schema. Three proofs
 * are accepted, and nothing else:
 *
 *   1. It is a server-authored identifier — `dom_id`, `dom_name`,
 *      `structural_path`. These describe the application, not the record.
 *   2. It is a field label that survives the data-cell test: the string differs
 *      from the element's own rendered text. A label that EQUALS the element's
 *      text is not a label at all — it is the record's own value, which is what
 *      the sibling-cell heuristic returns on a list row.
 *   3. It echoes a value the CALLER already supplied. Handing the caller's own
 *      input back to a planner acting on the caller's behalf is not a
 *      disclosure. A `restricted` input is never echoable regardless.
 *
 * Consequence, stated rather than hidden: other records' values are replaced
 * with a placeholder, so a planner cannot pick a row by reading a name it was
 * never given. On a list of thirty customers it sees one — the one the caller
 * named. That is a real capability cost and it is the correct trade.
 */

export const REDACTED_PARAM = "[redacted-record-id]";

/**
 * A URL IS MIXED: the path is schema, the query is content.
 *
 * Fourth instance of METADATA IS CONTENT UNTIL PROVEN OTHERWISE (§11.2), and the
 * first one that arrived by way of a URL. Evidence recorded `observedUrl`
 * verbatim, and once a run finally reached a record card that URL read
 * `/societe/card.php?socid=32&save_lastsearch_values=1`. `socid=32` is a primary
 * key: it says third party #32 exists and is the one matching the caller's
 * search. It is not a caller input, so no input-redaction rule covered it, and
 * no earlier run had ever got far enough for it to appear.
 *
 * The split follows the same proof the signal rules use:
 *
 *  - The **path** (`/societe/card.php`) is SCHEMA. A developer wrote it in PHP;
 *    it identifies a screen, not a record, and it is the same for every tenant.
 *    It is also the thing a reviewer needs in order to follow the flow at all.
 *  - A **parameter name** (`socid`) is SCHEMA, for exactly the reason `dom_name`
 *    is: server-authored, hand-written, tenant-independent.
 *  - A **parameter value** is CONTENT. Always. Not "when it looks like an id".
 *
 * That last line is the whole design. The tempting version of this function
 * keeps values that look structural (`action=create`, `limit=1`) and redacts
 * ones that look like keys (`socid=32`) — which is a denylist wearing a
 * heuristic's clothes, and it fails the first time an app names a record
 * `create`. Redacting every value costs us `action=create` in the transcript and
 * buys a rule with no edge cases. Names survive, so the reader still sees
 * `card.php?action=[…]&socid=[…]` and knows exactly which screen and which
 * shape of request it was.
 *
 * Fragments are dropped whole: they are addressed by the client and carry no
 * schema worth keeping.
 */
export function redactUrl(raw: string): string {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    // Not a parseable URL (a relative path, or something the surface invented).
    // Redact conservatively rather than pass it through: an unparseable string
    // is not a proven-safe one.
    const [path, query] = raw.split("?", 2);
    if (query === undefined) return path ?? raw;
    return `${path}?${query.split("&").map((kv) => `${kv.split("=")[0]}=${REDACTED_PARAM}`).join("&")}`;
  }
  const names = [...new Set([...u.searchParams.keys()])];
  const query = names.map((n) => `${n}=${REDACTED_PARAM}`).join("&");
  return `${u.origin}${u.pathname}${query === "" ? "" : `?${query}`}`;
}

export const REDACTED_RENDERED = "[redacted-rendered-content]";

export interface OutboundPolicy {
  /** Caller-supplied values permitted to echo back (non-restricted inputs). */
  echoable: string[];
  /** Values that must never appear, whatever else matches. */
  forbidden: string[];
}

/** Build the policy from a goal's parameters. Restricted inputs go to
 *  `forbidden`, so a restricted value can never ride out even by echo. */
export function outboundPolicyFor(
  parameters: Record<string, { value: string | number; spec: ParamSpec }>,
): OutboundPolicy {
  const echoable: string[] = [];
  const forbidden: string[] = [];
  for (const p of Object.values(parameters)) {
    const v = String(p.value);
    if (v === "") continue;
    (p.spec.sensitivity === "restricted" ? forbidden : echoable).push(v);
  }
  return { echoable, forbidden };
}

/** Strip Unicode private-use glyphs (Font Awesome) and collapse whitespace.
 *  spike-ax: Dolibarr names nodes with PUA glyphs, and a glyph prefixing real
 *  text defeats a naive equality test — `" aaa"` vs `"aaa"`. */
export function normaliseRendered(s: string): string {
  return s.replace(/[\u{E000}-\u{F8FF}\u{F0000}-\u{FFFFD}]/gu, "").replace(/\s+/g, " ").trim();
}

function redactRendered(raw: string | undefined, policy: OutboundPolicy): string | undefined {
  if (raw === undefined) return undefined;
  const s = normaliseRendered(raw);
  if (s === "") return undefined;
  for (const f of policy.forbidden) {
    if (f !== "" && s.toLowerCase().includes(f.toLowerCase())) return REDACTED_RENDERED;
  }
  for (const e of policy.echoable) {
    if (e !== "" && s.toLowerCase().includes(e.toLowerCase())) return s;
  }
  return REDACTED_RENDERED;
}

/** Redact one element's signals and text for outbound transmission. */
export function redactElementForPlanner(
  el: ObservedElement,
  policy: OutboundPolicy,
): ObservedElement {
  const ownText = normaliseRendered(el.text ?? "");

  const signals: SignalValue[] = el.signals.map((s): SignalValue => {
    switch (s.family) {
      case "dom_id":
      case "dom_name":
      case "structural_path":
      case "coordinates":
        // Server-authored or structural. Not record content.
        return s;
      case "ax_role_name": {
        // Leak class 1: on this application the accessible name is frequently
        // the field's current VALUE (select2). Role is schema and survives.
        const name = redactRendered(s.name, policy);
        return { family: "ax_role_name", role: s.role, name: name ?? REDACTED_RENDERED };
      }
      case "label_proximity": {
        // Leak class 2: the sibling-cell heuristic returns the row's own name
        // as the "label" on a list row. A label that equals the element's own
        // text is a data cell, not a label.
        const norm = normaliseRendered(s.labelText);
        if (ownText !== "" && norm === ownText) {
          return { family: "label_proximity", labelText: redactRendered(s.labelText, policy) ?? REDACTED_RENDERED };
        }
        // A genuine field label repeats across records and is schema, so it is
        // sent as-is — but a forbidden value inside it still wins.
        for (const f of policy.forbidden) {
          if (f !== "" && norm.toLowerCase().includes(f.toLowerCase())) {
            return { family: "label_proximity", labelText: REDACTED_RENDERED };
          }
        }
        return { family: "label_proximity", labelText: norm };
      }
    }
  });

  const text = redactRendered(el.text, policy);
  const out: ObservedElement = { handle: el.handle, signals };
  if (text !== undefined) out.text = text;
  return out;
}

/**
 * Redact a whole observation for transmission to a planner.
 *
 * Leak class 3 is the page TITLE: Dolibarr titles an invoice card
 * "(PROV466) - Card". A title reads as chrome and carries a record reference,
 * which is the same mistake as the DOLSESSID cookie name one level up.
 */
export function redactObservationForPlanner(
  observation: Observation,
  policy: OutboundPolicy,
): Observation {
  return {
    // THE URL IS REDACTED HERE TOO, and it was not.
    //
    // `redactUrl` above exists because a query VALUE is content — `socid=32` is
    // a primary key. It was applied to every path that WRITES the URL to disk
    // (transcript, perception report, human actions) and never to the one path
    // that SENDS it. So the same value in the same run was `[redacted-record-id]`
    // in the local evidence file and verbatim in the payload leaving for a
    // third-party API — the asymmetry inverted, since the evidence is the copy
    // that stays here.
    //
    // The audit that found it built the real payload and read the prompt back:
    // `CURRENT PAGE: .../card.php?socid=32&save_lastsearch_values=1`. The title
    // and the elements beside it were correctly blinded.
    url: redactUrl(observation.url),
    title: redactRendered(observation.title, policy) ?? REDACTED_RENDERED,
    capturedAt: observation.capturedAt,
    elements: observation.elements.map((el) => redactElementForPlanner(el, policy)),
  };
}
