import type { AppTransaction } from "@community-hub/db";

import type { MappedValues } from "../domain/answers.js";

/** The clock every time-dependent function takes. A test passes a fixed instant. */
export interface FormClock {
  now(): Date;
}

/** A key made for one submission, wrapped under the community key. Nothing here is a plaintext key. */
export interface SubmissionSeal {
  readonly keyId: string;
  readonly parentKeyId: string;
  readonly wrapped: Uint8Array;
  readonly ciphertext: Uint8Array;
}

/**
 * The community key opened once for one transaction. The forms module never holds a key: the
 * regional service implements this over the people module's community key session, so one request
 * makes one KMS `Decrypt` however many values it seals, opens or indexes.
 */
export interface FormSealSession {
  seal(input: { label: string; rowId: string; value: string }): Promise<Uint8Array>;
  open(input: { label: string; rowId: string; bytes: Uint8Array }): Promise<string>;
  blind(input: { purpose: string; value: string }): Promise<Uint8Array>;
  contactIndexes(input: {
    email: string | null;
    phone: string | null;
  }): Promise<{ emailBidx: Uint8Array | null; phoneBidx: Uint8Array | null }>;
  sealUnderNewSubmissionKey(input: {
    submissionId: string;
    label: string;
    value: string;
  }): Promise<SubmissionSeal>;
  openUnderSubmissionKey(input: {
    submissionId: string;
    keyId: string;
    parentKeyId: string;
    wrapped: Uint8Array;
    label: string;
    bytes: Uint8Array;
  }): Promise<string>;
}

export interface FormSealer {
  /** Opens the community key, creating it on the community's first use. One call is one KMS `Decrypt`. */
  openOrCreate(tx: AppTransaction): Promise<FormSealSession>;
  /** Opens the community key if the community has one; null when it has none (no adult row exists). */
  openExisting(tx: AppTransaction): Promise<FormSealSession | null>;
}

/** What the deferred contact work needs. Held in memory only; never stored or logged. */
export interface FormContactRequest {
  readonly orgId: string;
  readonly communityId: string;
  readonly submissionId: string;
  readonly mapped: MappedValues;
  readonly emailBidx: Uint8Array | null;
  readonly phoneBidx: Uint8Array | null;
}

export interface FormContactPort {
  /** Looks up, creates or links a contact in its own transaction. Never throws to the caller of the submit. */
  saveContact(request: FormContactRequest): Promise<void>;
}

export interface FormMailPort {
  /** The staff notice: fixed text and the form title only. */
  sendNotice(input: {
    readonly to: string;
    readonly formTitle: string;
    readonly communityId: string;
  }): Promise<void>;
  /** The confirmation to the form's chosen email field: fixed text only. */
  sendConfirmation(input: {
    readonly to: string;
    readonly communityName: string;
    readonly communityId: string;
  }): Promise<void>;
}

export interface FormRecipientPort {
  /** The addresses of the recipients who are still active members holding `enquiries.view`. */
  eligibleRecipients(
    scope: { orgId: string; communityId: string },
    userIds: readonly string[],
  ): Promise<readonly string[]>;
}
