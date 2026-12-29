import type { AppTransaction } from "@community-hub/db";

/**
 * The community key opened once for one transaction. The membership module never holds a key: the
 * regional service implements this over the people module's community key session.
 */
export interface MembershipSealSession {
  seal(input: { label: string; rowId: string; value: string }): Promise<Uint8Array>;
  open(input: { label: string; rowId: string; bytes: Uint8Array }): Promise<string>;
  /** The blind index a contact's email is found by, or null for an address that is none. */
  contactIndexes(input: {
    email: string | null;
    phone: string | null;
  }): Promise<{ emailBidx: Uint8Array | null; phoneBidx: Uint8Array | null }>;
}

export interface MembershipSealer {
  /** Opens the community key, creating it on the community's first use. One call is one KMS `Decrypt`. */
  openOrCreate(tx: AppTransaction): Promise<MembershipSealSession>;
  /** Opens the community key if the community has one; null when it has none. */
  openExisting(tx: AppTransaction): Promise<MembershipSealSession | null>;
}
