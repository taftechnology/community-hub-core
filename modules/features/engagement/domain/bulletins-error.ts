export type BulletinsErrorCode =
  | "invalid_input"
  | "not_found"
  | "file_invalid"
  | "file_in_use"
  | "public_copy_failed"
  | "too_many"
  | "store_failed"
  | "conflict";

/** A refusal or failure of a bulletin operation. Carries a code only, never a title or key. */
export class BulletinsError extends Error {
  readonly code: BulletinsErrorCode;

  constructor(code: BulletinsErrorCode) {
    super(code);
    this.name = "BulletinsError";
    this.code = code;
  }
}
