export type BroadcastsErrorCode = "invalid_input" | "not_found" | "key_reused";

// The message is the code alone: nothing a person typed reaches an error or a log.
export class BroadcastsError extends Error {
  constructor(readonly code: BroadcastsErrorCode) {
    super(code);
    this.name = "BroadcastsError";
  }
}
