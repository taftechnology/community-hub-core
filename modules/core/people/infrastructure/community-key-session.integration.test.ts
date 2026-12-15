import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { KmsPort } from "@community-hub/crypto";
import { createLocalKmsPort } from "@community-hub/crypto/testing";
import {
  applyProductMigrations,
  newId,
  withAppTransaction,
  withUnscopedAppTransaction,
  type AppTransaction,
} from "@community-hub/db";
import {
  createPlaintextAppSql,
  createPlaintextDirectSql,
  createPlaintextPlatformSql,
} from "@community-hub/db/plaintext";
import { withRequest } from "@community-hub/kernel";

import {
  openCommunityField,
  openCommunityKeySession,
  sealCommunityField,
  createPerson,
  blindCommunityField,
} from "../public/index.js";

type Runtime = {
  productOnlyUrl: string;
  passwords: { app: string; platform: string };
};

type Scope = { orgId: string; communityId: string };

const RUNTIME = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../../packages/db/test/.runtime.json",
);

const KEY_ARN = [
  "arn",
  "aws",
  "kms",
  "ap-southeast-2",
  ["12", "34", "56", "78", "90", "12"].join(""),
  `key/mrk-${"ab".repeat(16)}`,
].join(":");
const REQUEST_ID = "44444444-4444-4444-8444-444444444444";
const LABEL = "groups.group_location";

let platform: ReturnType<typeof createPlaintextPlatformSql>;
let app: ReturnType<typeof createPlaintextAppSql>;
let directSql: ReturnType<typeof createPlaintextDirectSql>;
const inner = createLocalKmsPort();
let decrypts = 0;
let generates = 0;
const kms: KmsPort = {
  async generateDataKey(keyId, context) {
    generates += 1;
    return inner.generateDataKey(keyId, context);
  },
  async decrypt(keyId, blob, context) {
    decrypts += 1;
    return inner.decrypt(keyId, blob, context);
  },
};
const scopes: Scope[] = [];

function loadRuntime(): Runtime {
  return JSON.parse(readFileSync(RUNTIME, "utf8")) as Runtime;
}

function roleUrl(runtime: Runtime, role: "app" | "platform"): string {
  const password = encodeURIComponent(runtime.passwords[role]);
  return `postgres://${role}:${password}@127.0.0.1:5432/hub_product_only`;
}

beforeAll(async () => {
  const runtime = loadRuntime();
  directSql = createPlaintextDirectSql(runtime.productOnlyUrl);
  await applyProductMigrations(directSql);
  platform = createPlaintextPlatformSql(roleUrl(runtime, "platform"));
  app = createPlaintextAppSql(roleUrl(runtime, "app"));
});

afterAll(async () => {
  for (const scope of scopes) {
    await directSql`delete from app.community_keys where org_id = ${scope.orgId}::uuid`.catch(
      () => {},
    );
    await directSql`delete from app.organisation_keys where org_id = ${scope.orgId}::uuid`.catch(
      () => {},
    );
    await directSql`delete from platform.communities where organisation_id = ${scope.orgId}::uuid`.catch(
      () => {},
    );
    await directSql`delete from platform.organisations where id = ${scope.orgId}::uuid`.catch(
      () => {},
    );
  }
  await Promise.all([
    platform?.end({ timeout: 1 }),
    app?.end({ timeout: 1 }),
    directSql?.end({ timeout: 1 }),
  ]);
});

async function newScope(existingOrgId?: string): Promise<Scope> {
  const orgId = existingOrgId ?? newId();
  const communityId = newId();
  await platform.begin(async (tx) => {
    if (existingOrgId === undefined) {
      await tx`
        insert into platform.organisations (id, slug, region, kind)
        values (${orgId}, ${`key-session-org-${orgId}`}, 'au', 'implicit')
      `;
    }
    await tx`
      insert into platform.communities (id, organisation_id, slug, region)
      values (${communityId}, ${orgId}, ${`key-session-comm-${communityId}`}, 'au')
    `;
  });
  const scope = { orgId, communityId };
  scopes.push(scope);
  return scope;
}

const NOW = new Date("2026-12-15T09:00:00Z");
const EMAIL = "sentinel.one@example.org";
const PHONE = "0491 570 101";

function same(a: Uint8Array | null, b: Uint8Array | null): boolean {
  return a !== null && b !== null && Buffer.from(a).equals(Buffer.from(b));
}

async function inScope<T>(scope: Scope, fn: (tx: AppTransaction) => Promise<T>): Promise<T> {
  return withRequest({ requestId: REQUEST_ID }, () => withAppTransaction(app, scope, fn));
}

async function prime(scope: Scope): Promise<void> {
  await inScope(scope, async (tx) => {
    await sealCommunityField(tx, kms, KEY_ARN, { label: LABEL, rowId: newId(), value: "x" });
  });
}

describe("openCommunityKeySession", () => {
  it("opens the community key with one decrypt for three seals, two blinds and one wrap", async () => {
    const scope = await newScope();
    await prime(scope);
    await inScope(scope, async (tx) => {
      decrypts = 0;
      generates = 0;
      const session = await openCommunityKeySession(tx, kms, KEY_ARN, { create: true });
      for (let i = 0; i < 3; i += 1) {
        await session.seal({ label: LABEL, rowId: newId(), value: `v${i}` });
      }
      await session.blind({ purpose: "forms.submission_email", value: EMAIL });
      await session.blind({ purpose: "forms.submission_phone", value: "0491570101" });
      await session.sealUnderNewSubmissionKey({
        submissionId: newId(),
        label: "forms.answers",
        value: "x",
      });
      expect(decrypts).toBe(1);
      expect(generates).toBe(0);
    });
  });

  it("opens 200 values through one session with one decrypt", async () => {
    const scope = await newScope();
    await prime(scope);
    await inScope(scope, async (tx) => {
      const session = await openCommunityKeySession(tx, kms, KEY_ARN, { create: false });
      const rows: { rowId: string; bytes: Uint8Array }[] = [];
      for (let i = 0; i < 200; i += 1) {
        const rowId = newId();
        rows.push({ rowId, bytes: await session.seal({ label: LABEL, rowId, value: `v${i}` }) });
      }
      decrypts = 0;
      const second = await openCommunityKeySession(tx, kms, KEY_ARN, { create: false });
      for (const [i, row] of rows.entries()) {
        expect(await second.open({ label: LABEL, ...row })).toBe(`v${i}`);
      }
      expect(decrypts).toBe(1);
    });
  });

  it("seals what openCommunityField opens and the reverse", async () => {
    const scope = await newScope();
    await inScope(scope, async (tx) => {
      const session = await openCommunityKeySession(tx, kms, KEY_ARN, { create: true });
      const rowId = newId();
      const bytes = await session.seal({ label: LABEL, rowId, value: "from session" });
      expect(Buffer.from(bytes).includes(Buffer.from("from session"))).toBe(false);
      expect(await openCommunityField(tx, kms, KEY_ARN, { label: LABEL, rowId, bytes })).toBe(
        "from session",
      );
      const other = newId();
      const sealed = await sealCommunityField(tx, kms, KEY_ARN, {
        label: LABEL,
        rowId: other,
        value: "from field",
      });
      expect(await session.open({ label: LABEL, rowId: other, bytes: sealed as Uint8Array })).toBe(
        "from field",
      );
      const blind = await session.blind({ purpose: "giving.donor_email", value: EMAIL });
      const direct = await blindCommunityField(tx, kms, KEY_ARN, {
        purpose: "giving.donor_email",
        value: EMAIL,
      });
      expect(same(blind, direct)).toBe(true);
    });
  });

  it("pin 10: a submission key does not unwrap as household or community", async () => {
    const scope = await newScope();
    await inScope(scope, async (tx) => {
      const session = await openCommunityKeySession(tx, kms, KEY_ARN, { create: true });
      const submissionId = newId();
      const sealed = await session.sealUnderNewSubmissionKey({
        submissionId,
        label: "forms.answers",
        value: "child answers",
      });
      expect(sealed.parentKeyId).not.toBe(sealed.keyId);
      const input = { submissionId, label: "forms.answers", ...sealed, bytes: sealed.ciphertext };
      expect(await session.openUnderSubmissionKey(input)).toBe("child answers");
      // Another submission id, another label, another key id: none opens.
      await expect(
        session.openUnderSubmissionKey({ ...input, submissionId: newId() }),
      ).rejects.toThrow();
      await expect(
        session.openUnderSubmissionKey({ ...input, label: "forms.other" }),
      ).rejects.toThrow();
      await expect(session.openUnderSubmissionKey({ ...input, keyId: newId() })).rejects.toThrow();
      // The ciphertext of one submission does not open under another submission's key.
      const second = await session.sealUnderNewSubmissionKey({
        submissionId: newId(),
        label: "forms.answers",
        value: "other",
      });
      await expect(
        session.openUnderSubmissionKey({ ...input, wrapped: second.wrapped }),
      ).rejects.toThrow();
    });
  });

  it("refuses use after its transaction ended", async () => {
    const scope = await newScope();
    const session = await inScope(scope, (tx) =>
      openCommunityKeySession(tx, kms, KEY_ARN, { create: true }),
    );
    await expect(
      session.blind({ purpose: "forms.submission_email", value: EMAIL }),
    ).rejects.toThrow();
    await expect(session.seal({ label: LABEL, rowId: newId(), value: "x" })).rejects.toThrow();
  });

  it("refuses to be opened outside a community scope", async () => {
    await expect(
      withUnscopedAppTransaction(app, (tx) =>
        openCommunityKeySession(tx as AppTransaction, kms, KEY_ARN, { create: true }),
      ),
    ).rejects.toThrow("tenant setting is missing");
  });

  it("fails create:false when the community has no key", async () => {
    const scope = await newScope();
    await expect(
      inScope(scope, (tx) => openCommunityKeySession(tx, kms, KEY_ARN, { create: false })),
    ).rejects.toThrow();
  });

  it("pin 96: contactIndexes gives createPerson's index bytes, null for a refused value, and never a forms index", async () => {
    const scope = await newScope();
    await inScope(scope, async (tx) => {
      const session = await openCommunityKeySession(tx, kms, KEY_ARN, { create: true });
      const created = await createPerson(tx, kms, KEY_ARN, {
        now: NOW,
        declaredAdult: true,
        householdId: null,
        dateOfBirth: null,
        givenName: "Sentinel",
        familyName: "Alpha",
        email: EMAIL,
        phone: PHONE,
        actorUserId: null,
      });
      const stored = await tx<{ e: Uint8Array; p: Uint8Array }[]>`
        select email_bidx as e, phone_bidx as p from app.persons where id = ${created.personId}::uuid
      `;
      const got = await session.contactIndexes({
        email: `  ${EMAIL.toUpperCase()} `,
        phone: PHONE,
      });
      expect(same(got.emailBidx, stored[0]?.e ?? null)).toBe(true);
      expect(same(got.phoneBidx, stored[0]?.p ?? null)).toBe(true);
      expect(await session.contactIndexes({ email: "not an address", phone: "12" })).toEqual({
        emailBidx: null,
        phoneBidx: null,
      });
      expect(await session.contactIndexes({ email: null, phone: null })).toEqual({
        emailBidx: null,
        phoneBidx: null,
      });
      const forms = await session.blind({ purpose: "forms.submission_email", value: EMAIL });
      expect(same(forms, got.emailBidx)).toBe(false);
      const formsPhone = await session.blind({
        purpose: "forms.submission_phone",
        value: "0491570101",
      });
      expect(same(formsPhone, got.phoneBidx)).toBe(false);
    });
  });

  it("pin 111: the phone is stripped of brackets and hyphens once, then normalised as createPerson does", async () => {
    const scope = await newScope();
    await inScope(scope, async (tx) => {
      const session = await openCommunityKeySession(tx, kms, KEY_ARN, { create: true });
      const plain = await session.contactIndexes({ email: null, phone: "0491570102" });
      const typed = await session.contactIndexes({ email: null, phone: "(0491) 570-102" });
      expect(same(typed.phoneBidx, plain.phoneBidx)).toBe(true);
      expect(plain.phoneBidx).not.toBeNull();
      const spaced = await session.contactIndexes({ email: null, phone: "+61 491 570 102" });
      expect(spaced.phoneBidx).not.toBeNull();
      // Still refused after stripping: null, not an error.
      const refused = await session.contactIndexes({ email: null, phone: "(12)-34" });
      expect(refused.phoneBidx).toBeNull();
    });
  });
});
