import { describe, it, expect } from "vitest";
import type { Target } from "../src/domain/schema";
import { evaluateAll, evaluateAssertion, pathMatches } from "../src/domain/assertions";
import { el, obs, sig, sv } from "./fakes/FakeSurface";

const t = (over: Partial<Target> & Pick<Target, "candidates">): Target => ({
  description: "d",
  resolution: "highest_score",
  minConfidence: 0.6,
  ...over,
});

describe("path_matches pattern language", () => {
  it("treats :param as one segment", () => {
    expect(pathMatches("http://h/compta/facture/card.php?facid=460", "card.php?facid=:id")).toBe(true);
    expect(pathMatches("http://h/compta/facture/card.php?facid=", "card.php?facid=:id")).toBe(false);
  });

  it("matches as a substring, since the base URL is config and never baked in", () => {
    expect(pathMatches("http://localhost:8080/societe/list.php?x=1", "societe/list.php")).toBe(true);
  });

  it("does not let regex metacharacters in a pattern run wild", () => {
    // "." is literal, so this must NOT match an arbitrary character.
    expect(pathMatches("http://h/cardXphp?facid=1", "card.php?facid=:id")).toBe(false);
  });
});

describe("the three-verdict problem created by Target reuse in Assertion", () => {
  const lowConfidenceTarget = t({
    candidates: [sig({ family: "coordinates", x: 9, y: 9, confidence: 0.9, stability: "positional" })],
    minConfidence: 0.8,
  });

  it("element_present is INCONCLUSIVE when the resolver refuses, not fail", () => {
    const o = obs("/x", [el("h", [sv({ family: "coordinates", x: 9, y: 9 })])]);
    expect(evaluateAssertion({ kind: "element_present", target: lowConfidenceTarget }, o).verdict).toBe(
      "inconclusive",
    );
  });

  it("element_present is a real FAIL when nothing matches at all", () => {
    const o = obs("/x", [el("h", [sv({ family: "dom_id", value: "unrelated" })])]);
    const r = evaluateAssertion({ kind: "element_present", target: lowConfidenceTarget }, o);
    expect(r.verdict).toBe("fail");
    // ABSENCE IS A DRIFT BUG -> failure arm, not escalation.
    expect(r.disposition).toBe("drift");
  });

  it("dispositions split the two refusal modes", () => {
    const present = obs("/x", [el("h", [sv({ family: "coordinates", x: 9, y: 9 })])]);
    const missing = obs("/x", [el("h", [sv({ family: "dom_id", value: "unrelated" })])]);
    expect(evaluateAssertion({ kind: "element_present", target: lowConfidenceTarget }, present).disposition).toBe("ambiguity");
    expect(evaluateAssertion({ kind: "element_present", target: lowConfidenceTarget }, missing).disposition).toBe("drift");
  });

  /**
   * REGRESSION — THE INVERSION.
   *
   * If a confidence refusal were collapsed into `pass` for element_absent, then
   * LOWERING a target's confidence would make absence checks pass MORE often:
   * a sloppier, less trustworthy target would look MORE correct. That is
   * backwards, and it is silent. This test pins the direction.
   */
  it("REGRESSION: lowering confidence must NOT make an absence check pass more often", () => {
    const element = obs("/x", [el("h", [sv({ family: "coordinates", x: 9, y: 9 })])]);

    // Same page, same element present. Only the target's bar changes.
    const confident = t({
      candidates: [sig({ family: "coordinates", x: 9, y: 9, confidence: 0.9, stability: "positional" })],
      minConfidence: 0.1, // low bar -> resolves
    });
    const timid = t({
      candidates: [sig({ family: "coordinates", x: 9, y: 9, confidence: 0.9, stability: "positional" })],
      minConfidence: 0.8, // high bar -> refuses on confidence
    });

    const a = evaluateAssertion({ kind: "element_absent", target: confident }, element);
    const b = evaluateAssertion({ kind: "element_absent", target: timid }, element);

    // The element IS there, so a confident look correctly fails the absence check.
    expect(a.verdict).toBe("fail");
    // The timid look must NOT be upgraded to "pass" just because it could not see.
    expect(b.verdict).not.toBe("pass");
    expect(b.verdict).toBe("inconclusive");
    // ...and it routes to a human, not to a bug report.
    expect(b.disposition).toBe("ambiguity");
  });

  it("element_absent must NOT pass on a confidence refusal", () => {
    // The dangerous case: "I could not find it confidently" is not "it is absent".
    const o = obs("/x", [el("h", [sv({ family: "coordinates", x: 9, y: 9 })])]);
    const r = evaluateAssertion({ kind: "element_absent", target: lowConfidenceTarget }, o);
    expect(r.verdict).toBe("inconclusive");
    expect(r.observed).toMatch(/cannot distinguish/i);
  });

  it("element_absent passes only on a genuine total non-match", () => {
    const o = obs("/x", [el("h", [sv({ family: "dom_id", value: "unrelated" })])]);
    expect(evaluateAssertion({ kind: "element_absent", target: lowConfidenceTarget }, o).verdict).toBe("pass");
  });

  it("element_absent fails when the element is confidently there", () => {
    const good = t({ candidates: [sig({ family: "dom_id", value: "a", confidence: 0.9 })] });
    const o = obs("/x", [el("h", [sv({ family: "dom_id", value: "a" })])]);
    expect(evaluateAssertion({ kind: "element_absent", target: good }, o).verdict).toBe("fail");
  });
});

describe("text_matches", () => {
  const good = t({ candidates: [sig({ family: "dom_id", value: "s", confidence: 0.9 })] });

  it("passes and fails on text", () => {
    const o = obs("/x", [el("h", [sv({ family: "dom_id", value: "s" })], "Draft (needs to be validated)")]);
    expect(evaluateAssertion({ kind: "text_matches", target: good, pattern: "Draft" }, o).verdict).toBe("pass");
    expect(evaluateAssertion({ kind: "text_matches", target: good, pattern: "Validated" }, o).verdict).toBe("fail");
  });

  it("is inconclusive when the element resolves but carries no text", () => {
    const o = obs("/x", [el("h", [sv({ family: "dom_id", value: "s" })])]);
    const r = evaluateAssertion({ kind: "text_matches", target: good, pattern: "Draft" }, o);
    expect(r.verdict).toBe("inconclusive");
  });

  it("never puts the matched text into observed", () => {
    const o = obs("/x", [el("h", [sv({ family: "dom_id", value: "s" })], "ACME Industrial Ltd")]);
    const r = evaluateAssertion({ kind: "text_matches", target: good, pattern: "ACME" }, o);
    expect(r.observed).not.toContain("ACME");
  });
});

describe("count_at_least", () => {
  const rows = t({
    candidates: [sig({ family: "structural_path", path: "tr", confidence: 0.8, stability: "positional" })],
    minConfidence: 0.15,
  });

  it("passes at or above n and fails below", () => {
    const two = obs("/x", [
      el("r1", [sv({ family: "structural_path", path: "tr" })]),
      el("r2", [sv({ family: "structural_path", path: "tr" })]),
    ]);
    expect(evaluateAssertion({ kind: "count_at_least", target: rows, n: 1 }, two).verdict).toBe("pass");
    expect(evaluateAssertion({ kind: "count_at_least", target: rows, n: 3 }, two).verdict).toBe("fail");
  });

  it("catches the zero-line draft invoice — a real reachable state", () => {
    const none = obs("/card.php?facid=460", []);
    expect(evaluateAssertion({ kind: "count_at_least", target: rows, n: 1 }, none).verdict).toBe("fail");
  });
});

describe("count_equals — the hole count_at_least left open", () => {
  const rows = t({
    candidates: [sig({ family: "structural_path", path: "tr", confidence: 0.8, stability: "positional" })],
    minConfidence: 0.15,
  });
  const withLines = (k: number) =>
    obs("/card.php?facid=460", Array.from({ length: k }, (_, i) =>
      el(`r${i}`, [sv({ family: "structural_path", path: "tr" })]),
    ));

  it("passes on exactly n", () => {
    expect(evaluateAssertion({ kind: "count_equals", target: rows, n: 1 }, withLines(1)).verdict).toBe("pass");
  });

  it("REGRESSION: a DUPLICATED line fails count_equals but would pass count_at_least", () => {
    const duplicated = withLines(2);
    // The hole: the checkpoint that exists to catch a double-submit is satisfied
    // by the double-submit. Step.idempotent closed the retry door; this closes
    // the verification door.
    expect(evaluateAssertion({ kind: "count_at_least", target: rows, n: 1 }, duplicated).verdict).toBe("pass");
    expect(evaluateAssertion({ kind: "count_equals", target: rows, n: 1 }, duplicated).verdict).toBe("fail");
  });

  it("still catches the zero-line draft, like count_at_least did", () => {
    expect(evaluateAssertion({ kind: "count_equals", target: rows, n: 1 }, withLines(0)).verdict).toBe("fail");
  });

  it("reports the observed count so the failure is diagnosable", () => {
    const r = evaluateAssertion({ kind: "count_equals", target: rows, n: 1 }, withLines(3));
    expect(r.expected).toMatch(/exactly 1/);
    expect(r.observed).toMatch(/^3 matched/);
  });
});

describe("evaluateAll severity ordering", () => {
  const good = t({ candidates: [sig({ family: "dom_id", value: "a", confidence: 0.9 })] });
  const o = obs("/x", [el("h", [sv({ family: "dom_id", value: "a" })])]);

  it("fail beats inconclusive beats pass", () => {
    const r = evaluateAll(
      [
        { kind: "element_present", target: good },
        { kind: "text_matches", target: good, pattern: "z" }, // inconclusive (no text)
        { kind: "path_matches", pattern: "/never" }, // fail
      ],
      o,
    );
    expect(r.verdict).toBe("fail");
  });

  it("reports inconclusive when nothing outright fails", () => {
    const r = evaluateAll(
      [
        { kind: "element_present", target: good },
        { kind: "text_matches", target: good, pattern: "z" },
      ],
      o,
    );
    expect(r.verdict).toBe("inconclusive");
  });

  it("passes when all pass", () => {
    expect(evaluateAll([{ kind: "element_present", target: good }], o).verdict).toBe("pass");
  });
});

/**
 * An artifact-supplied pattern used to reach `new RegExp` unguarded, so a
 * malformed one threw a SyntaxError out of evaluateAssertion, through
 * evaluateAll, and out of the executor — whose catch handles `Refusal` and
 * nothing else. integrity.ts now rejects these at authoring time, but replay
 * only WARNS on integrity errors by design, so evaluation has to hold its own.
 */
describe("a pattern that does not compile fails; it does not throw", () => {
  const page = obs("/card", [el("x", [sv({ family: "dom_id", value: "x" })], "Draft")]);
  const target = {
    description: "the badge",
    candidates: [sig({ family: "dom_id", value: "x", confidence: 0.9, stability: "stable" as const })],
    resolution: "highest_score" as const,
    minConfidence: 0.5,
  };

  it("text_matches with an invalid pattern fails and names it", () => {
    let r!: ReturnType<typeof evaluateAssertion>;
    expect(() => {
      r = evaluateAssertion({ kind: "text_matches", target, pattern: "([" }, page);
    }).not.toThrow();
    expect(r.verdict).toBe("fail");
    expect(r.observed).toMatch(/not a valid regular expression/);
  });

  it("fails rather than escalating — an operator cannot fix a regex mid-run", () => {
    const r = evaluateAssertion({ kind: "text_matches", target, pattern: "(" }, page);
    // No disposition means the executor routes it to `failure`, not `escalated`.
    expect(r.disposition).toBeUndefined();
  });

  it("a valid pattern still works", () => {
    const r = evaluateAssertion({ kind: "text_matches", target, pattern: "^Draft$" }, page);
    expect(r.verdict).toBe("pass");
  });

  it("evaluateAll surfaces it as the first problem instead of throwing", () => {
    let out!: ReturnType<typeof evaluateAll>;
    expect(() => {
      out = evaluateAll([{ kind: "text_matches", target, pattern: "([" }], page);
    }).not.toThrow();
    expect(out.verdict).toBe("fail");
  });
});
