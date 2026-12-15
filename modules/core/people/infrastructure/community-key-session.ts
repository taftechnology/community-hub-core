import type { webcrypto } from "node:crypto";

import {
  blindIndex,
  deriveKeys,
  generateAndWrap,
  unwrapKey,
  type KmsPort,
} from "@community-hub/crypto";
import { newId, type AppTransaction } from "@community-hub/db";

import { normaliseEmail, normalisePhone } from "../domain/person.js";
import { openCommunityHkdf, openExistingCommunityHkdf } from "./keys.js";
import { openField, seal } from "./person.js";

function uuidToBytes(uuid: string): Uint8Array {
  const hex = uuid.replaceAll("-", "");
  const out = new Uint8Array(16);
  for (let i = 0; i < 16; i += 1) {
    out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

export type SubmissionSeal = {
  keyId: string;
  parentKeyId: string;
  wrapped: Uint8Array;
  ciphertext: Uint8Array;
};

export type CommunityKeySession = {
  seal(input: { label: string; rowId: string; value: string }): Promise<Uint8Array>;
  open(input: { label: string; rowId: string; bytes: Uint8Array }): Promise<string>;
  blind(input: { purpose: string; value: string }): Promise<Uint8Array>;
  // The two indexes createPerson stores for an address and a phone, with its own normalisers.
  // "(", ")" and "-" are removed from the phone first. A value the normaliser refuses gives null.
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
};

async function scopeOf(tx: AppTransaction): Promise<{ orgId: string; communityId: string }> {
  const rows = await tx<{ org_id: string; community_id: string }[]>`
    select current_setting('app.org_id') as org_id, current_setting('app.community_id') as community_id
  `;
  const row = rows[0];
  if (row === undefined || row.org_id.length === 0 || row.community_id.length === 0) {
    throw new Error("tenant setting is missing");
  }
  return { orgId: row.org_id, communityId: row.community_id };
}

// Opens the community's keys with exactly one KMS Decrypt and hands back seal, open, blind and
// submission-key functions bound to this transaction. Every call re-checks that the transaction
// is still open and still in the scope the session was opened in, so a session kept past its
// transaction, or moved to another scope, refuses to work. `create: true` may make the
// community key on first ever use; `create: false` fails when it is missing.
export async function openCommunityKeySession(
  tx: AppTransaction,
  kms: KmsPort,
  keyArn: string,
  options: { create: boolean },
): Promise<CommunityKeySession> {
  const scope = await scopeOf(tx);
  const { keyId, hkdf } = options.create
    ? await openCommunityHkdf(tx, kms, keyArn)
    : await openExistingCommunityHkdf(tx, kms, keyArn);
  const { enc, bidx, wrap } = await deriveKeys(hkdf);

  async function live(): Promise<void> {
    let now: { orgId: string; communityId: string };
    try {
      now = await scopeOf(tx);
    } catch {
      throw new Error("community key session is closed");
    }
    if (now.orgId !== scope.orgId || now.communityId !== scope.communityId) {
      throw new Error("community key session is closed");
    }
  }

  async function index(purpose: string, value: string): Promise<Uint8Array> {
    const mac: Uint8Array = await blindIndex(bidx, purpose, new TextEncoder().encode(value));
    return mac;
  }

  async function sealWith(
    key: webcrypto.CryptoKey,
    key_id: string,
    rowId: string,
    label: string,
    value: string,
  ): Promise<Uint8Array> {
    const bytes = await seal(key, key_id, rowId, scope.communityId, label, value);
    if (bytes === null) {
      throw new Error("seal failed");
    }
    return bytes;
  }

  async function openWith(
    key: webcrypto.CryptoKey,
    rowId: string,
    label: string,
    bytes: Uint8Array,
  ): Promise<string> {
    const value = await openField(bytes, key, rowId, scope.communityId, label);
    if (value === null) {
      throw new Error("open failed");
    }
    return value;
  }

  return {
    async seal(input) {
      await live();
      return sealWith(enc, keyId, input.rowId, input.label, input.value);
    },
    async open(input) {
      await live();
      return openWith(enc, input.rowId, input.label, input.bytes);
    },
    async blind(input) {
      await live();
      return index(input.purpose, input.value);
    },
    async contactIndexes(input) {
      await live();
      let emailBidx: Uint8Array | null = null;
      let phoneBidx: Uint8Array | null = null;
      if (input.email !== null) {
        try {
          emailBidx = await index("people.email", normaliseEmail(input.email));
        } catch {
          emailBidx = null;
        }
      }
      if (input.phone !== null) {
        try {
          phoneBidx = await index(
            "people.phone",
            normalisePhone(input.phone.replace(/[()-]/g, "")),
          );
        } catch {
          phoneBidx = null;
        }
      }
      return { emailBidx, phoneBidx };
    },
    async sealUnderNewSubmissionKey(input) {
      await live();
      const submissionKeyId = newId();
      const { blob, childHkdfKey } = await generateAndWrap(wrap, {
        tag: "chub/wrap/v1",
        childKind: "submission",
        childId: uuidToBytes(input.submissionId),
        childKeyId: uuidToBytes(submissionKeyId),
        parentKeyId: uuidToBytes(keyId),
      });
      const keys = await deriveKeys(childHkdfKey);
      const ciphertext = await sealWith(
        keys.enc,
        submissionKeyId,
        input.submissionId,
        input.label,
        input.value,
      );
      return { keyId: submissionKeyId, parentKeyId: keyId, wrapped: blob, ciphertext };
    },
    async openUnderSubmissionKey(input) {
      await live();
      const childHkdfKey = await unwrapKey(input.wrapped, wrap, {
        tag: "chub/wrap/v1",
        childKind: "submission",
        childId: uuidToBytes(input.submissionId),
        childKeyId: uuidToBytes(input.keyId),
        parentKeyId: uuidToBytes(input.parentKeyId),
      });
      const keys = await deriveKeys(childHkdfKey);
      return openWith(keys.enc, input.submissionId, input.label, input.bytes);
    },
  };
}
