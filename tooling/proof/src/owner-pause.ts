// The one time `go` stops for the owner: before `giving`, the first of the two journeys that need
// them. It waits for the second parish, which `app-member` needs, and for the two giving parts,
// checking every 15 seconds, for at most 30 minutes. What is still missing then is reported as
// `needs set-up`, never as passed. `rehearse` never comes here.

export const PAUSE_LIMIT_MS = 30 * 60 * 1000;
export const PAUSE_POLL_MS = 15_000;
/** With less than this left, no set-up window is opened: nobody could finish in it. */
const LAST_OPENING_MS = 60_000;

export type MissingPart = "second parish" | "giving set-up" | "Stripe emails off";
export type PaymentsState = "ready" | "Stripe emails off" | "giving set-up";

/** The second parish's slug, which `go` asks the owner to use and then looks for. */
export function secondParishSlug(communitySlug: string): string {
  if (!/^proof-[0-9a-f]{8}$/.test(communitySlug)) {
    throw new Error("the community slug is not a proof-<8 hex digits> slug");
  }
  return `${communitySlug}-two`;
}

export interface OwnerGiving {
  /** Rereads the Giving settings screen. */
  state(): Promise<PaymentsState>;
  /** Presses "Set up payments" and opens Stripe's page where the owner can see it. */
  openSetUp(): Promise<void>;
  /** False once the window is back at the admin, or was closed by the owner or by us. */
  isOpen(): boolean;
  /** Closes the owner's window, if one is still open. */
  end(): Promise<void>;
}

export interface OwnerPauseDeps {
  now(): number;
  sleep(ms: number): Promise<void>;
  /** A line through the output filter. */
  log(line: string): void;
  /**
   * A line to the terminal only, past the filter. The only values it carries are the run's two
   * made-up community slugs, which the filter keeps out of everything else.
   */
  tell(line: string): void;
  /** The run's own community. */
  communitySlug: string;
  /** Absent when the run does not wait for it. */
  secondParish?: { answers(): Promise<boolean> };
  giving?: OwnerGiving;
}

function instructions(deps: OwnerPauseDeps, missing: readonly MissingPart[]): void {
  const own = deps.communitySlug;
  if (missing.includes("second parish")) {
    deps.tell(
      "second parish: in the ops console, open New community, choose the organisation that holds " +
        `${own} under Organisation, give any Community name, enter ${secondParishSlug(own)} as ` +
        "the Community slug, then choose Create community",
    );
  }
  if (missing.includes("giving set-up")) {
    deps.tell(
      "giving set-up: a browser window opens on Stripe's test set-up page. Complete it with " +
        "Stripe's test values. The window closes by itself, and opens again if the set-up is not " +
        "finished.",
    );
  }
  if (missing.includes("Stripe emails off")) {
    deps.tell(
      "Stripe emails off: after the set-up, switch off Stripe's emails to donors for that account " +
        `in Stripe. Then in the ops console, on the community ${own}, choose Confirm Stripe ` +
        "emails are off",
    );
  }
}

/** Waits for the owner. Returns what is still missing, which is nothing if all of it arrived. */
export async function waitForOwner(deps: OwnerPauseDeps): Promise<MissingPart[]> {
  const started = deps.now();
  let parishThere = false;
  let payments: PaymentsState = "giving set-up";
  let opened = false;
  let foundClosed = false;
  let said: string | undefined;
  const check = async (): Promise<MissingPart[]> => {
    const missing: MissingPart[] = [];
    if (deps.secondParish !== undefined) {
      // A check that fails is a part not seen yet: the next one tries again.
      parishThere ||= await deps.secondParish.answers().catch(() => false);
      if (!parishThere) {
        missing.push("second parish");
      }
    }
    if (deps.giving !== undefined) {
      if (payments !== "ready") {
        payments = await deps.giving.state().catch(() => payments);
      }
      // Until Stripe's set-up is done the screen cannot say whether the emails are recorded.
      if (payments === "giving set-up") {
        missing.push("giving set-up", "Stripe emails off");
      } else if (payments === "Stripe emails off") {
        missing.push("Stripe emails off");
      }
    }
    return missing;
  };
  try {
    for (;;) {
      const missing = await check();
      if (missing.length === 0) {
        if (said !== undefined) {
          deps.log("owner: everything is there");
        }
        return [];
      }
      const words = missing.join(", ");
      if (words !== said) {
        deps.log(`waiting for the owner: ${words}`);
        if (said === undefined) {
          instructions(deps, missing);
        }
        said = words;
      }
      const giving = deps.giving;
      if (giving !== undefined && missing.includes("giving set-up")) {
        if (giving.isOpen()) {
          foundClosed = false;
        } else if (opened && !foundClosed) {
          // Stripe's result can reach the admin after the return: read it once more first.
          foundClosed = true;
        } else if (started + PAUSE_LIMIT_MS - deps.now() >= LAST_OPENING_MS) {
          if (opened) {
            deps.log("giving: the set-up is not finished; opening Stripe's page again");
          }
          try {
            await giving.openSetUp();
            opened = true;
            foundClosed = false;
          } catch {
            deps.log("giving: the set-up page could not be opened; trying again");
          }
        }
      }
      const left = started + PAUSE_LIMIT_MS - deps.now();
      if (left <= 0) {
        deps.log(`the owner's 30 minutes are over, needs set-up: ${words}`);
        return missing;
      }
      await deps.sleep(Math.min(PAUSE_POLL_MS, left));
    }
  } finally {
    await deps.giving?.end().catch(() => undefined);
  }
}
