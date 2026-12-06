export type FilesErrorCode =
  "forbidden" | "not_found" | "invalid_input" | "not_ready" | "store_failed";

/** A refusal or failure of the files service. Carries a code only, never a key or file name. */
export class FilesError extends Error {
  readonly code: FilesErrorCode;

  constructor(code: FilesErrorCode) {
    super(code);
    this.name = "FilesError";
    this.code = code;
  }
}

export type FileRejectedReason = "missing" | "too_large" | "wrong_type" | "changed";

/** The uploaded object failed a check. The upload and its row are already gone. */
export class FileRejected extends Error {
  readonly reason: FileRejectedReason;

  constructor(reason: FileRejectedReason) {
    super(`file_rejected:${reason}`);
    this.name = "FileRejected";
    this.reason = reason;
  }
}
