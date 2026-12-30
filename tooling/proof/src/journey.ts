import { randomInt } from "node:crypto";

import type { Page } from "@playwright/test";

import { createCollector, type DiagnosticsCollector } from "./diagnostics.js";
import type { InboxSource } from "./inbox.js";
import type { Limiter } from "./limits.js";
import type { Out } from "./out.js";
import { stagingTarget, type ProofTarget } from "./target.js";
import { checkAxe, checkNoSidewaysScroll, screenOf, type Allow } from "./screens.js";
import type { SecretStore } from "./secrets.js";
import type { TotpSource } from "./totp.js";

export type JourneyRole = "owner" | "staff" | "community_admin" | "org_admin";
export type InviteeRole = Exclude<JourneyRole, "owner">;

/** A journey is data plus a function. The data is checked in tests without a browser. */
export interface Journey {
  name: string;
  /** The spec's order. The owner journey is 1 and invites everyone else. */
  order: number;
  /**
   * A short key for the address and the secret store. Journeys that give the same one share a
   * staff user: the first of them to run accepts the invitation, and the others sign in.
   */
  identity: string;
  role: JourneyRole;
  /** Email-code starts this journey makes. Enforced at run time and by the hourly limiter. */
  emailCodeBudget: number;
  /** Fixed path patterns for expected console errors and failed requests. Never a host. */
  allow: Allow;
  timeLimitMs: number;
  /**
   * The name of a journey whose flow must have finished first (problems it recorded do not count
   * against it; a throw, a time-out or a skip do). If it did not finish, this one is reported as
   * `skipped` with the note "needs <name>" and is not run. With `--only`, the named journey is
   * selected along with this one.
   */
  needs?: string;
  /**
   * True for a journey that needs the run's organisation in `self_serve` billing mode. The runner
   * stops once, before the first such journey, and waits for the owner to confirm that the mode
   * was set. Invitations are writes, so the mode is switched only after they were sent and taken.
   */
  needsSelfServe?: boolean;
  /** Email-code starts, within the budget, that this journey makes for the owner's address. */
  ownerStarts?: number;
  /**
   * What a resume still has to send, when that is not the whole budget to the journey's own
   * address. The resume waits for that much room under the hourly limit.
   */
  resumeStarts?(run: {
    email: string;
    ownerEmail: string;
    store: SecretStore;
  }): { address: string; starts: number }[];
  run(page: Page, ctx: JourneyContext): Promise<void>;
}

export interface Invitee {
  journey: string;
  identity: string;
  email: string;
  role: InviteeRole;
}

/** What every journey in one run shares. Nothing here is saved. */
export interface RunBase {
  runId: string;
  zone: string;
  adminUrl: string;
  ownerEmail: string;
  /**
   * The community the run's owner and invitees belong to, as provision-owner made it. The admin
   * has no way to find it, so each journey types it into the sidebar's community picker.
   */
  communitySlug: string;
  /** The staff users the owner journey invites: one per selected later journey. */
  invitees: readonly Invitee[];
  store: SecretStore;
  inbox: InboxSource;
  /** Where the run is pointed. Absent means staging. */
  target?: ProofTarget;
  totp: TotpSource;
  limiter: Limiter;
  out: Out;
}

export interface JourneyContext extends RunBase {
  /**
   * The run id and three letters that are new for each try of a journey. Rows are named by it,
   * so that a resume never meets the rows an earlier try left behind.
   */
  tryId: string;
  /** The run's target, which holds the Stripe guard and payment step. */
  target: ProofTarget;
  journey: Journey;
  /** This journey's own address and the key its secrets are stored under. */
  email: string;
  /** Violation counts by name, plus `screens`, the number of screen checks made. */
  checks: Record<string, number>;
  /** What the problems were, for the kept report: rule ids, methods, id-free paths, statuses. */
  diagnostics: DiagnosticsCollector;
  /**
   * Call before every "Send code" click. Throws past the journey's budget or the hourly limit.
   * `address` is for a code sent to another address than the journey's own, such as a member's:
   * the budget is the journey's, the hourly limit is that address's.
   */
  startEmailCode(address?: string): void;
  /** Axe and sideways scroll at 1280 px light, then at 375 px dark, on the page as it is now. */
  checkScreens(page: Page): Promise<void>;
}

/** The address's local part, which is also the secret-store key. */
export function identityFor(journey: Journey, runId: string): string {
  return `proof-${journey.identity}-${runId}`;
}

/** `zone` is the staging zone. Synthetic addresses live on its `inbox.` subdomain only. */
export function addressFor(journey: Journey, runId: string, inboxDomain: string): string {
  return `${identityFor(journey, runId)}@${inboxDomain}`;
}

const DESKTOP = { width: 1280, height: 800 } as const;
const PHONE = { width: 375, height: 812 } as const;

/** Letters only: All Contacts reads a search that holds a digit as a telephone number. */
function tryLetters(): string {
  return Array.from({ length: 3 }, () => String.fromCharCode(97 + randomInt(26))).join("");
}

export function createJourneyContext(
  base: RunBase,
  journey: Journey,
  email: string,
): JourneyContext {
  const checks: Record<string, number> = { screens: 0 };
  const diagnostics = createCollector();
  let starts = 0;
  const add = (name: string, amount: number): void => {
    checks[name] = (checks[name] ?? 0) + amount;
  };
  async function checkOne(page: Page): Promise<void> {
    add("screens", 1);
    const axe = await checkAxe(page);
    add("axe", axe.count);
    for (const finding of axe.findings) {
      diagnostics.addAxe(
        finding.rule,
        finding.impact,
        finding.count,
        screenOf(page),
        finding.targets,
      );
    }
    if (!(await checkNoSidewaysScroll(page))) {
      add("sideways", 1);
    }
  }
  return {
    ...base,
    target: base.target ?? stagingTarget,
    journey,
    email,
    tryId: `${base.runId}${tryLetters()}`,
    checks,
    diagnostics,
    startEmailCode(address = email) {
      if (starts >= journey.emailCodeBudget) {
        throw new Error("email-code budget for this journey is used up");
      }
      base.limiter.recordStart(address);
      starts += 1;
    },
    async checkScreens(page) {
      await checkOne(page);
      await page.setViewportSize(PHONE);
      await page.emulateMedia({ colorScheme: "dark" });
      await checkOne(page);
      await page.setViewportSize(DESKTOP);
      await page.emulateMedia({ colorScheme: "light" });
    },
  };
}
