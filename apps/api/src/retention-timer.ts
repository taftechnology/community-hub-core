import { purgeSenderRows, SENDER_PURGE_SIZE } from "@community-hub/communications";
import { newId, withAppTransaction, type AppTransaction } from "@community-hub/db";
import {
  purgeDeletedBulletins,
  purgeDeletedEvents,
  purgeDeletedNotices,
} from "@community-hub/engagement";
import type { FilesService } from "@community-hub/files";
import {
  purgeDeletedForms,
  purgeOldSubmissions,
  type FormFiles,
  type FormFilesPort,
} from "@community-hub/forms";
import { purgeOldChallenges, sweepInvitationEmails } from "@community-hub/identity";
import { withRequest } from "@community-hub/kernel";
import type { LogFields } from "@community-hub/observability";
import {
  purgeDeletedHouseholds,
  purgeDeletedLifeEvents,
  purgeDeletedPersons,
} from "@community-hub/people";
import { purgeDeletedRecords, purgeOldRequests } from "@community-hub/records";
import { purgeClosedRequests } from "@community-hub/support";
import { purgeDeletedVolunteers } from "@community-hub/volunteers";

import type { CommunityScope } from "./billing-guard.js";
import type { Checkout } from "./checkout.js";
import { errorClassFor } from "./error-class.js";
import { discardAttachments } from "./forms-files-port.js";

// Automatic deletion (ADR 0054). Once an hour, in each community that holds something past its time,
// the kinds in turn (the Deleted lists of ADR 0056 among them), then what belongs to no community.
// It asks nothing about billing, suspension or entitlements: a period ends for every community.
// Nothing but counts and error classes is logged.

const FIRST_PASS_AFTER_MS = 5 * 60_000;
const PASS_EVERY_MS = 60 * 60_000;
// For each kind in a community: at most BATCH in one transaction, BATCHES of them in a pass.
const BATCH = 50;
const BATCHES = 10;
// A form takes its enquiries and their files with it: at most this many of them in one transaction.
const FORM_ENQUIRIES = 500;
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
  | "pushRows"
  | "notices"
  | "bulletins"
  | "events"
  | "records"
  | "volunteers"
  | "forms";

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

  /** One kind: batches of it, each in a transaction that the purge opens on the connection. */
  const kind = (count: Count, failure: string, purge: (sql: never) => Promise<readonly string[]>) =>
    step(pass, failure, () =>
      inBatches(pass, BATCH, async () => {
        const gone = await pass.deps.checkout("app", (sql) => purge(sql as never));
        pass.counts[count] += gone.length;
        return gone.length;
      }),
    );
  const inTransaction =
    (purge: (tx: AppTransaction, sql: never) => Promise<readonly string[]>) => (sql: never) =>
      withAppTransaction(sql as AppSql, scope, (tx) => purge(tx, sql));
  /** Discards through the forms port; with no files service it throws, so the batch rolls back. */
  const formPort = (service: FilesService | undefined): Pick<FormFilesPort, "discard"> => ({
    discard: (at, of, fileId) => discardAttachments(service, at, of, [fileId]),
  });
  /** A public copy that an earlier delete could not take down goes with the item. */
  const drained = async (sql: never, ids: readonly string[]): Promise<readonly string[]> => {
    if (ids.length > 0) {
      await files?.(sql).drainRemovals(scope);
    }
    return ids;
  };

  await kind(
    "contacts",
    "retention_contacts_failed",
    inTransaction((tx) => purgeDeletedPersons(tx, BATCH)),
  );
  await kind(
    "families",
    "retention_families_failed",
    inTransaction((tx) => purgeDeletedHouseholds(tx, BATCH)),
  );
  await kind(
    "lifeEvents",
    "retention_life_events_failed",
    inTransaction((tx) => purgeDeletedLifeEvents(tx, BATCH)),
  );
  await kind("enquiries", "retention_enquiries_failed", async (sql) => {
    const port = formPort(files?.(sql));
    return (await purgeOldSubmissions(sql, port, scope, BATCH)).submissionIds;
  });
  await kind(
    "supportRequests",
    "retention_support_requests_failed",
    inTransaction((tx) => purgeClosedRequests(tx, BATCH)),
  );
  await kind(
    "certificateRequests",
    "retention_certificate_requests_failed",
    inTransaction(async (tx, sql) => {
      const service = files === undefined ? { discard } : files(sql);
      return (await purgeOldRequests(tx, service, scope, BATCH)).requestIds;
    }),
  );

  // The Deleted lists: what has been in one for 720 hours (ADR 0056). They come after the contacts,
  // whose erase changes a volunteer, and before the files, which their removal leaves to be swept.
  await kind("notices", "retention_notices_failed", (sql) =>
    purgeDeletedNotices(sql, scope, BATCH),
  );
  await kind("bulletins", "retention_bulletins_failed", async (sql) =>
    drained(sql, await purgeDeletedBulletins(sql, files?.(sql), scope, BATCH)),
  );
  await kind("events", "retention_events_failed", async (sql) =>
    drained(sql, (await purgeDeletedEvents(sql, files?.(sql), scope, BATCH)).ids),
  );
  await kind(
    "records",
    "retention_records_failed",
    async (sql) => (await purgeDeletedRecords(sql, files?.(sql), scope, BATCH)).ids,
  );
  await kind(
    "volunteers",
    "retention_volunteers_failed",
    async (sql) => (await purgeDeletedVolunteers(sql, files?.(sql), scope, BATCH)).ids,
  );
  await step(pass, "retention_forms_failed", () =>
    // One call says whether it stopped at a limit, so up to BATCHES calls are made.
    inBatches(pass, 1, async () => {
      const gone = await pass.deps.checkout("app", (sql) => {
        const service = files?.(sql as never);
        const port = service === undefined ? undefined : formPort(service);
        return purgeDeletedForms(sql as AppSql, port, scope, FORM_ENQUIRIES);
      });
      pass.counts.forms += gone.formIds.length;
      pass.counts.enquiries += gone.submissionIds.length;
      return gone.more ? 1 : 0;
    }),
  );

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
      notices: 0,
      bulletins: 0,
      events: 0,
      records: 0,
      volunteers: 0,
      forms: 0,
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
