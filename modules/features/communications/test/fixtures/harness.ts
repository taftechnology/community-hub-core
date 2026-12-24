import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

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

type Runtime = {
  productOnlyUrl: string;
  passwords: { app: string; platform: string };
};

const RUNTIME_PATH = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../../../packages/db/test/.runtime.json",
);

export const KEY_ARN = [
  "arn",
  "aws",
  "kms",
  "ap-southeast-2",
  ["12", "34", "56", "78", "90", "12"].join(""),
  `key/mrk-${"ab".repeat(16)}`,
].join(":");

export type Scope = { orgId: string; communityId: string };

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
  directSql: ReturnType<typeof createPlaintextDirectSql>;
  kms: KmsPort;
  // The app role's pool, for code that opens its own transactions.
  app: ReturnType<typeof createPlaintextAppSql>;
  newScope: () => Promise<Scope>;
  newCommunityIn: (orgId: string) => Promise<Scope>;
  inScope: <T>(scope: Scope, run: (tx: AppTransaction) => Promise<T>) => Promise<T>;
  close: () => Promise<void>;
};

export async function openHarness(prefix: string): Promise<Harness> {
  const runtime = JSON.parse(readFileSync(RUNTIME_PATH, "utf8")) as Runtime;
  const roleUrl = (role: "app" | "platform") =>
    `postgres://${role}:${encodeURIComponent(runtime.passwords[role])}@127.0.0.1:5432/hub_product_only`;
  const directSql = createPlaintextDirectSql(runtime.productOnlyUrl);
  await applyProductMigrations(directSql);
  const platform = createPlaintextPlatformSql(roleUrl("platform"));
  const app = createPlaintextAppSql(roleUrl("app"));
  const orgs = new Set<string>();

  async function newCommunityIn(orgId: string): Promise<Scope> {
    const communityId = newId();
    await platform.begin(async (tx) => {
      await tx`
        insert into platform.communities (id, organisation_id, slug, region)
        values (${communityId}, ${orgId}, ${`${prefix}-comm-${communityId}`}, 'au')
      `;
    });
    return { orgId, communityId };
  }

  return {
    directSql,
    kms: createTestKms(),
    app,
    async newScope() {
      const orgId = newId();
      await platform.begin(async (tx) => {
        await tx`
          insert into platform.organisations (id, slug, region, kind)
          values (${orgId}, ${`${prefix}-org-${orgId}`}, 'au', 'implicit')
        `;
      });
      orgs.add(orgId);
      return newCommunityIn(orgId);
    },
    newCommunityIn,
    inScope(scope, run) {
      return withRequest({ requestId: newId() }, () => withAppTransaction(app, scope, run));
    },
    async close() {
      for (const orgId of orgs) {
        for (const table of [
          "announcements",
          "newsletter_sign_ups",
          "push_recipients",
          "push_devices",
          "broadcast_recipients",
          "broadcasts",
          "email_unsubscribes",
          "person_activity",
          "group_members",
          "groups",
          "audit_events",
          "persons",
          "household_keys",
          "households",
          "community_keys",
          "organisation_keys",
        ]) {
          await directSql`delete from ${directSql(`app.${table}`)} where org_id = ${orgId}::uuid`.catch(
            () => {},
          );
        }
        await directSql`delete from platform.communities where organisation_id = ${orgId}::uuid`.catch(
          () => {},
        );
        await directSql`delete from platform.organisations where id = ${orgId}::uuid`.catch(
          () => {},
        );
      }
      await Promise.all([
        platform.end({ timeout: 1 }),
        app.end({ timeout: 1 }),
        directSql.end({ timeout: 1 }),
      ]);
    },
  };
}
