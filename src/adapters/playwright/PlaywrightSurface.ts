/**
 * Playwright implementation of the Surface port.
 *
 * The ONLY place in the repo permitted to import playwright — enforced by
 * .dependency-cruiser.cjs, which forbids src/domain from reaching any npm
 * package except zod.
 *
 * Perception principle: the adapter REPORTS, the resolver SCORES. perceive()
 * emits every SignalValue family it can obtain for an element, not just the one
 * it thinks is best. It attaches no id, confidence or stability — those are
 * compiler judgements and SignalValue has nowhere to put them.
 */
import type { Browser, BrowserContext, CDPSession, Page } from "playwright";
import type {
  ActionResult,
  HumanAction,
  Observation,
  ObservedElement,
  Surface,
  SurfaceAction,
  SurfaceProfile,
  WaitCondition,
} from "../../domain/ports";
import type { SignalFamily, SignalValue } from "../../domain/schema";
import { DOLIBARR_PROFILE } from "./weights";
import { CAPTURE_BINDING, CAPTURE_SCRIPT } from "./capture";
import { perceiveScript, type PerceiveResult } from "./perceive-script";
import { CHROME_REGIONS, perceptionReport, rankByActionability } from "./rank";

/** Elements an artifact might plausibly target. Interactive controls, anything
 *  the server gave an id (extract targets are usually spans/divs), and table
 *  rows (count assertions address rows, which carry no id of their own). */
const ADDRESSABLE =
  // 'body' is included so a bare gateway/5xx error page — which renders no
  // Dolibarr chrome and no id-bearing elements — is still perceivable at all.
  'body,a[href],button,input,select,textarea,[role],[onclick],tr,td,[id]';

const HANDLE_ATTR = "data-ph";

export interface PlaywrightSurfaceOptions {
  /** Base URL is CONFIG, never baked into an artifact (AppIdentity.entryPath
   *  is relative). */
  baseUrl: string;
  defaultTimeoutMs?: number;
  /**
   * ABLATION. Families to zero out in this adapter's declared weights.
   *
   * Exists to answer the sharpest critique of the whole design: Dolibarr gives
   * most interactive elements a hand-written server-rendered id, so the scored
   * multi-signal resolver may be resolving nearly everything on tier one while
   * the fallback tiers never carry a flow. Zeroing `dom_id` and `dom_name`
   * forces the question.
   *
   * Zeroing the WEIGHT rather than dropping the signal is deliberate: it is the
   * adapter's declared weighting that a different surface would change, so this
   * ablates exactly the term the heterogeneity argument claims is adapter-local.
   */
  ablateFamilies?: SignalFamily[];
  /** Receives human actions captured during a handoff window. */
  onHumanAction?: (action: HumanAction) => void;
}

export class PlaywrightSurface implements Surface {
  /** The profile's `origin` is overridden from the configured baseUrl, so the
   *  allowlist check asks about the host this surface actually reaches rather
   *  than the one the profile shipped with. */
  readonly profile: SurfaceProfile;

  #generation = 0;
  #cdp: CDPSession | undefined;

  private constructor(
    readonly page: Page,
    private readonly opts: PlaywrightSurfaceOptions,
  ) {
    const familyWeights = { ...DOLIBARR_PROFILE.familyWeights };
    for (const f of opts.ablateFamilies ?? []) familyWeights[f] = 0;
    this.profile = {
      ...DOLIBARR_PROFILE,
      origin: new URL(opts.baseUrl).origin,
      familyWeights,
    };
  }

  /**
   * Creates the context AND installs capture in one step, because the two
   * cannot be separated: addInitScript and exposeBinding must be registered
   * before any document loads or the listeners will not survive the human's
   * first navigation (spike-handoff §3). There is deliberately no way to build
   * a PlaywrightSurface with capture missing.
   */
  static async create(
    browser: Browser,
    opts: PlaywrightSurfaceOptions,
  ): Promise<{ surface: PlaywrightSurface; context: BrowserContext }> {
    const context = await browser.newContext({ viewport: { width: 1600, height: 1200 } });

    await context.exposeBinding(CAPTURE_BINDING, (_src, json: string) => {
      if (!opts.onHumanAction) return;
      try {
        const rec = JSON.parse(json) as {
          kind: HumanAction["kind"];
          at: string;
          url?: string;
          target?: { name?: string; path?: string; label?: string; text?: string };
        };
        const action: HumanAction = { at: rec.at, kind: rec.kind };
        if (rec.url !== undefined) action.url = rec.url;
        // FIELD IDENTIFIERS ONLY — never a value.
        if (rec.target?.name !== undefined) action.fieldName = rec.target.name;
        // `label` IS NOT USED, and used to be the FIRST choice here.
        //
        // capture.ts's labelFor() falls back to the enclosing row's first cell
        // when there is no label[for] and no aria-label — and on a list row that
        // first cell is the record. redaction.ts names this exact hazard where
        // the evidence EVENT is built ("deliberately not descriptors: a
        // descriptor falls back to the element's own text, and on a list row
        // that text is the record"); the event obeyed it and this mapping, which
        // feeds the human-actions FILE, did not.
        //
        // Latent rather than realised — every descriptor in the committed
        // evidence is a CSS path, an element id, or a button label — but the
        // preference order was one list-row click away from writing a customer
        // name to disk. `text` is kept: it is only ever read for <a>, <button>
        // and submit inputs, where it is the control's caption and is schema.
        const descriptor = rec.target?.text ?? rec.target?.path;
        if (descriptor !== undefined) action.descriptor = descriptor;
        opts.onHumanAction(action);
      } catch {
        /* a malformed capture record must never break the run */
      }
    });
    await context.addInitScript(CAPTURE_SCRIPT);

    const page = await context.newPage();
    page.setDefaultTimeout(opts.defaultTimeoutMs ?? 10_000);
    const surface = new PlaywrightSurface(page, opts);
    return { surface, context };
  }

  /* ---------------------------------------------------------------- */
  /* perceive                                                          */
  /* ---------------------------------------------------------------- */

  async perceive(): Promise<Observation> {
    const gen = ++this.#generation;

    // 1. DOM-side facts, tagged with a handle we can address later. Chrome is
    //    excluded here, inside the page, because "is this element inside a nav
    //    region" is a DOM question. Passed as a source STRING — see
    //    perceive-script.ts for why.
    const raw = (await this.page.evaluate(
      perceiveScript(ADDRESSABLE, CHROME_REGIONS, HANDLE_ATTR, gen),
    )) as PerceiveResult;

    // 2. Rank what survived by likely actionability. This does not truncate —
    //    it decides what the FIRST N are for whoever has to truncate. See
    //    rank.ts: perception is a summarisation problem, not a dump.
    const facts = rankByActionability(raw.facts);
    const perception = perceptionReport(raw.addressable, facts);

    // 3. Accessibility role + name, from the real Chromium AX tree. Deliberately
    //    NOT approximated in JS: spike-ax's whole finding is about what the real
    //    tree does (PUA glyph names, value-derived combobox names), and a
    //    hand-rolled name computation would flatter it.
    const axByHandle = await this.#axRoleNames();

    const elements: ObservedElement[] = facts.map((f) => {
      const signals: SignalValue[] = [];
      // Emit EVERY family obtainable for this element.
      if (f.domId) signals.push({ family: "dom_id", value: f.domId });
      if (f.domName) signals.push({ family: "dom_name", value: f.domName });
      const ax = axByHandle.get(f.handle);
      if (ax && ax.name) signals.push({ family: "ax_role_name", role: ax.role, name: ax.name });
      if (f.labelText) signals.push({ family: "label_proximity", labelText: f.labelText });
      if (f.path) signals.push({ family: "structural_path", path: f.path });
      if (f.x !== null && f.y !== null) signals.push({ family: "coordinates", x: f.x, y: f.y });

      const el: ObservedElement = { handle: f.handle, signals };
      if (f.text) el.text = f.text;
      return el;
    });

    return {
      url: this.page.url(),
      title: await this.page.title(),
      elements,
      capturedAt: new Date().toISOString(),
      perception,
    };
  }

  /** Map our handle attribute -> {role, name} from Accessibility.getFullAXTree. */
  async #axRoleNames(): Promise<Map<string, { role: string; name: string }>> {
    const map = new Map<string, { role: string; name: string }>();
    try {
      const cdp = await this.#session();
      const { nodes } = (await cdp.send("Accessibility.getFullAXTree")) as {
        nodes: {
          ignored?: boolean;
          backendDOMNodeId?: number;
          role?: { value?: string };
          name?: { value?: string };
        }[];
      };
      const axByBackend = new Map<number, { role: string; name: string }>();
      for (const n of nodes) {
        if (n.backendDOMNodeId === undefined) continue;
        axByBackend.set(n.backendDOMNodeId, {
          role: n.role?.value ?? "",
          name: (n.name?.value ?? "").replace(/\s+/g, " ").trim(),
        });
      }

      // One DOM.getDocument gives every node with its backendNodeId AND
      // attributes, so the handle -> backendNodeId join needs no per-node calls.
      const doc = (await cdp.send("DOM.getDocument", { depth: -1, pierce: true })) as {
        root: unknown;
      };
      const walk = (node: unknown): void => {
        const n = node as {
          backendNodeId?: number;
          attributes?: string[];
          children?: unknown[];
          contentDocument?: unknown;
          shadowRoots?: unknown[];
        };
        const attrs = n.attributes;
        if (attrs && n.backendNodeId !== undefined) {
          for (let i = 0; i < attrs.length; i += 2) {
            if (attrs[i] === HANDLE_ATTR) {
              const ax = axByBackend.get(n.backendNodeId);
              if (ax) map.set(attrs[i + 1]!, ax);
              break;
            }
          }
        }
        n.children?.forEach(walk);
        n.shadowRoots?.forEach(walk);
        if (n.contentDocument) walk(n.contentDocument);
      };
      walk(doc.root);
    } catch {
      // AX unavailable is a degraded observation, not a crash: the resolver
      // simply sees no ax_role_name signals and scores on the other families.
    }
    return map;
  }

  async #session(): Promise<CDPSession> {
    if (!this.#cdp) {
      this.#cdp = await this.page.context().newCDPSession(this.page);
      await this.#cdp.send("Accessibility.enable");
      await this.#cdp.send("DOM.enable");
    }
    return this.#cdp;
  }

  /* ---------------------------------------------------------------- */
  /* act                                                               */
  /* ---------------------------------------------------------------- */

  async act(action: SurfaceAction): Promise<ActionResult> {
    try {
      switch (action.kind) {
        case "navigate": {
          const url = new URL(action.path, this.opts.baseUrl).toString();
          const res = await this.page.goto(url, { waitUntil: "domcontentloaded" });
          const status = res?.status() ?? 0;
          if (status >= 500) {
            return { ok: false, reason: `HTTP ${status}`, retryable: true };
          }
          return { ok: true };
        }
        case "click": {
          await this.#locator(action.handle).click();
          return { ok: true };
        }
        case "fill": {
          await this.#locator(action.handle).fill(String(action.value));
          return { ok: true };
        }
        case "select":
          return await this.#select(action.handle, String(action.value));
        case "read": {
          const loc = this.#locator(action.handle);
          const tag = (await loc.evaluate((e) => e.tagName.toLowerCase())) as string;
          const value =
            tag === "input" || tag === "select" || tag === "textarea"
              ? await loc.inputValue()
              : ((await loc.innerText()) ?? "");
          return { ok: true, value };
        }
        case "waitFor": {
          const cond: WaitCondition = { timeoutMs: this.opts.defaultTimeoutMs ?? 10_000, settle: "load" };
          if (action.handle !== undefined) {
            return this.waitFor({ ...cond, settle: "element", handle: action.handle });
          }
          return this.waitFor(cond);
        }
      }
    } catch (e) {
      const reason = String((e as Error).message ?? e).split("\n")[0]!.slice(0, 200);
      // A timeout is worth another attempt; a strict-mode violation is not.
      const retryable = /Timeout|net::|ERR_/i.test(reason) && !/strict mode/i.test(reason);
      return { ok: false, reason, retryable };
    }
  }

  /**
   * Dolibarr wraps most selects in select2, which hides the native <select>
   * behind a 1px shim (spike-ax §4.3). `force` targets the real control rather
   * than driving the widget, which keeps this deterministic.
   */
  async #select(handle: string, value: string): Promise<ActionResult> {
    const loc = this.#locator(handle);
    const tag = (await loc.evaluate((e) => e.tagName.toLowerCase())) as string;
    if (tag !== "select") {
      await loc.fill(value);
      return { ok: true };
    }
    for (const by of [{ label: value }, { value }] as const) {
      try {
        await loc.selectOption(by, { force: true });
        return { ok: true };
      } catch {
        /* try the next addressing mode */
      }
    }
    // ERP option labels are decorated: Dolibarr renders a third party as
    // "aaa (Customer, Prospect)", so an exact label match never lands. Fall back
    // to the first option whose label STARTS WITH the requested value, and
    // select it by its value attribute.
    const optionValue = await loc.evaluate((el, wanted) => {
      const sel = el as unknown as { options?: ArrayLike<{ text: string; value: string }> };
      const opts = Array.from(sel.options ?? []);
      const hit = opts.find((o) => o.text.trim().toLowerCase().startsWith(String(wanted).toLowerCase()));
      return hit ? hit.value : null;
    }, value);
    if (optionValue !== null) {
      await loc.selectOption({ value: optionValue }, { force: true });
      return { ok: true };
    }
    return { ok: false, reason: `no option matching "${value}"`, retryable: false };
  }

  /* ---------------------------------------------------------------- */
  /* waitFor — NEVER sleeps; always awaits a condition                 */
  /* ---------------------------------------------------------------- */

  async waitFor(condition: WaitCondition): Promise<ActionResult> {
    try {
      switch (condition.settle) {
        case "load":
          await this.page.waitForLoadState("load", { timeout: condition.timeoutMs });
          return { ok: true };
        case "networkidle":
          await this.page.waitForLoadState("networkidle", { timeout: condition.timeoutMs });
          return { ok: true };
        case "element": {
          if (condition.handle === undefined) {
            return { ok: false, reason: "settle:element requires a handle", retryable: false };
          }
          await this.#locator(condition.handle).waitFor({
            state: "visible",
            timeout: condition.timeoutMs,
          });
          return { ok: true };
        }
      }
    } catch (e) {
      return {
        ok: false,
        reason: String((e as Error).message ?? e).split("\n")[0]!.slice(0, 200),
        retryable: true,
      };
    }
  }

  #locator(handle: string) {
    return this.page.locator(`[${HANDLE_ATTR}="${handle}"]`).first();
  }
}
