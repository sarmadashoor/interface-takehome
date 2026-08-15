/**
 * App profile — watchers that belong to the PRODUCT, not to any capability.
 *
 * Session expiry, the login page, permission denied, a transient 5xx, and the
 * empty-result state are identical across every capability of a vendor product
 * and across every tenant running it. Discovering them per-capability is wasted
 * work AND inconsistent: two capabilities discovered on different days end up
 * with differently-worded detectors for the same condition, and a fix to one
 * does not reach the other.
 *
 * So the compiler INJECTS these into every artifact it emits. `Capability.watchers`
 * is unchanged — the injected watchers are ordinary watchers by the time an
 * artifact exists, and replay cannot tell them apart. That keeps this a compiler
 * concern with no schema change.
 *
 * NOT a first-class schema reference (a `profileRef` on Capability, resolved at
 * replay time) — deliberately deferred to v2; see NOTES.md.
 */
import type { OutcomeSpec, Watcher } from "./schema";

export interface AppProfile {
  schema: "app-profile/v1";
  product: string;
  versionObserved: string;
  /** Product-level conditions, injected into every capability of this product. */
  watchers: Watcher[];
  /**
   * Descriptions for the outcome codes those watchers emit. Because the watchers
   * are injected unconditionally, every code they can emit MUST end up declared
   * in the capability's contract — otherwise the artifact ships a watcher that
   * produces an outcome the caller was never told to handle, which integrity.ts
   * correctly rejects as UNDECLARED_OUTCOME. Authoring the descriptions once at
   * product level is the whole point of the profile.
   */
  outcomes: OutcomeSpec[];
}
