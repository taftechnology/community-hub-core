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
  adultAddressInUse,
  createHousehold,
  createPerson,
  findVisibleAdultByEmail,
  findVisibleAdultById,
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
const NOW = new Date("2026-12-17T09:00:00Z");
const EMAIL = "member.one@example.org";
const PHONE = "0491 570 222";

let platform: ReturnType<typeof createPlaintextPlatformSql>;
let app: ReturnType<typeof createPlaintextAppSql>;
let directSql: ReturnType<typeof createPlaintextDirectSql>;
const kms: KmsPort = createLocalKmsPort();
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

async function newScope(): Promise<Scope> {
  const orgId = newId();
  const communityId = newId();
  await platform.begin(async (tx) => {
    await tx`
      insert into platform.organisations (id, slug, region, kind)
      values (${orgId}, ${`by-email-org-${orgId}`}, 'au', 'implicit')
    `;
    await tx`
      insert into platform.communities (id, organisation_id, slug, region)
      values (${communityId}, ${orgId}, ${`by-email-comm-${communityId}`}, 'au')
    `;
  });
  const scope = { orgId, communityId };
  scopes.push(scope);
  return scope;
}

async function inScope<T>(scope: Scope, fn: (tx: AppTransaction) => Promise<T>): Promise<T> {
  return withRequest({ requestId: REQUEST_ID }, () => withAppTransaction(app, scope, fn));
}

async function addAdult(tx: AppTransaction, email: string | null, phone: string | null) {
  return createPerson(tx, kms, KEY_ARN, {
    now: NOW,
    declaredAdult: true,
    householdId: null,
    dateOfBirth: null,
    givenName: "Ada",
    familyName: "Member",
    email,
    phone,
    actorUserId: null,
    source: "mobile_app",
  });
}

async function indexes(tx: AppTransaction, email: string | null, phone: string | null) {
  const session = await openCommunityKeySession(tx, kms, KEY_ARN, { create: false });
  return session.contactIndexes({ email, phone });
}

describe("findVisibleAdultByEmail", () => {
  it("finds a visible adult by the address index, with the clear names", async () => {
    const scope = await newScope();
    await inScope(scope, async (tx) => {
      const adult = await addAdult(tx, EMAIL, PHONE);
      const idx = await indexes(tx, EMAIL, null);
      expect(await findVisibleAdultByEmail(tx, { emailBidx: idx.emailBidx as Uint8Array })).toEqual(
        {
          personId: adult.personId,
          givenName: "Ada",
          familyName: "Member",
        },
      );
      expect(await findVisibleAdultById(tx, adult.personId)).toEqual({
        personId: adult.personId,
        givenName: "Ada",
        familyName: "Member",
      });
    });
  });

  it("does not find a contact by its phone alone", async () => {
    const scope = await newScope();
    await inScope(scope, async (tx) => {
      await addAdult(tx, null, PHONE);
      const stranger = await indexes(tx, "other.person@example.org", PHONE);
      expect(
        await findVisibleAdultByEmail(tx, { emailBidx: stranger.emailBidx as Uint8Array }),
      ).toBeNull();
    });
  });

  it("does not find a hidden contact, but the address is still in use", async () => {
    const scope = await newScope();
    await inScope(scope, async (tx) => {
      const adult = await addAdult(tx, EMAIL, null);
      const idx = await indexes(tx, EMAIL, null);
      await tx`
        update app.persons set deleted_at = now(), deleted_by = ${newId()}
        where id = ${adult.personId}::uuid
      `;
      expect(
        await findVisibleAdultByEmail(tx, { emailBidx: idx.emailBidx as Uint8Array }),
      ).toBeNull();
      expect(await findVisibleAdultById(tx, adult.personId)).toBeNull();
      expect(await adultAddressInUse(tx, { emailBidx: idx.emailBidx as Uint8Array })).toBe(true);
    });
  });

  it("never finds a minor, even when a minor row carries the same index", async () => {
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
        givenName: "Kid",
        familyName: "Member",
        email: EMAIL,
        phone: null,
        actorUserId: null,
      });
      expect(minor.isMinor).toBe(true);
      const idx = await indexes(tx, EMAIL, null);
      await tx`
        update app.persons set email_bidx = ${idx.emailBidx as Uint8Array}
        where id = ${minor.personId}::uuid
      `;
      expect(
        await findVisibleAdultByEmail(tx, { emailBidx: idx.emailBidx as Uint8Array }),
      ).toBeNull();
      expect(await findVisibleAdultById(tx, minor.personId)).toBeNull();
      expect(await adultAddressInUse(tx, { emailBidx: idx.emailBidx as Uint8Array })).toBe(false);
    });
  });

  it("finds nothing in another community", async () => {
    const one = await newScope();
    const two = await newScope();
    const adult = await inScope(one, (tx) => addAdult(tx, EMAIL, null));
    await inScope(two, async (tx) => {
      await addAdult(tx, "someone.else@example.org", null);
      const idx = await indexes(tx, EMAIL, null);
      expect(
        await findVisibleAdultByEmail(tx, { emailBidx: idx.emailBidx as Uint8Array }),
      ).toBeNull();
      expect(await findVisibleAdultById(tx, adult.personId)).toBeNull();
    });
  });
});
