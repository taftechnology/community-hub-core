import { withAppTransaction } from "@community-hub/db";
import type { FilesService } from "@community-hub/files";
import type { FormFiles } from "@community-hub/forms";
import type { readSession } from "@community-hub/identity";
import { purgeDeletedPersons } from "@community-hub/people";

import { type CommunityScope, guardWrite } from "./billing-guard.js";
import type { Checkout } from "./checkout.js";
import type { RouteContext } from "./gate.js";
import type { BillingLogFields } from "./index.js";

type SweepSql = Parameters<typeof readSession>[0];

// One call purges at most this many contacts; the people function itself refuses more than 50.
const SWEEP_LIMIT = 50;

// One purge releases at most this many attachments; the next release takes the rest (spec, Deleting).
const RELEASE_LIMIT = 50;

const ERROR_CLASS = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;

export type SweepDeps = {
  readonly checkout: Checkout<SweepSql>;
  readonly now: () => Date;
  readonly guardLog: (message: string, fields: BillingLogFields) => void;
  readonly log: (message: string, fields?: Record<string, unknown>) => void;
  /**
   * The files service for one connection. The purge discards a deleted contact's certificate PDFs
   * (ADR 0042 point 6); the sweep after it deletes the objects. Absent when no bucket is set up.
   */
  readonly files?: ((sql: SweepSql) => Pick<FilesService, "sweepStale">) | undefined;
  /**
   * The forms release for one connection: after a purge, the attachments of the purged contacts'
   * submissions are discarded and their objects removed (spec, Deleting). Not gated on module.forms.
   */
  readonly releaseFiles?: ((sql: SweepSql) => Pick<FormFiles, "releaseFiles">) | undefined;
};

export function errorClassFor(error: unknown): string {
  if (error instanceof Error) {
    const name: unknown = error.name;
    return typeof name === "string" && ERROR_CLASS.test(name) ? name : "Error";
  }
  return "NonError";
}

// Permanently deletes the community's contacts that have been hidden for 720 hours or more.
// Called by the people routes after a permitted 200 (adult list, Deleted list, delete, restore),
// once the route's own transaction has committed, and awaited before the response returns.
// It never changes the route's answer: a read-only community, a failed billing check and a
// failed purge all return quietly, and a failure is logged by error class only.
export async function sweepDeletedContacts(
  deps: SweepDeps,
  scope: CommunityScope,
  userId: string,
  context: RouteContext,
): Promise<void> {
  // A suspended community's deleted contacts are still purged on schedule (spec D3, setting 10).
  // Billing read-only still stops it.
  const blocked = await guardWrite(
    deps,
    scope,
    userId,
    {
      billing: "write",
      pattern: context.pattern,
    },
    { suspension: "ignore" },
  );
  if (blocked !== null) {
    return;
  }

  let purged = 0;
  try {
    purged = await deps.checkout("app", async (sql) => {
      const ids = await withAppTransaction(sql, scope, (tx) =>
        purgeDeletedPersons(tx, SWEEP_LIMIT),
      );
      return ids.length;
    });
  } catch (error) {
    deps.log("contact_sweep_failed", {
      errorClass: errorClassFor(error),
      path: context.pattern,
    });
  }
  // The release runs on every permitted sweep, not only after a purge: a release that took fewer than
  // all of a purged contact's files (A26, M1) is finished by the next sweep, even one that purges nobody.
  await releaseAttachments(deps, scope, context.pattern);
  if (purged > 0) {
    await sweepFiles(deps, scope, context.pattern);
  }
}

/**
 * Releases the attachments of the contacts a purge just removed: their link rows are released by the
 * purge, and this discards their files and removes both objects, at most RELEASE_LIMIT per call. Best
 * effort: a failure is logged by class only, and the next release in the community takes the rest.
 */
export async function releaseAttachments(
  deps: Pick<SweepDeps, "checkout" | "log" | "releaseFiles">,
  scope: CommunityScope,
  path: string,
): Promise<void> {
  const release = deps.releaseFiles;
  if (release === undefined) {
    return;
  }
  try {
    await deps.checkout("app", (sql) => release(sql).releaseFiles(scope, { limit: RELEASE_LIMIT }));
  } catch (error) {
    deps.log("contact_release_failed", { errorClass: errorClassFor(error), path });
  }
}

/**
 * Deletes the objects of files a purge or a deletion marked discarded. Best effort: a failure is
 * logged by class only, the files stay private, and the next sweep in the community removes them.
 */
export async function sweepFiles(
  deps: Pick<SweepDeps, "checkout" | "log" | "files">,
  scope: CommunityScope,
  path: string,
): Promise<void> {
  const files = deps.files;
  if (files === undefined) {
    return;
  }
  try {
    await deps.checkout("app", (sql) => files(sql).sweepStale(scope));
  } catch (error) {
    deps.log("files_sweep_failed", { errorClass: errorClassFor(error), path });
  }
}
