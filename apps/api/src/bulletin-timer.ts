import { assertCommunityWritable, type CommunityScope, writeRefusal } from "./billing-guard.js";
import type { Checkout } from "./checkout.js";

// Publishes scheduled bulletins on time, so their email goes without anyone opening the list
// (spec docs/specs/2026-12-23-announcement-email.md). It runs with bulk email switched off too.

const EVERY_MS = 60_000;
// The most the database function gives in one call. It lists the longest overdue first, so 500
// communities that all cannot write would hold back the rest.
const COMMUNITIES_PER_PASS = 500;

export interface BulletinTimer {
  // Starts nothing more, and resolves when the community in hand is done.
  stop(): Promise<void>;
}

export interface BulletinTimerOptions {
  readonly checkout: Checkout<unknown>;
  readonly now: () => Date;
  readonly promoteDue: (sql: unknown, scope: CommunityScope) => Promise<number>;
  readonly log: (message: "bulletin_publish_failed", fields: { errorClass: string }) => void;
}

type DueSql = (
  strings: TemplateStringsArray,
  ...values: number[]
) => Promise<{ org_id: string; community_id: string }[]>;

function errorClassOf(error: unknown): string {
  return error instanceof Error ? error.constructor.name : typeof error;
}

// A suspended or read-only community waits until it can write again, so its email isn't lost.
async function canWrite(
  options: Pick<BulletinTimerOptions, "checkout" | "now">,
  scope: CommunityScope,
): Promise<boolean> {
  try {
    await assertCommunityWritable(options, scope);
    return true;
  } catch (error) {
    if (writeRefusal(error) !== null) {
      return false;
    }
    throw error;
  }
}

/** One pass over the communities with a due bulletin. One failing does not stop the others. */
export async function publishDueBulletins(
  options: BulletinTimerOptions,
  stopping: () => boolean = () => false,
): Promise<void> {
  const due = await options.checkout("app", (sql) => {
    const query = sql as DueSql;
    return query`
      select org_id::text as org_id, community_id::text as community_id
      from app.due_bulletin_communities(${COMMUNITIES_PER_PASS})
    `;
  });
  for (const row of due) {
    if (stopping()) {
      return;
    }
    const scope = { orgId: row.org_id, communityId: row.community_id };
    try {
      if (await canWrite(options, scope)) {
        await options.checkout("app", (sql) => options.promoteDue(sql, scope));
      }
    } catch (error) {
      options.log("bulletin_publish_failed", { errorClass: errorClassOf(error) });
    }
  }
}

// One pass at a time, a minute after the last one ended.
export function startBulletinTimer(options: BulletinTimerOptions): BulletinTimer {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let inHand: Promise<void> = Promise.resolve();

  async function tick(): Promise<void> {
    try {
      await publishDueBulletins(options, () => stopped);
    } catch (error) {
      options.log("bulletin_publish_failed", { errorClass: errorClassOf(error) });
    }
    schedule(EVERY_MS);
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
