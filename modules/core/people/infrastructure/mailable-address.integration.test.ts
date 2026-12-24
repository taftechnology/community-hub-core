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
  hidePerson,
  readMailableAddress,
  setPersonStatus,
} from "../public/index.js";

// readMailableAddress: the one address a broadcast is sent to. Only an adult who is active and not
// deleted has one. Fixture people are synthetic.

type Runtime = { productOnlyUrl: string; passwords: { app: string; platform: string } };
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
const NOW = new Date(Date.now() - 3_600_000);

function yearsAgo(years: number): string {
  const date = new Date();
  date.setUTCFullYear(date.getUTCFullYear() - years);
  date.setUTCDate(date.getUTCDate() - 30);
  return date.toISOString().slice(0, 10);
}

let runtime: Runtime;
let app: ReturnType<typeof createPlaintextAppSql>;
let platform: ReturnType<typeof createPlaintextPlatformSql>;
let direct: ReturnType<typeof createPlaintextDirectSql>;
let decrypts = 0;
const base = createLocalKmsPort();
const kms: KmsPort = {
  generateDataKey: (keyId, context) => base.generateDataKey(keyId, context),
  decrypt: (keyId, blob, context) => {
    decrypts += 1;
    return base.decrypt(keyId, blob, context);
  },
};
const actorUserId = newId();
const orgs: string[] = [];

function roleUrl(role: "app" | "platform"): string {
  const password = encodeURIComponent(runtime.passwords[role]);
  return `postgres://${role}:${password}@127.0.0.1:5432/hub_product_only`;
}

async function newScope(): Promise<Scope> {
  const scope = { orgId: newId(), communityId: newId() };
  await platform.begin(async (tx) => {
    await tx`
      insert into platform.organisations (id, slug, region, kind)
      values (${scope.orgId}, ${`ma-org-${scope.orgId}`}, 'au', 'implicit')
    `;
    await tx`
      insert into platform.communities (id, organisation_id, slug, region)
      values (${scope.communityId}, ${scope.orgId}, ${`ma-comm-${scope.communityId}`}, 'au')
    `;
  });
  orgs.push(scope.orgId);
  return scope;
}

function inScope<T>(scope: Scope, run: (tx: AppTransaction) => Promise<T>): Promise<T> {
  return withRequest({ requestId: newId() }, () => withAppTransaction(app, scope, run));
}

function adult(tx: AppTransaction, email: string | null) {
  return createPerson(tx, kms, KEY_ARN, {
    now: NOW,
    declaredAdult: true,
    householdId: null,
    dateOfBirth: null,
    givenName: "Synthetic",
    familyName: "Adult",
    email,
    phone: "0400 555 111",
    actorUserId,
  });
}

beforeAll(async () => {
  runtime = JSON.parse(readFileSync(RUNTIME, "utf8")) as Runtime;
  direct = createPlaintextDirectSql(runtime.productOnlyUrl);
  await applyProductMigrations(direct);
  app = createPlaintextAppSql(roleUrl("app"));
  platform = createPlaintextPlatformSql(roleUrl("platform"));
}, 120_000);

afterAll(async () => {
  for (const orgId of orgs) {
    for (const table of [
      "person_activity",
      "audit_events",
      "persons",
      "household_keys",
      "households",
      "community_keys",
      "organisation_keys",
    ]) {
      await direct`delete from ${direct(`app.${table}`)} where org_id = ${orgId}::uuid`.catch(
        () => {},
      );
    }
    await direct`delete from platform.communities where organisation_id = ${orgId}::uuid`.catch(
      () => {},
    );
    await direct`delete from platform.organisations where id = ${orgId}::uuid`.catch(() => {});
  }
  await Promise.all([
    app.end({ timeout: 1 }),
    platform.end({ timeout: 1 }),
    direct.end({ timeout: 1 }),
  ]);
});

describe("readMailableAddress", () => {
  it("returns an active adult's address with one key unwrap, opening no other field", async () => {
    const scope = await newScope();
    const personId = await inScope(
      scope,
      async (tx) => (await adult(tx, "ada@mail.example.test")).personId,
    );
    // Bytes that cannot be opened: a reader that opened the phone would throw.
    await direct`update app.persons set phone = '\\x00'::bytea where id = ${personId}::uuid`;
    await inScope(scope, async (tx) => {
      const before = decrypts;
      expect(await readMailableAddress(tx, kms, KEY_ARN, { personId })).toBe(
        "ada@mail.example.test",
      );
      expect(decrypts - before).toBe(1);
    });
  });

  it("returns nothing for a child", async () => {
    const scope = await newScope();
    await inScope(scope, async (tx) => {
      const household = await createHousehold(tx, kms, KEY_ARN, {
        now: NOW,
        label: "Quillonwick family",
        actorUserId,
      });
      const child = await createPerson(tx, kms, KEY_ARN, {
        now: NOW,
        declaredAdult: false,
        householdId: household.householdId,
        dateOfBirth: yearsAgo(8),
        givenName: "Synthetic",
        familyName: "Child",
        email: "child@mail.example.test",
        phone: null,
        actorUserId,
      });
      expect(child.isMinor).toBe(true);
      expect(await readMailableAddress(tx, kms, KEY_ARN, { personId: child.personId })).toBeNull();
    });
  });

  it("returns nothing for an Inactive contact", async () => {
    const scope = await newScope();
    await inScope(scope, async (tx) => {
      const { personId } = await adult(tx, "inactive@mail.example.test");
      await setPersonStatus(tx, { personId, version: 1, status: "inactive", actorUserId });
      expect(await readMailableAddress(tx, kms, KEY_ARN, { personId })).toBeNull();
    });
  });

  it("returns nothing for a deleted contact", async () => {
    const scope = await newScope();
    await inScope(scope, async (tx) => {
      const { personId } = await adult(tx, "deleted@mail.example.test");
      await hidePerson(tx, { personId, actorUserId });
      expect(await readMailableAddress(tx, kms, KEY_ARN, { personId })).toBeNull();
    });
  });

  it("returns nothing for a contact with no address, an unknown id or another community's", async () => {
    const scope = await newScope();
    const elsewhere = await newScope();
    const outside = await inScope(
      elsewhere,
      async (tx) => (await adult(tx, "outside@mail.example.test")).personId,
    );
    await inScope(scope, async (tx) => {
      const bare = await adult(tx, null);
      for (const personId of [bare.personId, newId(), outside]) {
        expect(await readMailableAddress(tx, kms, KEY_ARN, { personId })).toBeNull();
      }
    });
  });

  it("refuses an id that is not one", async () => {
    const scope = await newScope();
    await inScope(scope, async (tx) => {
      await expect(
        readMailableAddress(tx, kms, KEY_ARN, { personId: "nobody" }),
      ).rejects.toMatchObject({ code: "invalid_input" });
    });
  });
});
