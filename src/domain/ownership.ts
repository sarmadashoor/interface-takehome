/**
 * Session ownership.
 *
 * Empirical basis (spike-handoff §5): nothing in the browser or in Playwright
 * prevents automation from acting while a human holds the session. The probe
 * wrote into a field the human was mid-edit on and Playwright reported SUCCESS
 * in 15ms. The one probe that failed did so from a navigation race, not a
 * guard. `isTrusted` does NOT distinguish automation from a human either —
 * page.fill/page.click produce trusted events indistinguishable from real
 * input, so attribution cannot come from the event.
 *
 * Therefore ownership is modelled explicitly here and asserted at a single
 * chokepoint in the executor. There is no platform support to lean on.
 */

export type OwnershipState =
  | "AUTOMATION"
  | "HUMAN_ACTIVE"
  | "HUMAN_IDLE"
  | "PENDING_HANDBACK";

export type OwnershipEvent =
  /** Automation raises an intervention and steps back. */
  | { type: "CEDE_TO_HUMAN"; reason: string }
  /** Capture stream has seen no human activity for the idle threshold. */
  | { type: "HUMAN_WENT_IDLE" }
  /** Capture stream saw activity again. */
  | { type: "HUMAN_RESUMED_ACTIVITY" }
  /** The human EXPLICITLY signalled they are done (sentinel file, endpoint...). */
  | { type: "HUMAN_SIGNALLED_DONE" }
  /** Automation acknowledges the handback and takes the session back. */
  | { type: "ACCEPT_HANDBACK" };

/**
 * Transition table.
 *
 * THE LOAD-BEARING OMISSION: there is no HUMAN_IDLE -> AUTOMATION edge.
 * Idleness is not consent. A human reading a screen is idle, not done
 * (spike-handoff §4: the sentinel says "I'm done", the activity clock says
 * "nothing is happening", and neither implies the other). The only path back
 * to AUTOMATION runs through an explicit HUMAN_SIGNALLED_DONE.
 */
const TRANSITIONS: Record<OwnershipState, Partial<Record<OwnershipEvent["type"], OwnershipState>>> = {
  AUTOMATION: {
    CEDE_TO_HUMAN: "HUMAN_ACTIVE",
  },
  HUMAN_ACTIVE: {
    HUMAN_WENT_IDLE: "HUMAN_IDLE",
    HUMAN_SIGNALLED_DONE: "PENDING_HANDBACK",
  },
  HUMAN_IDLE: {
    HUMAN_RESUMED_ACTIVITY: "HUMAN_ACTIVE",
    HUMAN_SIGNALLED_DONE: "PENDING_HANDBACK",
    // NOTE: intentionally no ACCEPT_HANDBACK and no edge to AUTOMATION.
  },
  PENDING_HANDBACK: {
    ACCEPT_HANDBACK: "AUTOMATION",
    // A human who changes their mind before automation resumes stays in control.
    HUMAN_RESUMED_ACTIVITY: "HUMAN_ACTIVE",
  },
};

export class IllegalOwnershipTransition extends Error {
  constructor(
    readonly from: OwnershipState,
    readonly event: OwnershipEvent["type"],
  ) {
    super(`illegal ownership transition: ${from} --${event}-->`);
    this.name = "IllegalOwnershipTransition";
  }
}

export function nextState(from: OwnershipState, event: OwnershipEvent): OwnershipState {
  const to = TRANSITIONS[from][event.type];
  if (to === undefined) throw new IllegalOwnershipTransition(from, event.type);
  return to;
}

export function canTransition(from: OwnershipState, eventType: OwnershipEvent["type"]): boolean {
  return TRANSITIONS[from][eventType] !== undefined;
}

/** Automation may act in exactly one state. Everything else is a refusal. */
export function automationMayAct(state: OwnershipState): boolean {
  return state === "AUTOMATION";
}

export type OwnershipRefusal = {
  refused: true;
  state: OwnershipState;
  reason: string;
};

export function checkAutomationMayAct(state: OwnershipState): OwnershipRefusal | undefined {
  if (automationMayAct(state)) return undefined;
  const reason =
    state === "PENDING_HANDBACK"
      ? "human signalled done but handback has not been accepted yet"
      : state === "HUMAN_IDLE"
        ? "human holds the session and is idle; idle is not done"
        : "human holds the session";
  return { refused: true, state, reason };
}

/** Tiny mutable holder. Pure — no timers, no I/O. An adapter drives it. */
export class OwnershipMachine {
  #state: OwnershipState;
  #history: { from: OwnershipState; event: OwnershipEvent["type"]; to: OwnershipState }[] = [];

  constructor(initial: OwnershipState = "AUTOMATION") {
    this.#state = initial;
  }

  get state(): OwnershipState {
    return this.#state;
  }

  get history(): readonly { from: OwnershipState; event: OwnershipEvent["type"]; to: OwnershipState }[] {
    return this.#history;
  }

  apply(event: OwnershipEvent): OwnershipState {
    const from = this.#state;
    const to = nextState(from, event);
    this.#state = to;
    this.#history.push({ from, event: event.type, to });
    return to;
  }
}
