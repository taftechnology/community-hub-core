import type { AppTransaction } from "@community-hub/db";
import type { FilesService } from "@community-hub/files";
import {
  createFormFiles,
  type FormClock,
  type FormFiles,
  type FormFilesPort,
  type FormScope,
} from "@community-hub/forms";

import { errorClassFor } from "./contact-sweep.js";

/**
 * The forms module's view of core/files, over the files service. The forms module imports nothing
 * from core/files; this file is the one place the two meet, so a boundary test can name it.
 */
export function createFormFilesPort(files: FilesService): FormFilesPort {
  return {
    discard: (tx, scope, fileId) =>
      files.discard(tx, { orgId: scope.orgId, communityId: scope.communityId }, fileId),
    sweepStale: (scope, options) =>
      files.sweepStale(
        { orgId: scope.orgId, communityId: scope.communityId },
        {
          limit: options.limit,
          now: options.now,
        },
      ),
    purgeDiscarded: (scope, fileIds) =>
      files.purgeDiscarded({ orgId: scope.orgId, communityId: scope.communityId }, fileIds),
    prepareAttach: (scope, fileId) =>
      files.prepareAttach(
        { orgId: scope.orgId, communityId: scope.communityId },
        fileId,
        "form_attachment",
      ),
    deleteUploadSource: (scope, fileId) =>
      files.deleteUploadSource({ orgId: scope.orgId, communityId: scope.communityId }, fileId),
  };
}

/**
 * The forms file work over one connection, with its port built here. The upload route calls this
 * rather than building the port itself, so the one builder stays in this file.
 */
export function createFormFilesFor(
  sql: Parameters<typeof createFormFiles>[0]["sql"],
  files: FilesService,
  clock: FormClock,
): FormFiles {
  return createFormFiles({ sql, port: createFormFilesPort(files), clock });
}

/** The log shape the routes share: a fixed event name and counts or an error class, never an id. */
export type AttachmentReleaseLog = (message: string, fields?: Record<string, unknown>) => void;

/**
 * Marks the attachments of a delete `discarded`, inside the delete's own transaction (spec, Deleting).
 * No store call is made here. Without a files service a delete that holds attachments is refused, so
 * no link row goes while its file is still live.
 */
export async function discardAttachments(
  files: FilesService | undefined,
  tx: AppTransaction,
  scope: FormScope,
  fileIds: readonly string[],
): Promise<void> {
  if (fileIds.length === 0) {
    return;
  }
  if (files === undefined) {
    throw new Error("form attachment files are not configured");
  }
  const port = createFormFilesPort(files);
  for (const fileId of fileIds) {
    await port.discard(tx, scope, fileId);
  }
}

/**
 * Removes the objects and rows of the files a delete marked, after its transaction has committed and
 * before the route answers. Unbounded: every file the delete collected goes in this request. Never
 * throws. A shortfall or a failure is logged with the counts or the error class only (no ids, keys or
 * names); the rows stay `discarded`, so the next sweep finishes the job.
 */
export async function purgeAttachments(
  files: FilesService | undefined,
  scope: FormScope,
  fileIds: readonly string[],
  log: AttachmentReleaseLog,
): Promise<void> {
  if (fileIds.length === 0 || files === undefined) {
    return;
  }
  const expected = fileIds.length;
  try {
    const purged = await createFormFilesPort(files).purgeDiscarded(scope, fileIds);
    if (purged !== expected) {
      log("form_attachment_release_incomplete", { expected, purged });
    }
  } catch (error) {
    log("form_attachment_release_failed", { errorClass: errorClassFor(error), expected });
  }
}
