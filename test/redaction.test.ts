import { describe, it, expect } from "vitest";
import type { ParamSpec } from "../src/domain/schema";
import {
  AMBIENT_KEY_ALLOWLIST,
  REDACTED,
  buildEvidenceFields,
  declaredKeys,
  redactIdentifier,
  redactUrl,
  REDACTED_PARAM,
} from "../src/domain/redaction";
import { scrubSecrets } from "../src/adapters/playwright/PlaywrightEvidence";

const spec = (sensitivity: ParamSpec["sensitivity"]): ParamSpec => ({
  type: "string",
  required: true,
  description: "d",
  sensitivity,
});

const declared = {
  publicField: spec("public"),
  internalField: spec("internal"),
  restrictedField: spec("restricted"),
};

describe("restricted values never reach evidence", () => {
  it("replaces a restricted value with the placeholder", () => {
    const { fields } = buildEvidenceFields(declared, {
      restrictedField: "correct-horse-battery-staple",
    });
    expect(fields["restrictedField"]).toBe(REDACTED);
    expect(JSON.stringify(fields)).not.toContain("correct-horse");
  });

  it("cannot be smuggled through by any declared restricted key", () => {
    const secret = "DOLSESSID-value-0123456789abcdef0123456789abcdef";
    const { fields } = buildEvidenceFields(declared, {
      publicField: "ok",
      internalField: "also ok",
      restrictedField: secret,
    });
    expect(JSON.stringify(fields)).not.toContain(secret);
    expect(fields["publicField"]).toBe("ok");
    expect(fields["internalField"]).toBe("also ok");
  });

  it("fails closed on an unrecognised sensitivity", () => {
    const weird = { odd: { ...spec("public"), sensitivity: "brand-new" } as unknown as ParamSpec };
    const { fields } = buildEvidenceFields(weird, { odd: "leak me" });
    expect(fields["odd"]).toBe(REDACTED);
  });
});

describe("allowlist, not denylist", () => {
  it("drops an undeclared key ENTIRELY — key and value", () => {
    // The spike-handoff lesson: the KEY was the leak. Dolibarr's session
    // cookie is named DOLSESSID_<per-install hash>, so logging "names only"
    // still leaked an install fingerprint.
    // Synthetic hash, deliberately. The first version of this test used the
    // REAL per-install value captured during spike-handoff — the exact
    // artefact the test exists to prove we drop, pasted into the repo.
    const cookieName = "DOLSESSID_0123456789abcdef0123456789abcdef01234567";
    const { fields, report } = buildEvidenceFields(declared, {
      [cookieName]: "whatever",
      publicField: "kept",
    });

    expect(Object.keys(fields)).toEqual(["publicField"]);
    expect(JSON.stringify(fields)).not.toContain("DOLSESSID");
    expect(JSON.stringify(fields)).not.toContain("0123456789abcdef");
    expect(report.droppedKeys).toContain(cookieName);
  });

  it("drops keys nobody thought to deny, which is the point", () => {
    const { fields } = buildEvidenceFields(declared, {
      Authorization: "Bearer abc",
      "x-csrf-token": "t",
      __proto_leak: "p",
      someFutureHeaderNobodyAnticipated: "v",
    });
    expect(Object.keys(fields)).toHaveLength(0);
  });

  it("permits exactly the enumerated ambient keys", () => {
    const { fields } = buildEvidenceFields(declared, {
      url: "/x",
      stepIndex: 3,
      notAnAmbientKey: "nope",
    });
    expect(fields).toEqual({ url: "/x", stepIndex: 3 });
    for (const k of AMBIENT_KEY_ALLOWLIST) {
      expect(buildEvidenceFields(declared, { [k]: 1 }).report.kept).toContain(k);
    }
  });

  it("redactIdentifier returns a constant placeholder for anything unlisted", () => {
    expect(redactIdentifier("url", ["url"])).toBe("url");
    const a = redactIdentifier("DOLSESSID_aaaa", ["url"]);
    const b = redactIdentifier("DOLSESSID_bbbb", ["url"]);
    expect(a).toBe("[redacted-identifier]");
    expect(a).toBe(b); // carries no information about what was dropped
  });
});

describe("no hashing", () => {
  it("two different restricted values produce IDENTICAL output", () => {
    // A digest would differ here. Low-entropy fields (a date, a town, a
    // currency code) are brute-forceable straight back from a hash, so a
    // stored hash is a stored value. This test fails if anyone "improves"
    // redaction into fingerprinting.
    const a = buildEvidenceFields(declared, { restrictedField: "2026-08-14" });
    const b = buildEvidenceFields(declared, { restrictedField: "EUR" });
    expect(a.fields["restrictedField"]).toBe(b.fields["restrictedField"]);
    expect(a.fields).toEqual(b.fields);
  });

  it("dropped keys are not replaced by a derived placeholder either", () => {
    const a = buildEvidenceFields(declared, { DOLSESSID_aaaa: "1" });
    const b = buildEvidenceFields(declared, { DOLSESSID_bbbb: "2" });
    expect(a.fields).toEqual(b.fields);
    expect(a.fields).toEqual({});
  });
});

describe("declaredKeys", () => {
  it("merges contract inputs and outputs", () => {
    const merged = declaredKeys({ a: spec("public") }, { b: spec("internal") });
    expect(Object.keys(merged).sort()).toEqual(["a", "b"]);
  });
});

describe("a URL is mixed: path is schema, query values are content", () => {
  it("redacts a record identifier but keeps the screen and the parameter name", () => {
    // The leak: evidence recorded /societe/card.php?socid=32 verbatim, and
    // socid=32 is a primary key for a real third party in this tenant.
    const out = redactUrl("http://localhost:8080/societe/card.php?socid=32&save_lastsearch_values=1");
    expect(out).not.toContain("32");
    expect(out).toContain("/societe/card.php");
    expect(out).toContain("socid=");
    expect(out).toContain("save_lastsearch_values=");
  });

  it("redacts EVERY value, including ones that look structural", () => {
    // Keeping "action=create" because it looks like a mode is a denylist
    // wearing a heuristic's clothes; it fails the first time a record is
    // named "create". No exceptions is the whole design.
    expect(redactUrl("http://h/card.php?action=create")).not.toContain("create");
  });

  it("never lets a caller's own search term into evidence via the query string", () => {
    expect(redactUrl("http://h/societe/list.php?search_nom=aaa")).not.toContain("aaa");
  });

  it("leaves a URL with no query string alone", () => {
    expect(redactUrl("http://h/societe/list.php")).toBe("http://h/societe/list.php");
  });

  it("drops the fragment, which is client-side and carries no schema", () => {
    expect(redactUrl("http://h/x.php?a=1#tab-3")).not.toContain("tab-3");
  });

  it("redacts conservatively when the string will not parse as a URL", () => {
    // An unparseable string is not a proven-safe one.
    expect(redactUrl("/societe/card.php?socid=32")).toBe(`/societe/card.php?socid=${REDACTED_PARAM}`);
  });
});

describe("a DOM snapshot is scrubbed of session secrets before it is written", () => {
  it("removes the anti-CSRF token Dolibarr embeds in every form", () => {
    // A raw page.content() wrote a LIVE token into committed evidence. Same
    // class as the DOLSESSID hash in a test fixture: a secret that did not look
    // like one because of where it was sitting.
    const html = '<form><input type="hidden" name="token" value="317af13e719b51d5429605bcb3fb43bf" style=""></form>';
    const out = scrubSecrets(html);
    expect(out).not.toContain("317af13e");
    expect(out).toContain("[redacted-token]");
    // Structure survives — that is what the snapshot exists to show.
    expect(out).toContain('name="token"');
    expect(out).toContain("<form>");
  });

  it("handles the reverse attribute order, which is equally valid HTML", () => {
    expect(scrubSecrets('<input value="deadbeefcafe" name="csrf">')).not.toContain("deadbeefcafe");
  });

  it("removes a token pasted into a URL in the markup", () => {
    expect(scrubSecrets('<a href="/x.php?id=3&token=abc123def">go</a>')).not.toContain("abc123def");
  });

  it("leaves ordinary content alone — it is a diagnostic, not a redacted document", () => {
    const html = '<td>Customer Code</td><td>CU2212-00025</td>';
    expect(scrubSecrets(html)).toBe(html);
  });
});
