import type { AppTransaction } from "@community-hub/db";

/** A key made for one request, wrapped under the community key. Nothing here is a plaintext key. */
export interface RequestSeal {
  readonly keyId: string;
  readonly parentKeyId: string;
  readonly wrapped: Uint8Array;
  readonly ciphertext: Uint8Array;
}

/**
 * The community key opened once for one transaction. The records module never holds a key: the
 * regional service implements this over the people module's community key session. It is the
 * submission-key part of that session, bound here to a request id (ADR 0042 point 2).
 */
export interface RecordsSealSession {
  seal(input: { label: string; rowId: string; value: string }): Promise<Uint8Array>;
  open(input: { label: string; rowId: string; bytes: Uint8Array }): Promise<string>;
  sealUnderNewSubmissionKey(input: {
    submissionId: string;
    label: string;
    value: string;
  }): Promise<RequestSeal>;
  openUnderSubmissionKey(input: {
    submissionId: string;
    keyId: string;
    parentKeyId: string;
    wrapped: Uint8Array;
    label: string;
    bytes: Uint8Array;
  }): Promise<string>;
}

export interface RecordsSealer {
  /** Opens the community key, creating it on the community's first use. One call is one KMS `Decrypt`. */
  openOrCreate(tx: AppTransaction): Promise<RecordsSealSession>;
  /** Opens the community key if the community has one; null when it has none (no adult row exists). */
  openExisting(tx: AppTransaction): Promise<RecordsSealSession | null>;
}

export interface RecordsClock {
  now(): Date;
}

/** The tenant a call runs in. Every file call names it. */
export interface RecordsScope {
  readonly orgId: string;
  readonly communityId: string;
}
