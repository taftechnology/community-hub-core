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
  type AppTransaction,
} from "@community-hub/db";
import {
  createPlaintextAppSql,
  createPlaintextDirectSql,
  createPlaintextPlatformSql,
} from "@community-hub/db/plaintext";
import { withRequest } from "@community-hub/kernel";

import {
  createHousehold,
  createPerson,
  findAdultByContact,
  openCommunityKeySession,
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

let platform: ReturnType<typeof createPlaintextPlatformSql>;
let app: ReturnType<typeof createPlaintextAppSql>;
let directSql: ReturnType<typeof createPlaintextDirectSql>;
const inner = createLocalKmsPort();
let decrypts = 0;
const kms: KmsPort = {
  async generateDataKey(keyId, context) {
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
        values (${orgId}, ${`find-adult-org-${orgId}`}, 'au', 'implicit')
      `;
    }
    await tx`
      insert into platform.communities (id, organisation_id, slug, region)
      values (${communityId}, ${orgId}, ${`find-adult-comm-${communityId}`}, 'au')
    `;
  });
  const scope = { orgId, communityId };
  scopes.push(scope);
  return scope;
}

const NOW = new Date("2026-12-15T09:00:00Z");
const EMAIL = "sentinel.two@example.org";
const PHONE = "0491 570 111";

async function inScope<T>(scope: Scope, fn: (tx: AppTransaction) => Promise<T>): Promise<T> {
  return withRequest({ requestId: REQUEST_ID }, () => withAppTransaction(app, scope, fn));
}

async function addAdult(tx: AppTransaction, email: string | null, phone: string | null) {
  return createPerson(tx, kms, KEY_ARN, {
    now: NOW,
    declaredAdult: true,
    householdId: null,
    dateOfBirth: null,
    givenName: "Sentinel",
    familyName: "Beta",
    email,
    phone,
    actorUserId: null,
  });
}

describe("findAdultByContact", () => {
  it("finds an adult by the email index and by the phone index, with no KMS call", async () => {
    const scope = await newScope();
    await inScope(scope, async (tx) => {
      const adult = await addAdult(tx, EMAIL, PHONE);
      const session = await openCommunityKeySession(tx, kms, KEY_ARN, { create: false });
      const byEmail = await session.contactIndexes({ email: EMAIL, phone: null });
      const byPhone = await session.contactIndexes({ email: null, phone: PHONE });
      decrypts = 0;
      expect(await findAdultByContact(tx, { emailBidx: byEmail.emailBidx })).toEqual({
        personId: adult.personId,
        hidden: false,
      });
      expect(await findAdultByContact(tx, { phoneBidx: byPhone.phoneBidx })).toEqual({
        personId: adult.personId,
        hidden: false,
      });
      expect(await findAdultByContact(tx, {})).toBeNull();
      expect(await findAdultByContact(tx, { emailBidx: null, phoneBidx: null })).toBeNull();
      expect(decrypts).toBe(0);
    });
  });

  it("pin 66: never finds a minor, even with the same address", async () => {
    const scope = await newScope();
    await inScope(scope, async (tx) => {
      const household = await createHousehold(tx, kms, KEY_ARN, {
        now: NOW,
        label: null,
        actorUserId: null,
      });
      const minor = await createPerson(tx, kms, KEY_ARN, {
        now: NOW,
        declaredAdult: false,
        householdId: household.householdId,
        dateOfBirth: "2012-12-14",
        givenName: "Sentinel",
        familyName: "Gamma",
        email: EMAIL,
        phone: PHONE,
        actorUserId: null,
      });
      expect(minor.isMinor).toBe(true);
      const session = await openCommunityKeySession(tx, kms, KEY_ARN, { create: false });
      const idx = await session.contactIndexes({ email: EMAIL, phone: PHONE });
      const stored = await tx<{ n: number }[]>`
        select count(*)::int as n from app.persons
        where email_bidx = ${idx.emailBidx as Uint8Array} and is_minor = true
      `;
      // A minor's index is household-scoped, so the community index finds nothing either way.
      expect(stored[0]?.n).toBe(0);
      await tx`
        update app.persons set email_bidx = ${idx.emailBidx as Uint8Array}
        where id = ${minor.personId}::uuid
      `;
      expect(await findAdultByContact(tx, { emailBidx: idx.emailBidx })).toBeNull();
      await tx`
        update app.persons set phone_bidx = ${idx.phoneBidx as Uint8Array}
        where id = ${minor.personId}::uuid
      `;
      expect(await findAdultByContact(tx, { phoneBidx: idx.phoneBidx })).toBeNull();
    });
  });

  it("reports a deleted adult as hidden", async () => {
    const scope = await newScope();
    await inScope(scope, async (tx) => {
      const adult = await addAdult(tx, EMAIL, null);
      await tx`
        update app.persons set deleted_at = now(), deleted_by = ${newId()}::uuid
        where id = ${adult.personId}::uuid
      `;
      const session = await openCommunityKeySession(tx, kms, KEY_ARN, { create: false });
      const idx = await session.contactIndexes({ email: EMAIL, phone: null });
      expect(await findAdultByContact(tx, { emailBidx: idx.emailBidx })).toEqual({
        personId: adult.personId,
        hidden: true,
      });
    });
  });

  it("finds nothing in another community or another organisation", async () => {
    const first = await newScope();
    const sameOrg = await newScope(first.orgId);
    const otherOrg = await newScope();
    const idx = await inScope(first, async (tx) => {
      await addAdult(tx, EMAIL, PHONE);
      const session = await openCommunityKeySession(tx, kms, KEY_ARN, { create: false });
      return session.contactIndexes({ email: EMAIL, phone: PHONE });
    });
    for (const scope of [sameOrg, otherOrg]) {
      await inScope(scope, async (tx) => {
        expect(
          await findAdultByContact(tx, { emailBidx: idx.emailBidx, phoneBidx: idx.phoneBidx }),
        ).toBeNull();
      });
    }
    // Even a person with the same stored index bytes in another community is not returned.
    await inScope(sameOrg, async (tx) => {
      const other = await addAdult(tx, "sentinel.three@example.org", null);
      await tx`
        update app.persons set email_bidx = ${idx.emailBidx as Uint8Array}
        where id = ${other.personId}::uuid
      `;
    });
    await inScope(first, async (tx) => {
      const found = await findAdultByContact(tx, { emailBidx: idx.emailBidx });
      expect(found).not.toBeNull();
    });
  });
});
