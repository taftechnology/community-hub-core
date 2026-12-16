import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";

import { addMember } from "@community-hub/access/testing";
import { applyProductMigrations, newId, withAppTransaction } from "@community-hub/db";
import {
  createPlaintextAppSql,
  createPlaintextDirectSql,
  createPlaintextPlatformSql,
} from "@community-hub/db/plaintext";
import { withRequest } from "@community-hub/kernel";

import { bootstrapOwner, grantRole, listPermissionHolders } from "../public/index.js";

type Runtime = {
  productOnlyUrl: string;
  passwords: { app: string; platform: string };
};

const RUNTIME = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../../packages/db/test/.runtime.json",
);

const REQUEST_ID = "66666666-6666-4666-8666-666666666666";
const NOW = new Date("2026-12-15T00:00:00.000Z");

function loadRuntime(): Runtime {
  return JSON.parse(readFileSync(RUNTIME, "utf8")) as Runtime;
}

function roleUrl(runtime: Runtime, role: "app" | "platform"): string {
  const password = encodeURIComponent(runtime.passwords[role]);
  return `postgres://${role}:${password}@127.0.0.1:5432/hub_product_only`;
}

beforeAll(async () => {
  const runtime = loadRuntime();
  const migration = createPlaintextDirectSql(runtime.productOnlyUrl);
  try {
    await applyProductMigrations(migration);
  } finally {
    await migration.end({ timeout: 1 });
  }
});

describe("listPermissionHolders", () => {
  it("returns the active billing.manage holders of this organisation only", async () => {
    const runtime = loadRuntime();
    const platform = createPlaintextPlatformSql(roleUrl(runtime, "platform"));
    const app = createPlaintextAppSql(roleUrl(runtime, "app"));
    const orgA = newId();
    const communityA = newId();
    const orgB = newId();
    const communityB = newId();
    const ownerA = newId();
    const billingA = newId();
    const auditorA = newId();
    const staffA = newId();
    const gone = newId();
    const ownerB = newId();
    try {
      await platform.begin(async (tx) => {
        await tx`
          insert into platform.organisations (id, slug, region, kind)
          values
            (${orgA}, ${`ph-a-${newId().replaceAll("-", "").slice(-10)}`}, 'au', 'implicit'),
            (${orgB}, ${`ph-b-${newId().replaceAll("-", "").slice(-10)}`}, 'au', 'implicit')
        `;
        await tx`
          insert into platform.communities (id, organisation_id, slug, region)
          values
            (${communityA}, ${orgA}, ${`ph-a-${newId().replaceAll("-", "").slice(-10)}`}, 'au'),
            (${communityB}, ${orgB}, ${`ph-b-${newId().replaceAll("-", "").slice(-10)}`}, 'au')
        `;
      });
      await withRequest({ requestId: REQUEST_ID }, async () => {
        await withAppTransaction(app, { orgId: orgB, communityId: communityB }, async (tx) => {
          await bootstrapOwner(tx, { now: NOW, userId: ownerB, actorUserId: ownerB });
        });
        await withAppTransaction(app, { orgId: orgA, communityId: communityA }, async (tx) => {
          await bootstrapOwner(tx, { now: NOW, userId: ownerA, actorUserId: ownerA });
          for (const [userId, roleKey] of [
            [billingA, "org_billing"],
            [auditorA, "org_auditor"],
            [staffA, "staff"],
            [gone, "org_billing"],
          ] as const) {
            await addMember(tx, userId);
            await grantRole(tx, {
              now: NOW,
              userId,
              roleKey,
              customRoleId: null,
              actorUserId: ownerA,
            });
          }
          await tx`
            update app.organisation_members set status = 'deactivated'
            where user_id = ${gone}::uuid
          `;
        });
        const a = await withAppTransaction(app, { orgId: orgA, communityId: communityA }, (tx) =>
          listPermissionHolders(tx, "billing.manage"),
        );
        expect([...a].sort()).toEqual([ownerA, billingA].sort());
        const view = await withAppTransaction(app, { orgId: orgA, communityId: communityA }, (tx) =>
          listPermissionHolders(tx, "billing.view"),
        );
        expect([...view].sort()).toEqual([ownerA, billingA, auditorA].sort());
        const b = await withAppTransaction(app, { orgId: orgB, communityId: communityB }, (tx) =>
          listPermissionHolders(tx, "billing.manage"),
        );
        expect(b).toEqual([ownerB]);
        expect(
          await withAppTransaction(app, { orgId: orgA, communityId: communityA }, (tx) =>
            listPermissionHolders(tx, "giving.refund"),
          ),
        ).toEqual([ownerA]);
        expect(
          await withAppTransaction(app, { orgId: orgA, communityId: communityA }, (tx) =>
            listPermissionHolders(tx, "no.such.permission"),
          ),
        ).toEqual([]);
      });
    } finally {
      await platform.end({ timeout: 1 });
      await app.end({ timeout: 1 });
    }
  });
});
