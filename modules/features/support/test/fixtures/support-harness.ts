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

import type { SupportContext } from "../../public/index.js";

type Runtime = {
  productOnlyUrl: string;
  passwords: { app: string; identity: string; platform: string };
};

const RUNTIME_PATH = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../../../packages/db/test/.runtime.json",
);

function loadRuntime(): Runtime {
  return JSON.parse(readFileSync(RUNTIME_PATH, "utf8")) as Runtime;
}

function roleUrl(runtime: Runtime, role: "app" | "identity" | "platform"): string {
  const password = encodeURIComponent(runtime.passwords[role]);
  return `postgres://${role}:${password}@127.0.0.1:5432/hub_product_only`;
}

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
  app: ReturnType<typeof createPlaintextAppSql>;
  directSql: ReturnType<typeof createPlaintextDirectSql>;
  kms: KmsPort;
  newScope: () => Promise<Scope>;
  newCommunityIn: (orgId: string) => Promise<Scope>;
  inScope: <T>(scope: Scope, run: (tx: AppTransaction) => Promise<T>) => Promise<T>;
  ctx: (scope: Scope, userId: string, now: Date, extra?: Partial<SupportContext>) => SupportContext;
  close: () => Promise<void>;
};

export async function openHarness(prefix: string): Promise<Harness> {
  const runtime = loadRuntime();
  const directSql = createPlaintextDirectSql(runtime.productOnlyUrl);
  await applyProductMigrations(directSql);
  const platform = createPlaintextPlatformSql(roleUrl(runtime, "platform"));
  const app = createPlaintextAppSql(roleUrl(runtime, "app"));
  const kms = createTestKms();
  const scopes: Scope[] = [];
  const requestId = newId();
  return {
    app,
    directSql,
    kms,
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
      const scope = { orgId, communityId };
      scopes.push(scope);
      return scope;
    },
    inScope(scope, run) {
      return withRequest({ requestId }, () => withAppTransaction(app, scope, run));
    },
    ctx(scope, userId, now, extra = {}) {
      return {
        orgId: scope.orgId,
        communityId: scope.communityId,
        userId,
        kms,
        keyArn: KEY_ARN,
        now,
        ...extra,
      };
    },
    async close() {
      const orgs = [...new Set(scopes.map((scope) => scope.orgId))];
      for (const orgId of orgs) {
        const clean = async (statement: Promise<unknown>) => {
          await statement.catch(() => {});
        };
        await clean(
          directSql`delete from app.support_request_messages where org_id = ${orgId}::uuid`,
        );
        await clean(directSql`delete from app.support_requests where org_id = ${orgId}::uuid`);
        await clean(directSql`delete from app.community_keys where org_id = ${orgId}::uuid`);
        await clean(directSql`delete from app.organisation_keys where org_id = ${orgId}::uuid`);
        await clean(directSql`delete from app.audit_events where org_id = ${orgId}::uuid`);
        await clean(
          directSql`delete from platform.communities where organisation_id = ${orgId}::uuid`,
        );
        await clean(directSql`delete from platform.organisations where id = ${orgId}::uuid`);
      }
      await Promise.all([
        platform.end({ timeout: 1 }),
        app.end({ timeout: 1 }),
        directSql.end({ timeout: 1 }),
      ]);
    },
  };
}
