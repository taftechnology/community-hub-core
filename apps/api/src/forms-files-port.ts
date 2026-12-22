import type { FilesService } from "@community-hub/files";
import {
  createFormFiles,
  type FormClock,
  type FormFiles,
  type FormFilesPort,
} from "@community-hub/forms";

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
