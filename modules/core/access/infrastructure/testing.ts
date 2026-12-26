import { randomBytes } from "node:crypto";

import type { AppTransaction } from "@community-hub/db";

import type { InvitationAddresses } from "../domain/invitation-addresses.js";
import { insertMembership } from "./membership.js";

export async function addMember(tx: AppTransaction, userId: string): Promise<void> {
  await insertMembership(tx, {
    userId,
    source: "provision",
  });
}

export type RecordedAddressCall =
  | { method: "sweep"; now: Date }
  | {
      method: "create";
      input: {
        invitationId: string;
        communityId: string;
        address: string;
        expiresAt: Date;
      };
    }
  | {
      method: "refresh";
      input: { invitationId: string; expiresAt: Date };
    }
  | { method: "close"; invitationId: string }
  | { method: "open"; invitationIds: readonly string[] }
  | { method: "prove"; input: { invitationId: string; userId: string; code: string } };

const CODE_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

// A different code every time, in the shape identity makes them.
function memoryCode(): string {
  return Array.from(randomBytes(16), (byte) => CODE_ALPHABET[byte % 32]).join("");
}

export class MemoryInvitationAddresses implements InvitationAddresses {
  readonly entries = new Map<
    string,
    {
      invitationId: string;
      communityId: string;
      address: string;
      expiresAt: Date;
      closed: boolean;
      code: string | null;
      failedAttempts: number;
    }
  >();

  readonly userAddresses = new Map<string, string>();
  readonly calls: RecordedAddressCall[] = [];

  createAnswer?: { ok: true; code: string } | { ok: false; reason: "already_invited" };
  refreshAnswer?: string | null;
  proveAnswer?: "ok" | "wrong_address" | "code_invalid";

  constructor(private readonly now: () => Date = () => new Date()) {}

  async sweep(now: Date): Promise<{ erased: number; deleted: number }> {
    this.calls.push({ method: "sweep", now });
    let erased = 0;
    for (const entry of this.entries.values()) {
      if (!entry.closed && entry.expiresAt <= now) {
        entry.closed = true;
        erased++;
      }
    }
    return { erased, deleted: 0 };
  }

  async create(input: {
    invitationId: string;
    communityId: string;
    address: string;
    expiresAt: Date;
  }): Promise<{ ok: true; code: string } | { ok: false; reason: "already_invited" }> {
    this.calls.push({ method: "create", input });
    if (this.createAnswer !== undefined) {
      return this.createAnswer;
    }
    for (const entry of this.entries.values()) {
      if (
        entry.communityId === input.communityId &&
        entry.address.toLowerCase() === input.address.toLowerCase() &&
        !entry.closed &&
        entry.expiresAt > this.now()
      ) {
        return { ok: false, reason: "already_invited" };
      }
    }
    const code = memoryCode();
    this.entries.set(input.invitationId, {
      invitationId: input.invitationId,
      communityId: input.communityId,
      address: input.address,
      expiresAt: input.expiresAt,
      closed: false,
      code,
      failedAttempts: 0,
    });
    return { ok: true, code };
  }

  async refresh(input: { invitationId: string; expiresAt: Date }): Promise<string | null> {
    this.calls.push({ method: "refresh", input });
    if (this.refreshAnswer !== undefined) {
      return this.refreshAnswer;
    }
    const entry = this.entries.get(input.invitationId);
    if (entry) {
      if (entry.closed) {
        return null;
      }
      entry.expiresAt = input.expiresAt;
      const code = memoryCode();
      entry.code = code;
      entry.failedAttempts = 0;
      return code;
    }
    return memoryCode();
  }

  async close(invitationId: string): Promise<void> {
    this.calls.push({ method: "close", invitationId });
    const entry = this.entries.get(invitationId);
    if (entry) {
      entry.closed = true;
    }
  }

  async open(invitationIds: readonly string[]): Promise<Map<string, string>> {
    this.calls.push({ method: "open", invitationIds });
    const result = new Map<string, string>();
    const now = this.now();
    for (const id of invitationIds) {
      const entry = this.entries.get(id);
      if (entry && !entry.closed && entry.expiresAt > now) {
        result.set(id, entry.address);
      }
    }
    return result;
  }

  async prove(input: {
    invitationId: string;
    userId: string;
    code: string;
  }): Promise<"ok" | "wrong_address" | "code_invalid"> {
    this.calls.push({ method: "prove", input });
    if (this.proveAnswer !== undefined) {
      return this.proveAnswer;
    }
    const entry = this.entries.get(input.invitationId);
    if (!entry || entry.closed || entry.expiresAt <= this.now() || entry.code === null) {
      return "code_invalid";
    }
    const userAddress = this.userAddresses.get(input.userId);
    if (!userAddress || entry.address.toLowerCase() !== userAddress.toLowerCase()) {
      return "wrong_address";
    }
    if (input.code.replace(/[ -]/g, "").toUpperCase() === entry.code) {
      return "ok";
    }
    entry.failedAttempts += 1;
    if (entry.failedAttempts >= 5) {
      entry.code = null;
    }
    return "code_invalid";
  }
}
