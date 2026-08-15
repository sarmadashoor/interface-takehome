/**
 * FAULT PROXY — a Surface decorator that injects a real fault mid-run.
 *
 * A DECORATOR, not a flag in the executor, and that is the whole design. The
 * domain must not know faults can be injected: the moment the replay loop has a
 * branch for "are we testing?", the thing under test is no longer the thing that
 * ships. Everything downstream of this class sees an ordinary `Surface` that
 * happens to be talking to an application whose session has lapsed.
 *
 * WHY SESSION EXPIRY IS THE RIGHT FAULT TO DEMONSTRATE HANDOFF WITH. Most
 * failures a replay hits are things a human at a browser cannot fix — a changed
 * selector, a renamed field, a drifted layout. Escalating those wastes an
 * operator's time, which is why `no_candidates_matched` is classified as drift
 * and FAILS rather than escalating (NOTES.md §2). Session expiry is the
 * opposite and is nearly unique in that respect: **a human can fix it in
 * seconds, on the same session, by logging in.** It is the condition the whole
 * handoff mechanism exists to serve, so demonstrating with anything else would
 * be contriving a scenario to fit the machinery.
 *
 * The expiry is real, not simulated: the session cookie is deleted from the
 * browser context. Dolibarr's next response is the login form, which is exactly
 * what a lapsed session produces in production — and which the app profile's
 * `session_expired` watcher detects by the presence of `#username`, NOT by URL,
 * because Dolibarr does not change the URL when a session lapses.
 */
import type { BrowserContext } from "playwright";
import type {
  ActionResult,
  Observation,
  Surface,
  SurfaceAction,
  SurfaceProfile,
  WaitCondition,
} from "../../domain/ports";

export type FaultKind = "session-expiry";

export interface ArmedFault {
  kind: FaultKind;
  /**
   * Fire when the surface is asked to act for the Nth time (1-based).
   *
   * Counted on ACTIONS rather than perceives because perceive counts vary with
   * retries and watcher evaluation, which would make the fault land somewhere
   * different on every run.
   */
  beforeAction: number;
}

export class FaultProxySurface implements Surface {
  #actions = 0;
  #fired = false;

  constructor(
    private readonly inner: Surface,
    private readonly context: BrowserContext,
    private readonly fault: ArmedFault,
    private readonly onFire: (note: string) => void,
  ) {}

  get profile(): SurfaceProfile {
    return this.inner.profile;
  }

  get fired(): boolean {
    return this.#fired;
  }

  async perceive(): Promise<Observation> {
    return this.inner.perceive();
  }

  async act(action: SurfaceAction): Promise<ActionResult> {
    this.#actions += 1;
    if (!this.#fired && this.#actions >= this.fault.beforeAction) {
      await this.#fire();
    }
    return this.inner.act(action);
  }

  async waitFor(condition: WaitCondition): Promise<ActionResult> {
    return this.inner.waitFor(condition);
  }

  async #fire(): Promise<void> {
    this.#fired = true;
    // Drop the session cookies, keep everything else. Deleting all cookies
    // would also clear preferences and language, which is a bigger fault than
    // the one being modelled.
    const cookies = await this.context.cookies();
    const keep = cookies.filter((c) => !c.name.startsWith("DOLSESSID"));
    await this.context.clearCookies();
    if (keep.length > 0) await this.context.addCookies(keep);
    // COOKIE NAMES ARE NOT LOGGED. Dolibarr's is DOLSESSID_<per-install hash>,
    // so the name itself fingerprints the install — spike-handoff §7, the one
    // redaction miss that spike actually made.
    this.onFire(
      `fault injected before action ${this.#actions}: session cookie dropped ` +
        `(${cookies.length - keep.length} removed). The application's next response is the login form.`,
    );
  }
}
