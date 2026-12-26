export interface InvitationAddresses {
  sweep(now: Date): Promise<{ erased: number; deleted: number }>;
  /** A success carries the invitation code, which is shown once and never stored or sent. */
  create(input: {
    invitationId: string;
    communityId: string;
    address: string;
    expiresAt: Date;
  }): Promise<{ ok: true; code: string } | { ok: false; reason: "already_invited" }>;
  /** The new invitation code, or null when there is no live row. */
  refresh(input: { invitationId: string; expiresAt: Date }): Promise<string | null>;
  close(invitationId: string): Promise<void>;
  open(invitationIds: readonly string[]): Promise<Map<string, string>>;
  /**
   * Whether this account may accept with this code. A wrong code counts as a try and stays counted
   * whatever becomes of the caller's transaction.
   */
  prove(input: {
    invitationId: string;
    userId: string;
    code: string;
  }): Promise<"ok" | "wrong_address" | "code_invalid">;
}
