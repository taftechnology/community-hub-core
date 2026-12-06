import type { KmsPort } from "@community-hub/crypto";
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
import { createHousehold, createPerson } from "@community-hub/people";

import { cleanScope, loadRuntime, roleUrl } from "./real-scope.js";

export const KEY_ARN = [
  "arn",
  "aws",
  "kms",
  "ap-southeast-2",
  ["12", "34", "56", "78", "90", "12"].join(""),
  `key/mrk-${"ab".repeat(16)}`,
].join(":");

export type Scope = { orgId: string; communityId: string };

// A civil date (YYYY-MM-DD) about `years` years before the real clock, a month on the safe side so
// a person never changes between child and adult while a test runs.
export function aboutYearsAgo(years: number): string {
  const date = new Date();
  date.setUTCFullYear(date.getUTCFullYear() - years);
  date.setUTCDate(date.getUTCDate() - 30);
  return date.toISOString().slice(0, 10);
}

// An in-memory KMS: the keys it wraps are random, so no two test scopes share a key.
export function createTestKms(): KmsPort {
  const store = new Map<string, Uint8Array>();
  return {
    async generateDataKey() {
      const secret = crypto.getRandomValues(new Uint8Array(32));
      const blob = crypto.getRandomValues(new Uint8Array(32));
      store.set(Buffer.from(blob).toString("hex"), new Uint8Array(secret));
      return { plaintext: new Uint8Array(secret), blob };
    },
    async decrypt(_keyId, blob) {
      const secret = store.get(Buffer.from(blob).toString("hex"));
      if (!secret) {
        throw new Error("key not found in test kms");
      }
      return new Uint8Array(secret);
    },
  };
}

export type Harness = {
  app: ReturnType<typeof createPlaintextAppSql>;
  directSql: ReturnType<typeof createPlaintextDirectSql>;
  newScope: () => Promise<Scope>;
  newCommunityIn: (orgId: string) => Promise<Scope>;
  inScope: <T>(scope: Scope, run: (tx: AppTransaction) => Promise<T>) => Promise<T>;
  close: () => Promise<void>;
};

export async function openHarness(prefix: string): Promise<Harness> {
  const runtime = loadRuntime();
  const directSql = createPlaintextDirectSql(runtime.productOnlyUrl);
  await applyProductMigrations(directSql);
  const platform = createPlaintextPlatformSql(roleUrl(runtime, "platform"));
  const app = createPlaintextAppSql(roleUrl(runtime, "app"));
  const scopes: Scope[] = [];
  const requestId = newId();
  return {
    app,
    directSql,
    async newScope() {
      const orgId = newId();
      const communityId = newId();
      await platform.begin(async (tx) => {
        await tx`
          insert into platform.organisations (id, slug, region, kind)
          values (${orgId}, ${`${prefix}-org-${orgId}`}, 'au', 'implicit')
        `;
        await tx`
          insert into platform.communities (id, organisation_id, slug, region)
          values (${communityId}, ${orgId}, ${`${prefix}-comm-${communityId}`}, 'au')
        `;
      });
      const scope = { orgId, communityId };
      scopes.push(scope);
      return scope;
    },
    async newCommunityIn(orgId) {
      const communityId = newId();
      await platform.begin(async (tx) => {
        await tx`
          insert into platform.communities (id, organisation_id, slug, region)
          values (${communityId}, ${orgId}, ${`${prefix}-comm-${communityId}`}, 'au')
        `;
      });
      return { orgId, communityId };
    },
    inScope(scope, run) {
      return withRequest({ requestId }, () => withAppTransaction(app, scope, run));
    },
    async close() {
      for (const scope of scopes) {
        await cleanScope(directSql, scope);
      }
      await Promise.all([
        platform.end({ timeout: 1 }),
        app.end({ timeout: 1 }),
        directSql.end({ timeout: 1 }),
      ]);
    },
  };
}

type PersonSeed = {
  givenName: string;
  familyName: string;
  email?: string | null;
  phone?: string | null;
};

export async function seedHousehold(
  tx: AppTransaction,
  kms: KmsPort,
  actorUserId: string,
  label: string,
): Promise<string> {
  const household = await createHousehold(tx, kms, KEY_ARN, {
    now: new Date(),
    label,
    actorUserId,
  });
  return household.householdId;
}

export async function seedAdult(
  tx: AppTransaction,
  kms: KmsPort,
  actorUserId: string,
  householdId: string | null,
  seed: PersonSeed,
): Promise<string> {
  const created = await createPerson(tx, kms, KEY_ARN, {
    now: new Date(),
    declaredAdult: false,
    householdId,
    dateOfBirth: aboutYearsAgo(40),
    givenName: seed.givenName,
    familyName: seed.familyName,
    email: seed.email ?? null,
    phone: seed.phone ?? null,
    actorUserId,
  });
  return created.personId;
}

export async function seedChild(
  tx: AppTransaction,
  kms: KmsPort,
  actorUserId: string,
  householdId: string,
  seed: PersonSeed,
): Promise<string> {
  const created = await createPerson(tx, kms, KEY_ARN, {
    now: new Date(),
    declaredAdult: false,
    householdId,
    dateOfBirth: aboutYearsAgo(8),
    givenName: seed.givenName,
    familyName: seed.familyName,
    email: null,
    phone: null,
    actorUserId,
  });
  return created.personId;
}
