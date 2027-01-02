import type { SendBrake } from "@community-hub/communications";
import { appendAuditEvent, newId, type withAppTransaction } from "@community-hub/db";
import type { StatementsRepository } from "@community-hub/giving";
import { withRequest } from "@community-hub/kernel";

import type { CommunityScope } from "./billing-guard.js";
import type { Checkout } from "./checkout.js";
import { blockedReason } from "./community-gate.js";

// Yearly statements to all donors (spec 2027-01-02-statements-for-all-donors, ADR 0057). A pass
// ends the runs that are done or 14 days old, then sends a few of each open run in turn.

const EVERY_MS = 60_000;
// The most the database function gives in one call. A pass reads every page.
const COMMUNITIES_PER_PAGE = 500;
// The most one community is sent in one pass, so that the others are not kept waiting.
const STATEMENTS_PER_COMMUNITY = 25;
// A throttled or uncertain send is a fault of the account or the service, not of one community:
// nothing more is sent for this long, so that an outage does not make every donor uncertain.
const PAUSE_MS = 15 * 60_000;

// Without contacts there is nobody to build a statement for, and staff can't see the run.
const NEEDS = ["module.giving", "people.directory"] as const;

type AppSql = Parameters<typeof withAppTransaction>[0];

export interface StatementTimerOptions {
  readonly checkout: Checkout<unknown>;
  readonly now: () => Date;
  /** The repository over one app connection. */
  readonly statements: (sql: AppSql) => StatementsRepository;
  /** The daily limit on list email (ADR 0047), shared with Broadcast Messages. */
  readonly brake: SendBrake;
  readonly mailPerSecond: number;
  readonly sleep?: (ms: number) => Promise<void>;
  /** A failure's class, or how a send that paused the sending went. Never who or what. */
  readonly log: (
    message: "giving_statement_failed" | "giving_statements_paused",
    fields: { errorClass?: string; outcome?: "rejected" | "timeout" },
  ) => void;
  readonly pageSize?: number;
  readonly perCommunity?: number;
}

/** What one pass hands the next: the pace and the pause. */
export interface StatementSending {
  paused(): boolean;
  pause(): void;
  wait(): Promise<void>;
  sent(): void;
}

export function statementSending(options: StatementTimerOptions): StatementSending {
  const sleep =
    options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const gapMs = 1000 / options.mailPerSecond;
  let lastSendAt = Number.NEGATIVE_INFINITY;
  let pausedUntil = Number.NEGATIVE_INFINITY;
  return {
    paused: () => options.now().getTime() < pausedUntil,
    pause() {
      pausedUntil = options.now().getTime() + PAUSE_MS;
    },
    async wait() {
      const wait = lastSendAt + gapMs - options.now().getTime();
      if (wait > 0) {
        await sleep(wait);
      }
    },
    sent() {
      lastSendAt = options.now().getTime();
    },
  };
}

function errorClassOf(error: unknown): string {
  return error instanceof Error ? error.constructor.name : typeof error;
}

const repo = <T>(
  options: StatementTimerOptions,
  work: (statements: StatementsRepository) => Promise<T>,
): Promise<T> => options.checkout("app", (sql) => work(options.statements(sql as AppSql)));

const mayWrite = async (options: StatementTimerOptions, scope: CommunityScope) =>
  (await blockedReason(options.checkout, options.now, scope, NEEDS)) === null;

/**
 * Answers true only when the community had its share of this pass and its run goes on. A run that
 * can't go on now is also open, and asking again at once would ask the database without a pause.
 */
async function workCommunity(
  options: StatementTimerOptions,
  scope: CommunityScope,
  sending: StatementSending,
  stopping: () => boolean,
): Promise<boolean> {
  // Before asking whether the community may send, so that a suspended one's run ends too.
  if ((await repo(options, (statements) => statements.endRun(scope))) !== "open") {
    return false;
  }
  const share = options.perCommunity ?? STATEMENTS_PER_COMMUNITY;
  let taken = 0;
  for (; taken < share; taken += 1) {
    if (stopping() || sending.paused() || !(await mayWrite(options, scope))) {
      return false;
    }
    await sending.wait();
    // Held: nothing is claimed.
    if (stopping() || (await options.brake.holds()) || !(await mayWrite(options, scope))) {
      return false;
    }
    const next = await repo(options, (statements) => statements.claimQueued(scope));
    if (next.kind === "left") {
      continue;
    }
    if (next.kind !== "claimed") {
      break;
    }
    const { claim, runId, startedBy } = next;
    sending.sent();
    options.brake.sent();
    // No connection is held and no transaction is open while the mail goes.
    const statements = await repo(options, async (made) => made);
    const result = await statements.deliverStatement(claim);
    if (result === "throttled") {
      sending.pause();
      options.log("giving_statements_paused", { outcome: "rejected" });
      await repo(options, (made) => made.returnQueued(scope, claim));
      return false;
    }
    await repo(options, (made) =>
      made.settleStatement(scope, claim, result, {
        actorUserId: startedBy,
        onSent: async (tx, ids) => {
          // The run's start names the person; what the service sends by itself is the system's.
          await appendAuditEvent(tx, {
            actorKind: "system",
            actorId: null,
            action: "giving.statement.sent",
            purpose: "giving.statement.sent",
            targetIds: [ids.personId ?? (ids.donationId as string), runId],
          });
        },
      }),
    );
    if (result === "unsure") {
      sending.pause();
      options.log("giving_statements_paused", { outcome: "timeout" });
      return false;
    }
  }
  // Ends the run that has just sent its last.
  const state = await repo(options, (statements) => statements.endRun(scope));
  return state === "open" && taken === share;
}

type DueSql = (
  strings: TemplateStringsArray,
  ...values: (number | string | null)[]
) => Promise<{ org_id: string; community_id: string }[]>;

/**
 * One pass over every community with a run that hasn't ended. One failing does not stop the
 * others. Answers true when a community has more that could go at once.
 */
export async function sendDueStatements(
  options: StatementTimerOptions,
  stopping: () => boolean = () => false,
  sending: StatementSending = statementSending(options),
): Promise<boolean> {
  const limit = options.pageSize ?? COMMUNITIES_PER_PAGE;
  let after: string | null = null;
  let more = false;
  for (;;) {
    const page: { org_id: string; community_id: string }[] = await options.checkout(
      "app",
      (sql) => {
        const query = sql as DueSql;
        return query`
        select org_id::text as org_id, community_id::text as community_id
        from app.due_statement_communities(${limit}, ${after})
      `;
      },
    );
    for (const row of page) {
      if (stopping()) {
        break;
      }
      const scope = { orgId: row.org_id, communityId: row.community_id };
      try {
        // The activity line's writer asks for a request id, and no request is behind this work.
        const left = await withRequest({ requestId: newId() }, () =>
          workCommunity(options, scope, sending, stopping),
        );
        more ||= left;
      } catch (error) {
        options.log("giving_statement_failed", { errorClass: errorClassOf(error) });
      }
    }
    const last = page.at(-1);
    if (stopping() || page.length < limit || last === undefined) {
      break;
    }
    after = last.community_id;
  }
  return more && !stopping();
}

export interface StatementTimer {
  // Starts nothing more, and resolves when the statement in hand is done.
  stop(): Promise<void>;
}

// One pass at a time: the next at once while a community has more, otherwise a minute later.
export function startStatementTimer(options: StatementTimerOptions): StatementTimer {
  const sending = statementSending(options);
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let inHand: Promise<void> = Promise.resolve();

  async function tick(): Promise<void> {
    let more = false;
    try {
      more = await sendDueStatements(options, () => stopped, sending);
    } catch (error) {
      options.log("giving_statement_failed", { errorClass: errorClassOf(error) });
    }
    schedule(more ? 0 : EVERY_MS);
  }

  function schedule(ms: number): void {
    if (stopped) {
      return;
    }
    timer = setTimeout(() => {
      inHand = tick();
    }, ms);
    timer.unref();
  }

  schedule(0);
  return {
    stop() {
      stopped = true;
      clearTimeout(timer);
      return inHand;
    },
  };
}
