import type { FilesService } from "@community-hub/files";
import type { FormFilesPort } from "@community-hub/forms";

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
  };
}
