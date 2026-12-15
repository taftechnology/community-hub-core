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

import { bootstrapOwner, grantRole, listMembersHoldingPermission } from "../public/index.js";

type Runtime = {
  productOnlyUrl: string;
  passwords: { app: string; platform: string };
};

const RUNTIME = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../../packages/db/test/.runtime.json",
);

const REQUEST_ID = "66666666-6666-4666-8666-666666666666";
const PERMISSION = "enquiries.view";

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

describe("listMembersHoldingPermission", () => {
  it("lists active holders in this community only", async () => {
    const runtime = loadRuntime();
    const platform = createPlaintextPlatformSql(roleUrl(runtime, "platform"));
    const app = createPlaintextAppSql(roleUrl(runtime, "app"));
    const orgA = newId();
    const commA1 = newId();
    const commA2 = newId();
    const orgB = newId();
    const commB1 = newId();
    const ownerA = newId();
    const ownerB = newId();
    const orgAdmin = newId();
    const communityAdmin = newId();
    const plainMember = newId();
    const staffMember = newId();
    const deactivatedHolder = newId();
    const otherCommunityHolder = newId();
    const otherOrgHolder = newId();
    const now = new Date("2026-10-12T00:00:00.000Z");
    const prefix = newId().replaceAll("-", "").slice(-10);
    try {
      await platform.begin(async (tx) => {
        await tx`
          insert into platform.organisations (id, slug, region, kind)
          values
            (${orgA}, ${`mh-a-${prefix}`}, 'au', 'implicit'),
            (${orgB}, ${`mh-b-${prefix}`}, 'au', 'implicit')
        `;
        await tx`
          insert into platform.communities (id, organisation_id, slug, region)
          values
            (${commA1}, ${orgA}, ${`mh-a1-${prefix}`}, 'au'),
            (${commA2}, ${orgA}, ${`mh-a2-${prefix}`}, 'au'),
            (${commB1}, ${orgB}, ${`mh-b1-${prefix}`}, 'au')
        `;
      });

      await withRequest({ requestId: REQUEST_ID }, async () => {
        await withAppTransaction(app, { orgId: orgB, communityId: commB1 }, async (tx) => {
          await bootstrapOwner(tx, { now, userId: ownerB, actorUserId: ownerB });
          await addMember(tx, otherOrgHolder);
          await grantRole(tx, {
            now,
            userId: otherOrgHolder,
            roleKey: "community_admin",
            customRoleId: null,
            actorUserId: ownerB,
          });
        });

        await withAppTransaction(app, { orgId: orgA, communityId: commA1 }, async (tx) => {
          await bootstrapOwner(tx, { now, userId: ownerA, actorUserId: ownerA });
        });

        await withAppTransaction(app, { orgId: orgA, communityId: commA2 }, async (tx) => {
          await addMember(tx, otherCommunityHolder);
          await grantRole(tx, {
            now,
            userId: otherCommunityHolder,
            roleKey: "community_admin",
            customRoleId: null,
            actorUserId: ownerA,
          });
        });

        await withAppTransaction(app, { orgId: orgA, communityId: commA1 }, async (tx) => {
          for (const [userId, roleKey] of [
            [orgAdmin, "org_admin"],
            [communityAdmin, "community_admin"],
            [plainMember, "member"],
            [staffMember, "staff"],
            [deactivatedHolder, "community_admin"],
          ] as const) {
            await addMember(tx, userId);
            await grantRole(tx, {
              now,
              userId,
              roleKey,
              customRoleId: null,
              actorUserId: ownerA,
            });
          }
          await tx`
            update app.organisation_members
            set status = 'deactivated'
            where org_id = current_setting('app.org_id')::uuid
              and user_id = ${deactivatedHolder}::uuid
          `;

          const listed = await listMembersHoldingPermission(tx, PERMISSION);
          expect([...listed].sort()).toEqual([ownerA, orgAdmin, communityAdmin].sort());
          expect(listed).not.toContain(deactivatedHolder);
          expect(listed).not.toContain(plainMember);
          expect(listed).not.toContain(staffMember);
          expect(listed).not.toContain(otherCommunityHolder);
          expect(listed).not.toContain(otherOrgHolder);
        });
      });
    } finally {
      await platform.end({ timeout: 1 });
      await app.end({ timeout: 1 });
    }
  });
});
