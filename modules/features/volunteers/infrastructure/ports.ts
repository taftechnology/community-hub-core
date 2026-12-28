import type { AppTransaction } from "@community-hub/db";

/**
 * The community key opened once for one transaction. The volunteers module never holds a key: the
 * regional service implements this over the people module's community key session.
 */
export interface VolunteersSealSession {
  seal(input: { label: string; rowId: string; value: string }): Promise<Uint8Array>;
  open(input: { label: string; rowId: string; bytes: Uint8Array }): Promise<string>;
}

export interface VolunteersSealer {
  /** Opens the community key, creating it on the community's first use. One call is one KMS `Decrypt`. */
  openOrCreate(tx: AppTransaction): Promise<VolunteersSealSession>;
  /** Opens the community key if the community has one; null when it has none. */
  openExisting(tx: AppTransaction): Promise<VolunteersSealSession | null>;
}

/** The tenant a call runs in. Every file call names it. */
export interface VolunteersScope {
  readonly orgId: string;
  readonly communityId: string;
}
