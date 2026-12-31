import { newId } from "@community-hub/db";
import { withRequest } from "@community-hub/kernel";

import type { CommunityScope } from "./billing-guard.js";
import type { Checkout } from "./checkout.js";

// Follows the websites nobody is looking at: a request whose answer was lost, a build, a removal
// that stopped half-way, and once in 15 minutes a website that is built
// (spec 2026-12-31-jellycube-host-adapter).

const EVERY_MS = 30_000;
const COMMUNITIES_PER_PASS = 100;

export interface WebsiteTimer {
  // Starts nothing more, and resolves when the community in hand is done.
  stop(): Promise<void>;
}

export interface WebsiteTimerOptions {
  readonly checkout: Checkout<unknown>;
  readonly refresh: (scope: CommunityScope) => Promise<void>;
  readonly log: (message: "website_check_failed", fields: { errorClass: string }) => void;
}

type DueSql = (
  strings: TemplateStringsArray,
  ...values: number[]
) => Promise<{ org_id: string; community_id: string }[]>;

function errorClassOf(error: unknown): string {
  return error instanceof Error ? error.constructor.name : typeof error;
}

/** One pass over the websites that wait. One failing does not stop the others. */
export async function checkDueWebsites(
  options: WebsiteTimerOptions,
  stopping: () => boolean = () => false,
): Promise<void> {
  const due = await options.checkout("app", (sql) => {
    const query = sql as DueSql;
    return query`
      select org_id::text as org_id, community_id::text as community_id
      from app.due_website_communities(${COMMUNITIES_PER_PASS})
    `;
  });
  for (const row of due) {
    if (stopping()) {
      return;
    }
    const scope = { orgId: row.org_id, communityId: row.community_id };
    try {
      await withRequest({ requestId: newId() }, () => options.refresh(scope));
    } catch (error) {
      options.log("website_check_failed", { errorClass: errorClassOf(error) });
    }
  }
}

// One pass at a time, half a minute after the last one ended.
export function startWebsiteTimer(options: WebsiteTimerOptions): WebsiteTimer {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let inHand: Promise<void> = Promise.resolve();

  async function tick(): Promise<void> {
    try {
      await checkDueWebsites(options, () => stopped);
    } catch (error) {
      options.log("website_check_failed", { errorClass: errorClassOf(error) });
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
