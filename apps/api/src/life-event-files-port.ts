import { FileRejected, FilesError, type FilesService } from "@community-hub/files";
import { PeopleError, type LifeEventPhotoFiles } from "@community-hub/people";

const PURPOSE = "life_event_photo";

// A file that cannot be used, for whatever reason, is one answer. A failing file store is not the
// file's fault and stays an error.
async function usable(work: () => Promise<unknown>): Promise<void> {
  try {
    await work();
  } catch (error) {
    if (
      error instanceof FileRejected ||
      (error instanceof FilesError && error.code !== "store_failed")
    ) {
      throw new PeopleError("photo_unusable");
    }
    throw error;
  }
}

/**
 * core/people's view of core/files, over the files service. The people module imports nothing from
 * core/files.
 */
export function createLifeEventFilesPort(files: FilesService): LifeEventPhotoFiles {
  return {
    prepare: (scope, fileId) => usable(() => files.prepareAttach(scope, fileId, PURPOSE)),
    claim: (tx, scope, fileId) => usable(() => files.claimForAttach(tx, scope, fileId, PURPOSE)),
    purge: async (scope, fileIds) => {
      await files.purgeDiscarded(scope, fileIds);
    },
    link: (scope, fileId) => files.openUrl(scope, fileId, "inline", { purpose: PURPOSE }),
  };
}
