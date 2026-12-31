import { purgeSenderRows, SENDER_PURGE_SIZE } from "@community-hub/communications";
import { newId, withAppTransaction, type AppTransaction } from "@community-hub/db";
import type { FilesService } from "@community-hub/files";
import { purgeOldSubmissions, type FormFiles } from "@community-hub/forms";
import { purgeOldChallenges, sweepInvitationEmails } from "@community-hub/identity";
import { withRequest } from "@community-hub/kernel";
import type { LogFields } from "@community-hub/observability";
import {
  purgeDeletedHouseholds,
  purgeDeletedLifeEvents,
  purgeDeletedPersons,
} from "@community-hub/people";
import { purgeOldRequests } from "@community-hub/records";
import { purgeClosedRequests } from "@community-hub/support";

import type { CommunityScope } from "./billing-guard.js";
import type { Checkout } from "./checkout.js";
import { errorClassFor } from "./error-class.js";
import { discardAttachments } from "./forms-files-port.js";

// Automatic deletion (ADR 0054). Once an hour, in each community that holds something past its time,
// the kinds in turn, then what belongs to no community. It asks nothing about billing, suspension or
// entitlements: a period ends for every community. Nothing but counts and error classes is logged.

const FIRST_PASS_AFTER_MS = 5 * 60_000;
const PASS_EVERY_MS = 60 * 60_000;
// For each kind in a community: at most BATCH in one transaction, BATCHES of them in a pass.
const BATCH = 50;
const BATCHES = 10;
const PAGE_SIZE = 500;
// What the identity purges take in one call.
const IDENTITY_BATCH = 500;

type AppSql = Parameters<typeof withAppTransaction>[0];
type IdentitySql = Parameters<typeof purgeOldChallenges>[0];

export interface RetentionDeps {
  readonly checkout: Checkout<unknown>;
  readonly now: () => Date;
  /** The files service for one connection. Absent when no bucket is set up. */
  readonly files: ((sql: never) => FilesService) | undefined;
  /** The forms release of the attachments that lost their submission. Absent with `files`. */
  readonly releaseFiles: ((sql: never) => Pick<FormFiles, "releaseFiles">) | undefined;
  readonly log: (message: string, fields?: LogFields) => void;
  readonly pageSize?: number;
}

type Count =
  | "contacts"
  | "families"
  | "lifeEvents"
  | "enquiries"
  | "supportRequests"
  | "certificateRequests"
  | "releasedFiles"
  | "sweptFiles"
  | "invitationEmails"
  | "signInCodes"
  | "emailChanges"
  | "broadcastRecipients"
  | "newsletterSignUps"
  | "pushRows";

interface Pass {
  readonly deps: RetentionDeps;
  readonly stopping: () => boolean;
  readonly counts: Record<Count, number>;
}

/** One part of the pass. It fails on its own, so that the others still run. */
async function step(pass: Pass, failure: string, work: () => Promise<void>): Promise<void> {
  if (pass.stopping()) {
    return;
  }
  try {
    await work();
  } catch (error) {
    pass.deps.log(failure, { errorClass: errorClassFor(error) });
  }
}

/** Repeats a batch while it comes back full, up to BATCHES of them. */
async function inBatches(pass: Pass, size: number, batch: () => Promise<number>): Promise<void> {
  for (let taken = 0; taken < BATCHES && !pass.stopping(); taken += 1) {
    if ((await batch()) < size) {
      return;
    }
  }
}

async function community(pass: Pass, scope: CommunityScope): Promise<void> {
  const { files, releaseFiles } = pass.deps;
  // With no files service a row without a file still goes. One with a file cannot be discarded, so
  // its batch rolls back and that kind fails here (discardAttachments, and this for a certificate).
  const discard = async (): Promise<never> => {
    throw new Error("files are not configured");
  };

  const kind = (
    count: Count,
    failure: string,
    purge: (tx: AppTransaction, sql: never) => Promise<readonly string[]>,
  ) =>
    step(pass, failure, () =>
      inBatches(pass, BATCH, async () => {
        const gone = await pass.deps.checkout("app", (sql) =>
          withAppTransaction(sql as AppSql, scope, (tx) => purge(tx, sql as never)),
        );
        pass.counts[count] += gone.length;
        return gone.length;
      }),
    );

  await kind("contacts", "retention_contacts_failed", (tx) => purgeDeletedPersons(tx, BATCH));
  await kind("families", "retention_families_failed", (tx) => purgeDeletedHouseholds(tx, BATCH));
  await kind("lifeEvents", "retention_life_events_failed", (tx) =>
    purgeDeletedLifeEvents(tx, BATCH),
  );
  await kind("enquiries", "retention_enquiries_failed", async (tx, sql) => {
    const service = files?.(sql);
    const port = {
      discard: (at: AppTransaction, of: CommunityScope, fileId: string) =>
        discardAttachments(service, at, of, [fileId]),
    };
    return (await purgeOldSubmissions(tx, port, scope, BATCH)).submissionIds;
  });
  await kind("supportRequests", "retention_support_requests_failed", (tx) =>
    purgeClosedRequests(tx, BATCH),
  );
  await kind("certificateRequests", "retention_certificate_requests_failed", async (tx, sql) => {
    const service = files === undefined ? { discard } : files(sql);
    return (await purgeOldRequests(tx, service, scope, BATCH)).requestIds;
  });

  if (releaseFiles !== undefined) {
    await step(pass, "retention_released_files_failed", () =>
      inBatches(pass, BATCH, async () => {
        const released = await pass.deps.checkout("app", (sql) =>
          releaseFiles(sql as never).releaseFiles(scope, { limit: BATCH }),
        );
        pass.counts.releasedFiles += released;
        return released;
      }),
    );
  }
  if (files !== undefined) {
    await step(pass, "retention_swept_files_failed", async () => {
      pass.counts.sweptFiles += await pass.deps.checkout("app", (sql) =>
        files(sql as never).sweepStale(scope, { limit: BATCH * BATCHES }),
      );
    });
  }
}

async function communities(pass: Pass): Promise<void> {
  const pageSize = pass.deps.pageSize ?? PAGE_SIZE;
  let after: string | null = null;
  while (!pass.stopping()) {
    // Run with no scope set, as the neighbouring timers ask for their due communities.
    const rows: { org_id: string; community_id: string }[] = await pass.deps.checkout(
      "app",
      (sql) => (sql as AppSql)<{ org_id: string; community_id: string }[]>`
        select org_id::text as org_id, community_id::text as community_id
        from app.due_retention_communities(${pageSize}, ${after}::uuid)
      `,
    );
    for (const row of rows) {
      if (pass.stopping()) {
        return;
      }
      await community(pass, { orgId: row.org_id, communityId: row.community_id });
    }
    if (rows.length < pageSize) {
      return;
    }
    after = rows.at(-1)!.community_id;
  }
}

/** What belongs to no community: the identity schema and the senders' rows. */
async function elsewhere(pass: Pass): Promise<void> {
  const { deps, counts } = pass;
  const identity = <T>(work: (sql: IdentitySql) => Promise<T>) =>
    deps.checkout("identity", (sql) => work(sql as IdentitySql));

  await step(pass, "retention_invitation_emails_failed", () =>
    inBatches(pass, IDENTITY_BATCH, async () => {
      const swept = await identity((sql) => sweepInvitationEmails(sql, deps.now()));
      counts.invitationEmails += swept.erased + swept.deleted;
      return Math.max(swept.erased, swept.deleted);
    }),
  );
  await step(pass, "retention_codes_failed", () =>
    inBatches(pass, IDENTITY_BATCH, async () => {
      const gone = await identity((sql) => purgeOldChallenges(sql, deps.now()));
      counts.signInCodes += gone.otpChallenges;
      counts.emailChanges += gone.emailChanges;
      return Math.max(gone.otpChallenges, gone.emailChanges);
    }),
  );
  for (const [count, purge, failure] of [
    ["broadcastRecipients", "broadcast_recipients", "retention_broadcast_recipients_failed"],
    ["newsletterSignUps", "newsletter_sign_ups", "retention_newsletter_sign_ups_failed"],
    ["pushRows", "push", "retention_push_failed"],
  ] as const) {
    await step(pass, failure, () =>
      inBatches(pass, SENDER_PURGE_SIZE, async () => {
        const removed = await purgeSenderRows(
          (run) => deps.checkout("app", (sql) => run(sql as never)),
          purge,
        );
        counts[count] += removed;
        return removed;
      }),
    );
  }
}

/** One pass. A part that fails is logged by class and does not stop the rest. */
export async function runRetention(
  deps: RetentionDeps,
  stopping: () => boolean = () => false,
): Promise<void> {
  const pass: Pass = {
    deps,
    stopping,
    counts: {
      contacts: 0,
      families: 0,
      lifeEvents: 0,
      enquiries: 0,
      supportRequests: 0,
      certificateRequests: 0,
      releasedFiles: 0,
      sweptFiles: 0,
      invitationEmails: 0,
      signInCodes: 0,
      emailChanges: 0,
      broadcastRecipients: 0,
      newsletterSignUps: 0,
      pushRows: 0,
    },
  };
  // The audit events need a request id, and no request is behind this work.
  await withRequest({ requestId: newId() }, async () => {
    await step(pass, "retention_list_failed", () => communities(pass));
    await elsewhere(pass);
  });
  if (Object.values(pass.counts).some((count) => count > 0)) {
    deps.log("retention_pass", pass.counts);
  }
}

export interface RetentionTimer {
  // Stops between batches, and resolves when the pass in hand has ended.
  stop(): Promise<void>;
}

/** The next pass is set only when one ends, so two never overlap in a process. */
export function startRetentionTimer(options: {
  readonly pass: (stopping: () => boolean) => Promise<void>;
  readonly log: (message: string, fields: { errorClass: string }) => void;
}): RetentionTimer {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let inHand: Promise<void> = Promise.resolve();

  async function tick(): Promise<void> {
    try {
      await options.pass(() => stopped);
    } catch (error) {
      options.log("retention_pass_failed", { errorClass: errorClassFor(error) });
    }
    schedule(PASS_EVERY_MS);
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

  schedule(FIRST_PASS_AFTER_MS);
  return {
    stop() {
      stopped = true;
      clearTimeout(timer);
      return inHand;
    },
  };
}
