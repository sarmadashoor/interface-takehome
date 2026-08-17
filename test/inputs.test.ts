import { describe, it, expect } from "vitest";
import { formatInputProblems, validateInputs } from "../src/domain/inputs";
import type { Contract, ParamSpec } from "../src/domain/schema";

const spec = (over: Partial<ParamSpec> = {}): ParamSpec => ({
  type: "string",
  required: true,
  description: "a thing",
  sensitivity: "internal",
  ...over,
});

const contract = (inputs: Record<string, ParamSpec>): Pick<Contract, "inputs"> => ({ inputs });

describe("input validation — the contract is checked before anything runs", () => {
  /**
   * THE MOTIVATING BUG, pinned.
   *
   * `customerref` for `customerRef` used to leave the declared input missing,
   * the executor resolved the missing value to "", the search filtered nothing,
   * and the run returned SUCCESS carrying data from whichever record sorted
   * first. A typo produced confidently wrong output. It must refuse instead.
   */
  it("rejects a mistyped key and names the one that was meant", () => {
    const r = validateInputs(contract({ customerRef: spec() }), { customerref: "aaa" });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    const codes = r.problems.map((p) => p.code);
    // Two distinct problems, and both matter: the key given is not an input,
    // AND the input the capability requires never arrived.
    expect(codes).toContain("UNKNOWN_INPUT");
    expect(codes).toContain("MISSING_REQUIRED_INPUT");
    expect(r.problems.find((p) => p.code === "UNKNOWN_INPUT")!.message).toMatch(
      /did you mean "customerRef"/,
    );
  });

  it("suggests a near-miss that is not merely a case difference", () => {
    const r = validateInputs(contract({ customerRef: spec() }), { custmerRef: "aaa" });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.problems.find((p) => p.code === "UNKNOWN_INPUT")!.message).toMatch(/did you mean/);
  });

  it("accepts the correct key and returns its value", () => {
    const r = validateInputs(contract({ customerRef: spec() }), { customerRef: "aaa" });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.values).toEqual({ customerRef: "aaa" });
  });

  it("reports EVERY problem, not just the first — three typos deserve three messages", () => {
    const r = validateInputs(
      contract({ a: spec(), b: spec(), c: spec({ required: false }) }),
      { x: "1", y: "2" },
    );
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.problems.filter((p) => p.code === "UNKNOWN_INPUT")).toHaveLength(2);
    expect(r.problems.filter((p) => p.code === "MISSING_REQUIRED_INPUT")).toHaveLength(2);
  });

  it("an optional input may simply be absent", () => {
    const r = validateInputs(contract({ note: spec({ required: false }) }), {});
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.values).toEqual({});
  });

  it("a required input supplied EMPTY is refused — same silent-wrong-record bug, different route", () => {
    const r = validateInputs(contract({ customerRef: spec() }), { customerRef: "   " });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.problems[0]!.code).toBe("EMPTY_REQUIRED_INPUT");
  });

  describe("types — the command line hands over strings, so the string must DENOTE the type", () => {
    it("coerces a numeric string to a number, so the declared type is the type that flows", () => {
      const r = validateInputs(contract({ qty: spec({ type: "number" }) }), { qty: "12.5" });
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      expect(r.values["qty"]).toBe(12.5);
    });

    it("rejects a non-numeric string for a number", () => {
      const r = validateInputs(contract({ qty: spec({ type: "number" }) }), { qty: "twelve" });
      expect(r.ok).toBe(false);
      if (r.ok) return;
      expect(r.problems[0]!.code).toBe("TYPE_MISMATCH");
    });

    it("rejects a fractional value for an integer", () => {
      const r = validateInputs(contract({ n: spec({ type: "integer" }) }), { n: "12.5" });
      expect(r.ok).toBe(false);
      if (r.ok) return;
      expect(r.problems[0]!.code).toBe("TYPE_MISMATCH");
    });

    it('rejects an empty string for a number — Number("") is 0, which no caller meant', () => {
      const r = validateInputs(contract({ n: spec({ type: "number", required: false }) }), { n: "" });
      expect(r.ok).toBe(false);
      if (r.ok) return;
      expect(r.problems[0]!.code).toBe("TYPE_MISMATCH");
    });

    it("accepts only true/false for a boolean — 1 and yes invent a convention", () => {
      expect(validateInputs(contract({ b: spec({ type: "boolean" }) }), { b: "true" }).ok).toBe(true);
      expect(validateInputs(contract({ b: spec({ type: "boolean" }) }), { b: "false" }).ok).toBe(true);
      const r = validateInputs(contract({ b: spec({ type: "boolean" }) }), { b: "1" });
      expect(r.ok).toBe(false);
      if (r.ok) return;
      expect(r.problems[0]!.code).toBe("TYPE_MISMATCH");
    });
  });

  describe("ParamSpec constraints — declared since v1 and, until now, enforced nowhere", () => {
    it("enforces pattern", () => {
      const c = contract({ ref: spec({ pattern: "^[A-Z]{2}[0-9]{4}$" }) });
      expect(validateInputs(c, { ref: "AB1234" }).ok).toBe(true);
      const r = validateInputs(c, { ref: "nope" });
      expect(r.ok).toBe(false);
      if (r.ok) return;
      expect(r.problems[0]!.code).toBe("PATTERN_MISMATCH");
    });

    it("enforces minimum", () => {
      const c = contract({ n: spec({ type: "integer", minimum: 1 }) });
      expect(validateInputs(c, { n: "1" }).ok).toBe(true);
      const r = validateInputs(c, { n: "0" });
      expect(r.ok).toBe(false);
      if (r.ok) return;
      expect(r.problems[0]!.code).toBe("BELOW_MINIMUM");
    });

    it("enforces maximum", () => {
      const c = contract({ n: spec({ type: "integer", maximum: 10 }) });
      expect(validateInputs(c, { n: "10" }).ok).toBe(true);
      const r = validateInputs(c, { n: "11" });
      expect(r.ok).toBe(false);
      if (r.ok) return;
      expect(r.problems[0]!.code).toBe("ABOVE_MAXIMUM");
    });

    it("reports an unusable pattern as a problem rather than throwing", () => {
      const r = validateInputs(contract({ ref: spec({ pattern: "([" }) }), { ref: "x" });
      expect(r.ok).toBe(false);
      if (r.ok) return;
      expect(r.problems[0]!.code).toBe("INVALID_PATTERN");
    });
  });

  it("formats problems as one readable block for a CLI about to refuse", () => {
    const r = validateInputs(contract({ customerRef: spec() }), { customerref: "aaa" });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    const text = formatInputProblems(r.problems);
    expect(text).toMatch(/UNKNOWN_INPUT/);
    expect(text.split("\n").length).toBe(r.problems.length);
  });
});

describe("input validation against the SHIPPED contracts", () => {
  // Both shipped capabilities declare exactly one required string input.
  const shipped = contract({
    customerRef: spec({ description: "Third-party name to search for." }),
  });

  it("accepts the documented invocation", () => {
    expect(validateInputs(shipped, { customerRef: "aaa" }).ok).toBe(true);
  });

  it("refuses the documented invocation with the key miscased", () => {
    expect(validateInputs(shipped, { customerref: "aaa" }).ok).toBe(false);
  });

  it("refuses extra inputs the capability does not declare", () => {
    const r = validateInputs(shipped, { customerRef: "aaa", limit: "5" });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.problems.map((p) => p.code)).toEqual(["UNKNOWN_INPUT"]);
  });
});
