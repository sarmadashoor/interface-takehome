/**
 * Operator adapter: file-based control transfer.
 *
 * The brief permits a mocked operator UI. This is the mock — a directory of
 * files a human (or a script standing in for one) reads and writes. **What is
 * real is the control-transfer model**: the ownership state machine, the
 * explicit-signal-only handback, the idle backstop that never auto-resumes, and
 * the human-action record.
 *
 * WHY A SENTINEL FILE. spike-handoff §4 chose it over a port or stdin and the
 * reasons hold here: it needs no server lifecycle, survives either side
 * restarting, is trivially inspectable and fakeable by hand, leaves a
 * timestamped artifact for free, and — the deciding factor — it is
 * OUT-OF-BAND. A file cannot be disturbed by anything the human does in the
 * browser. Measured handback latency in the spike was 182ms on a 250ms poll,
 * which is comfortably inside human reaction time; there is no reason to reach
 * for a socket.
 *
 * WHY "DONE" AND "IDLE" ARE TRACKED SEPARATELY. Also spike-handoff §4, and it
 * is the subtlest rule here. The sentinel says *"I am finished"*; the capture
 * stream's last-activity timestamp says *"nothing is happening"*. Neither
 * implies the other — a human reading a long page is idle and not done, a human
 * who closes their laptop is done and never signals. So idleness is recorded
 * and used only as a TIMEOUT BACKSTOP that surfaces as a timeout. There is no
 * path in this file, and no edge in the ownership machine, from HUMAN_IDLE
 * straight back to AUTOMATION.
 */
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync, appendFileSync } from "node:fs";
import type { HumanAction, InterventionContext, Operator } from "../../domain/ports";
import { OwnershipMachine, type OwnershipState } from "../../domain/ownership";
import { redactUrl } from "../../domain/redaction";

export interface FileOperatorOptions {
  /** Directory the human reads and writes. */
  dir: string;
  now: () => string;
  /** Poll interval for the handback sentinel. 250ms in the spike. */
  pollMs?: number;
  /**
   * Give up waiting after this long. Surfaced as a TIMEOUT — never as consent.
   * A human who never signals is not a human who said yes.
   */
  handbackTimeoutMs?: number;
  /** Idle threshold before the machine is told the human went quiet. */
  idleMs?: number;
  onLog?: (line: string) => void;
}

export class FileOperator implements Operator {
  readonly machine = new OwnershipMachine();
  readonly interventions: InterventionContext[] = [];
  #seq = 0;
  /** Human actions observed since the last intervention was raised. */
  #actions: HumanAction[] = [];
  #lastActivityAt = 0;

  constructor(private readonly opts: FileOperatorOptions) {
    mkdirSync(opts.dir, { recursive: true });

    // CLEAR THE PREVIOUS RUN'S CONTROL STATE, at construction — i.e. when a run
    // starts, before any intervention exists.
    //
    // Found by a cold-container test running the README top to bottom. The
    // ESCALATED example leaves `intervention.json` on disk; the handoff example
    // then starts `tools/human.ts`, which polls that path every 250ms and takes
    // the first file it sees. It read the PREVIOUS run's intervention and
    // attached to a browser that no longer existed —
    // `connectOverCDP: connect ECONNREFUSED 127.0.0.1:9222` — and the handoff
    // that the README documents as SUCCESS came back ESCALATED.
    //
    // A leftover `handback.signal` is worse than merely stale: it is consumed
    // instantly, so the run resumes having observed zero human actions while
    // reporting a handback. Silent, and indistinguishable from a real one.
    //
    // Cleared HERE rather than in `raiseIntervention` because the stale file has
    // to be gone before the human can ever observe it, and rather than in
    // `human.ts` because the run owns this directory — a reader should not have
    // to know to tidy up between commands, and reordering the README would only
    // hide the problem until someone ran a step twice.
    for (const stale of [`${opts.dir}/intervention.json`, `${opts.dir}/handback.signal`]) {
      if (existsSync(stale)) {
        rmSync(stale, { force: true });
        this.#log(`cleared stale ${stale.split("/").pop()} from a previous run`);
      }
    }
  }

  ownership = (): OwnershipState => this.machine.state;

  /**
   * Fed from `PlaywrightSurface.onHumanAction`, which is installed via
   * `addInitScript` + `exposeBinding` at CONTEXT creation — the only capture
   * mechanism that survives the human navigating (spike-handoff §3, where a
   * `page.evaluate`-installed listener demonstrably died).
   *
   * Doubles as the activity clock: this is the only signal that distinguishes
   * "working" from "idle".
   */
  observeHumanAction = (raw: HumanAction): void => {
    // A HumanAction carries the URL the human was on, and a URL's query VALUES
    // are content — `?socid=32` is a primary key. Same rule as the transcript
    // (NOTES.md §11.2.1); it had simply never been applied on this path because
    // this path did not exist until now.
    const action: HumanAction = raw.url === undefined ? raw : { ...raw, url: redactUrl(raw.url) };
    this.#actions.push(action);
    this.#lastActivityAt = Date.now();
    if (this.machine.state === "HUMAN_IDLE") {
      this.machine.apply({ type: "HUMAN_RESUMED_ACTIVITY" });
      this.#log(`human resumed activity -> ${this.machine.state}`);
    }
    // FIELD IDENTIFIERS ONLY. HumanAction has nowhere to put a value by
    // construction, because keystrokes ARE the value.
    appendFileSync(`${this.opts.dir}/human-actions.jsonl`, JSON.stringify(action) + "\n");
  };

  async raiseIntervention(ctx: InterventionContext): Promise<{ interventionId: string }> {
    const interventionId = `int-${++this.#seq}`;
    this.interventions.push(ctx);
    this.#actions = [];
    this.#lastActivityAt = Date.now();

    // Everything the human needs, in one file they can open.
    writeFileSync(
      `${this.opts.dir}/intervention.json`,
      JSON.stringify({ interventionId, ...ctx, raisedAt: this.opts.now() }, null, 2),
    );
    rmSync(this.#signalPath, { force: true });

    // CEDE. The machine refuses illegal transitions, so this is the single
    // point at which ownership actually changes hands.
    this.machine.apply({ type: "CEDE_TO_HUMAN", reason: ctx.reason });
    this.#log(`intervention ${interventionId} raised at step ${ctx.step}: ${ctx.reason}`);
    this.#log(`ownership -> ${this.machine.state}. Waiting for ${this.#signalPath}`);
    return { interventionId };
  }

  async awaitHandback(interventionId: string): Promise<{ acceptedAt: string; humanActions: HumanAction[] }> {
    const poll = this.opts.pollMs ?? 250;
    const timeout = this.opts.handbackTimeoutMs ?? 120_000;
    const idleMs = this.opts.idleMs ?? 5_000;
    const startedAt = Date.now();

    for (;;) {
      if (existsSync(this.#signalPath)) {
        // EXPLICIT signal. This is the only thing that resolves this loop.
        this.machine.apply({ type: "HUMAN_SIGNALLED_DONE" });
        this.machine.apply({ type: "ACCEPT_HANDBACK" });
        const acceptedAt = this.opts.now();
        rmSync(this.#signalPath, { force: true });
        this.#log(
          `handback signalled after ${Date.now() - startedAt}ms; ownership -> ${this.machine.state}; ` +
            `${this.#actions.length} human action(s) observed`,
        );
        return { acceptedAt, humanActions: [...this.#actions] };
      }

      // Idle is TRACKED, and deliberately does nothing but change the label.
      // There is no edge from HUMAN_IDLE to AUTOMATION anywhere in this system.
      if (this.machine.state === "HUMAN_ACTIVE" && Date.now() - this.#lastActivityAt > idleMs) {
        this.machine.apply({ type: "HUMAN_WENT_IDLE" });
        this.#log(`no human activity for ${idleMs}ms -> ${this.machine.state} (NOT a handback)`);
      }

      if (Date.now() - startedAt > timeout) {
        // A timeout is reported as a timeout. Resuming here would be inventing
        // consent from silence.
        throw new Error(
          `no handback signal for intervention ${interventionId} after ${timeout}ms ` +
            `(ownership is ${this.machine.state}; idleness is not consent to resume)`,
        );
      }

      await new Promise((r) => setTimeout(r, poll));
    }
  }

  async recordHumanActions(interventionId: string, actions: HumanAction[]): Promise<void> {
    writeFileSync(
      `${this.opts.dir}/handback-${interventionId}.json`,
      JSON.stringify(
        {
          interventionId,
          at: this.opts.now(),
          count: actions.length,
          // Descriptors and field names only. Asserted by a test, because this
          // is the file most likely to grow a "just for debugging" value field.
          actions,
        },
        null,
        2,
      ),
    );
  }

  get #signalPath(): string {
    return `${this.opts.dir}/handback.signal`;
  }

  #log(line: string): void {
    const stamped = `[${this.opts.now()}] ${line}`;
    // `.txt`, not `.log`: `*.log` is gitignored, and this file is EVIDENCE —
    // it is the operator-side record of a control transfer.
    appendFileSync(`${this.opts.dir}/operator-timeline.txt`, stamped + "\n");
    this.opts.onLog?.(line);
  }
}

/** Read the intervention a human is being asked to act on. Used by tools/human.ts. */
export function readIntervention(
  dir: string,
): (InterventionContext & { interventionId: string; raisedAt?: string }) | undefined {
  const path = `${dir}/intervention.json`;
  if (!existsSync(path)) return undefined;
  return JSON.parse(readFileSync(path, "utf8"));
}

/** The human says "I am done". Out-of-band by design — nothing the human does
 *  in the browser can produce or destroy this file by accident. */
export function signalHandback(dir: string): void {
  writeFileSync(`${dir}/handback.signal`, new Date().toISOString());
}
