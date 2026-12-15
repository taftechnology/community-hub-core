import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { applyProductMigrations, newId } from "@community-hub/db";
import {
  createPlaintextAppSql,
  createPlaintextDirectSql,
  createPlaintextPlatformSql,
} from "@community-hub/db/plaintext";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createFormRecipients } from "./forms-recipients.js";

const RUNTIME = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../packages/db/test/.runtime.json",
);
type Runtime = { productOnlyUrl: string; passwords: { app: string; platform: string } };
const runtime = JSON.parse(readFileSync(RUNTIME, "utf8")) as Runtime;
const roleUrl = (role: "app" | "platform") =>
  `postgres://${role}:${encodeURIComponent(runtime.passwords[role])}@127.0.0.1:5432/hub_product_only`;

type Scope = { orgId: string; communityId: string };

describe("form recipients are re-checked at send (pin 73)", { timeout: 120_000 }, () => {
  let app: ReturnType<typeof createPlaintextAppSql>;
  let platform: ReturnType<typeof createPlaintextPlatformSql>;
  let direct: ReturnType<typeof createPlaintextDirectSql>;

  beforeAll(async () => {
    direct = createPlaintextDirectSql(runtime.productOnlyUrl);
    await applyProductMigrations(direct);
    app = createPlaintextAppSql(roleUrl("app"));
    platform = createPlaintextPlatformSql(roleUrl("platform"));
  });

  afterAll(async () => {
    await app?.end({ timeout: 1 });
    await platform?.end({ timeout: 1 });
    await direct?.end({ timeout: 1 });
  });

  async function newCommunity(orgId = newId()): Promise<Scope> {
    const communityId = newId();
    const tag = communityId.slice(-12);
    await platform.begin(async (tx) => {
      await tx`
        insert into platform.organisations (id, slug, region, kind)
        values (${orgId}::uuid, ${`rcp-${tag}`}, 'au', 'implicit')
        on conflict (id) do nothing
      `;
      await tx`
        insert into platform.communities (id, organisation_id, slug, region)
        values (${communityId}::uuid, ${orgId}::uuid, ${`rcp-${tag}`}, 'au')
      `;
    });
    return { orgId, communityId };
  }

  async function member(
    scope: Scope,
    status: "active" | "deactivated" = "active",
    grant?: { scope: Scope; roleKey: "community_admin" | "staff" },
  ): Promise<string> {
    const userId = newId();
    await direct.begin(async (tx) => {
      await tx.unsafe("set local role migrator");
      await tx`select set_config('app.org_id', ${scope.orgId}, true)`;
      await tx`
        insert into app.organisation_members (org_id, user_id, source, created_at, status)
        values (${scope.orgId}::uuid, ${userId}::uuid, 'provision', now(), ${status})
      `;
      if (grant !== undefined) {
        await tx`select set_config('app.community_id', ${grant.scope.communityId}, true)`;
        await tx`
          insert into app.community_role_grants (id, org_id, community_id, user_id, role_key)
          values (${newId()}::uuid, ${grant.scope.orgId}::uuid, ${grant.scope.communityId}::uuid,
                  ${userId}::uuid, ${grant.roleKey})
        `;
      }
    });
    return userId;
  }

  function recipients(asked: string[][]) {
    return createFormRecipients({
      checkout: async (_role, run) => run(app as never),
      readEmails: (ids) => {
        asked.push([...ids]);
        return Promise.resolve(new Map(ids.map((id) => [id, `${id.slice(-8)}@example.org`])));
      },
    });
  }

  it("returns only active members who still hold enquiries.view here, and reads addresses for them alone", async () => {
    const here = await newCommunity();
    const sameOrgOther = await newCommunity(here.orgId);
    const elsewhere = await newCommunity();

    const admin = await member(here, "active", { scope: here, roleKey: "community_admin" });
    const staffOnly = await member(here, "active", { scope: here, roleKey: "staff" });
    const noGrant = await member(here);
    const wrongCommunity = await member(here, "active", {
      scope: sameOrgOther,
      roleKey: "community_admin",
    });
    const deactivated = await member(here, "deactivated", {
      scope: here,
      roleKey: "community_admin",
    });
    const strangerOrg = await member(elsewhere, "active", {
      scope: elsewhere,
      roleKey: "community_admin",
    });
    const unknown = newId();

    const asked: string[][] = [];
    const found = await recipients(asked).eligibleRecipients(here, [
      admin,
      staffOnly,
      noGrant,
      wrongCommunity,
      deactivated,
      strangerOrg,
      unknown,
    ]);
    expect(found).toEqual([`${admin.slice(-8)}@example.org`]);
    expect(asked).toEqual([[admin]]);
  });

  it("asks for no address and answers none when nobody is eligible or no id is stored", async () => {
    const here = await newCommunity();
    const staffOnly = await member(here, "active", { scope: here, roleKey: "staff" });
    const asked: string[][] = [];
    expect(await recipients(asked).eligibleRecipients(here, [staffOnly])).toEqual([]);
    expect(await recipients(asked).eligibleRecipients(here, [])).toEqual([]);
    expect(asked).toEqual([]);
  });
});
