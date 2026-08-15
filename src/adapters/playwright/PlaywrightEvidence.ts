/**
 * Filesystem + Playwright implementation of the Evidence port.
 *
 * `record()` appends redacted structured events; `captureDiagnostics()` produces
 * the richer signal a human needs when a run fails — a screenshot and a DOM
 * snapshot.
 *
 * WHY THE PORT NEEDED A SECOND METHOD. `capture(runId, blob)` takes BYTES, and
 * the domain cannot produce bytes: it has no browser and no screen. So the one
 * method that existed for exactly this purpose could never be called by the only
 * layer that knows *when* to call it, and in practice it had zero callers for
 * the entire life of the project. `captureDiagnostics` splits the decision from
 * the capability: the domain decides WHEN (failure and escalation), this adapter
 * decides WHAT it can produce.
 *
 * REDACTION. A screenshot is unredactable (spike-handoff §7) — you cannot
 * allowlist pixels. Two consequences, both deliberate:
 *
 *   1. Diagnostics are captured ONLY on failure and escalation. A standing
 *      screenshot of every successful run would be a standing disclosure of
 *      whatever records that run touched, for evidence nobody reads.
 *   2. The DOM snapshot keeps its CONTENT but is scrubbed of session secrets
 *      (see scrubSecrets). A DOM with its values removed cannot answer the
 *      question it exists to answer — "what was actually on the page when this
 *      failed" — so it is not passed through redaction.ts and it remains
 *      SENSITIVE OUTPUT. `diagnostics.json` says so beside every capture.
 */
import { mkdirSync, appendFileSync, writeFileSync } from "node:fs";
import type { Page } from "playwright";
import type { Evidence, EvidenceBlob, EvidenceEvent } from "../../domain/ports";
import type { EvidenceRef } from "../../domain/schema";

export interface PlaywrightEvidenceOptions {
  /** Directory root; each run gets `<root>/<runId>/`. */
  root: string;
  page: Page;
  /** Injected so the adapter owns no clock either. */
  now: () => string;
}

export class PlaywrightEvidence implements Evidence {
  readonly captured: EvidenceRef[] = [];
  #blobSeq = 0;

  constructor(private readonly opts: PlaywrightEvidenceOptions) {}

  #dir(runId: string): string {
    const dir = `${this.opts.root}/${runId}`;
    mkdirSync(dir, { recursive: true });
    return dir;
  }

  async record(runId: string, event: EvidenceEvent): Promise<void> {
    // JSONL, appended: a run that crashes still leaves everything up to the
    // crash on disk. A JSON array would need closing to be readable.
    appendFileSync(`${this.#dir(runId)}/events.jsonl`, JSON.stringify(event) + "\n");
  }

  async capture(runId: string, blob: EvidenceBlob): Promise<EvidenceRef> {
    const ext = blob.contentType.split("/")[1] ?? "bin";
    const name = `blob-${++this.#blobSeq}.${ext}`;
    writeFileSync(`${this.#dir(runId)}/${name}`, blob.bytes);
    const ref: EvidenceRef = { runId, path: `${runId}/${name}` };
    this.captured.push(ref);
    return ref;
  }

  async captureDiagnostics(runId: string, reason: string): Promise<EvidenceRef[]> {
    const dir = this.#dir(runId);
    const refs: EvidenceRef[] = [];

    // Each capture is attempted independently: a page that is mid-navigation
    // can refuse a screenshot and still yield HTML, and half a diagnostic is
    // considerably better than none at the moment something has gone wrong.
    try {
      const png = await this.opts.page.screenshot({ fullPage: true });
      refs.push(await this.capture(runId, { contentType: "image/png", bytes: png }));
    } catch (e) {
      appendFileSync(`${dir}/diagnostics-errors.txt`, `screenshot failed: ${String(e).slice(0, 200)}\n`);
    }

    try {
      const html = scrubSecrets(await this.opts.page.content());
      refs.push(
        await this.capture(runId, { contentType: "text/html", bytes: new TextEncoder().encode(html) }),
      );
    } catch (e) {
      appendFileSync(`${dir}/diagnostics-errors.txt`, `dom snapshot failed: ${String(e).slice(0, 200)}\n`);
    }

    writeFileSync(
      `${dir}/diagnostics.json`,
      JSON.stringify(
        {
          at: this.opts.now(),
          reason,
          url: this.opts.page.url(),
          captured: refs.map((r) => r.path),
          warning:
            "SENSITIVE. The screenshot is unredacted (pixels cannot be filtered) and the DOM snapshot keeps " +
            "page content; only known session secrets (anti-CSRF tokens) are scrubbed from it. Captured only " +
            "on failure or escalation — see the adapter header.",
        },
        null,
        2,
      ),
    );
    return refs;
  }
}

/**
 * Strip session-bound secrets from a DOM snapshot before it is written.
 *
 * Found by the pre-commit credential sweep: Dolibarr embeds its anti-CSRF token
 * as `<input name="token" value="317af13e...">` on every form, so a raw
 * `page.content()` writes a live session credential into evidence — and this
 * evidence is meant to be committed and shared. That is the same class of
 * mistake as the `DOLSESSID_<hash>` cookie name in a test fixture: a secret that
 * did not look like one because of where it was sitting.
 *
 * DENYLIST, KNOWINGLY. Everywhere else in this project redaction is an
 * allowlist, because a denylist misses what it has not met. A DOM snapshot
 * cannot be allowlisted — the whole point is to preserve what was on the page,
 * and an allowlisted DOM would answer no question worth asking. So the honest
 * position is: this scrub removes the credential classes we know Dolibarr emits,
 * and the snapshot remains SENSITIVE OUTPUT. `diagnostics.json` says so beside
 * every capture, and it is captured only on failure or escalation.
 */
export function scrubSecrets(html: string): string {
  const REDACTED = "[redacted-token]";
  return (
    html
      // <input name="token" value="..."> and any csrf-ish sibling spelling.
      .replace(
        /(name=["'](?:token|csrf|_csrf|csrf_token|authenticity_token)["'][^>]*?value=["'])[^"']*(["'])/gi,
        `$1${REDACTED}$2`,
      )
      // ...and the reverse attribute order, which is just as valid HTML.
      .replace(
        /(value=["'])[^"']*(["'][^>]*?name=["'](?:token|csrf|_csrf|csrf_token|authenticity_token)["'])/gi,
        `$1${REDACTED}$2`,
      )
      // A token pasted into a URL inside the markup.
      .replace(/([?&](?:token|csrf)=)[^"'&\s]+/gi, `$1${REDACTED}`)
      // SESSION COOKIE NAMES. spike-handoff §7 is the whole reason this line
      // exists: Dolibarr's session cookie is named
      // `DOLSESSID_<40-hex per-install hash>`, and the application renders that
      // NAME into the page. So "we only log names, never values" leaks an
      // install fingerprint — and it leaked again here, into a DOM snapshot,
      // two passes after the lesson was written down. The name IS the secret.
      .replace(/\b(DOLSESSID|PHPSESSID|JSESSIONID|ASPSESSIONID[A-Z]*)_?[A-Za-z0-9]{8,}\b/g, `$1_${REDACTED}`)
  );
}
