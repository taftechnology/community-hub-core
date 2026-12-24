import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  createBroadcast,
  itemChanged,
  type AnnouncementSettingInput,
  type BulkMailMessage,
} from "@community-hub/communications";
import { createLocalKmsPort } from "@community-hub/crypto/testing";
import { applyProductMigrations, newId, withAppTransaction } from "@community-hub/db";
import {
  createPlaintextAppSql,
  createPlaintextDirectSql,
  createPlaintextPlatformSql,
} from "@community-hub/db/plaintext";
import { assignPlan, upsertPlan } from "@community-hub/entitlements";
import { addMember, archiveGroup, createGroup, removeMember } from "@community-hub/groups";
import { withRequest } from "@community-hub/kernel";
import { createPerson } from "@community-hub/people";
import { createImplicitOrganisation } from "@community-hub/tenancy";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { createApiBroadcastSender } from "./broadcast-sender.js";
import type { Checkout } from "./checkout.js";

// The sender as the service builds it: suspension, billing, the plan and Community Info are real.
// Fixture people are synthetic.

type Runtime = {
  productOnlyUrl: string;
  passwords: { app: string; platform: string };
};

const RUNTIME = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../packages/db/test/.runtime.json",
);

const KEY_ARN = [
  "arn",
  "aws",
  "kms",
  "ap-southeast-2",
  ["12", "34", "56", "78", "90", "12"].join(""),
  `key/mrk-${"ab".repeat(16)}`,
].join(":");

const actorUserId = newId();
const kms = createLocalKmsPort();

let direct: ReturnType<typeof createPlaintextDirectSql>;
let platform: ReturnType<typeof createPlaintextPlatformSql>;
let appSql: ReturnType<typeof createPlaintextAppSql>;
let platformDown = false;
const planKey = `broadcast_${newId().replaceAll("-", "").slice(-10)}`;
const engagementPlanKey = `announce_${newId().replaceAll("-", "").slice(-10)}`;

const checkout: Checkout<unknown> = async (role, run) => {
  if (role === "platform" && platformDown) {
    throw new Error("synthetic read failure");
  }
  return run(role === "app" ? appSql : platform);
};

beforeAll(async () => {
  const runtime = JSON.parse(readFileSync(RUNTIME, "utf8")) as Runtime;
  const url = (role: "app" | "platform") =>
    `postgres://${role}:${encodeURIComponent(runtime.passwords[role])}@127.0.0.1:5432/hub_product_only`;
  direct = createPlaintextDirectSql(runtime.productOnlyUrl);
  await applyProductMigrations(direct);
  platform = createPlaintextPlatformSql(url("platform"));
  appSql = createPlaintextAppSql(url("app"));
  await upsertPlan(platform, {
    key: planKey,
    entitlements: [{ key: "communications.email", limit: null }],
  });
  await upsertPlan(platform, {
    key: engagementPlanKey,
    entitlements: [
      { key: "communications.email", limit: null },
      { key: "module.engagement", limit: null },
    ],
  });
}, 120_000);

afterAll(async () => {
  await Promise.all([platform?.end(), appSql?.end(), direct?.end()]);
});

beforeEach(async () => {
  platformDown = false;
  // A claim reaches every community, so nothing left by another test may still be due.
  await direct`
    update app.broadcasts set status = 'stopped' where status in ('scheduled', 'sending')
  `;
});

async function world(options: { plan?: boolean | string; profile?: boolean } = {}) {
  const slug = `broadcast-${newId().replaceAll("-", "").slice(-12)}`;
  const created = await createImplicitOrganisation(platform, {
    organisationSlug: slug,
    communitySlug: slug,
  });
  const scope = { orgId: created.organisationId, communityId: created.communityId };
  const at = new Date(Date.now() - 3_600_000);
  if (options.plan !== false) {
    const key = typeof options.plan === "string" ? options.plan : planKey;
    await assignPlan(platform, { organisationId: scope.orgId, planKey: key, now: at });
  }
  const broadcastId = await withRequest({ requestId: newId() }, () =>
    withAppTransaction(appSql, scope, async (tx) => {
      await createPerson(tx, kms, KEY_ARN, {
        now: at,
        declaredAdult: true,
        householdId: null,
        dateOfBirth: null,
        givenName: "Synthetic",
        familyName: "Adult",
        email: "person@mail.example.test",
        phone: null,
        actorUserId,
      });
      const made = await createBroadcast(
        tx,
        { ...scope, userId: actorUserId, kms, keyArn: KEY_ARN, now: at },
        { clientKey: newId(), subject: "Synthetic", body: "Synthetic body", scheduledAt: null },
      );
      return made.id;
    }),
  );
  if (options.profile !== false) {
    await direct`
      insert into app.community_profiles
        (org_id, community_id, site_title, mailing_address, general_email, time_zone, version,
         updated_at, updated_by_user_id)
      values (${scope.orgId}, ${scope.communityId}, 'Synthetic Parish', 'PO Box 1',
        'office@parish.example.test', 'Australia/Sydney', 1, now(), ${actorUserId})
    `;
  }
  return { scope, broadcastId };
}

async function run(overrides: { mail?: (message: BulkMailMessage) => Promise<void> } = {}) {
  const sent: BulkMailMessage[] = [];
  const sender = createApiBroadcastSender({
    checkout,
    kms,
    keyArn: KEY_ARN,
    mail: {
      async send(message) {
        sent.push(message);
        await overrides.mail?.(message);
        return "sent";
      },
    },
    now: () => new Date(),
    unsubscribeBaseUrl: "https://api.example.test",
    mailPerSecond: 50,
    brake: { holds: async () => false, sent: () => undefined },
    items: {
      read: async () => ({ state: "live", title: "Synthetic item", text: "Synthetic item text" }),
    },
    events: { rsvpPersonIds: async () => [], eventExists: async () => false },
  });
  await sender.pass();
  return sent;
}

async function message(broadcastId: string) {
  const [row] = await direct<{ status: string; stop_reason: string | null }[]>`
    select status, stop_reason from app.broadcasts where id = ${broadcastId}::uuid
  `;
  return row;
}

describe("the service's sender", () => {
  it("sends with the community's name, postal address and General email", async () => {
    const { broadcastId } = await world();
    const sent = await run();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      to: "person@mail.example.test",
      fromName: "Synthetic Parish",
      replyTo: "office@parish.example.test",
    });
    expect(sent[0]?.text).toContain("\n\n--\nSynthetic Parish\nPO Box 1\n\nUnsubscribe: ");
    expect(await message(broadcastId)).toEqual({ status: "sent", stop_reason: null });
  });

  it("uses the community's own name and no reply-to before Community Info is saved", async () => {
    const { scope } = await world({ profile: false });
    await direct`
      update platform.communities set name = 'Synthetic Community' where id = ${scope.communityId}
    `;
    const sent = await run();
    expect(sent[0]).toMatchObject({ fromName: "Synthetic Community", replyTo: null });
    expect(sent[0]?.text).toContain("\n\n--\nSynthetic Community\n\nUnsubscribe: ");
  });

  it("has a plain name for a community with none recorded", async () => {
    await world({ profile: false });
    const sent = await run();
    expect(sent[0]?.fromName).toBe("our community");
  });

  it("stops for a suspended community", async () => {
    const { scope, broadcastId } = await world();
    await direct`
      update platform.communities set suspended_at = now(), suspended_reason = 'other'
      where id = ${scope.communityId}
    `;
    expect(await run()).toEqual([]);
    expect(await message(broadcastId)).toEqual({ status: "stopped", stop_reason: "suspended" });
  });

  it("stops for a community that is read-only for billing", async () => {
    const { scope, broadcastId } = await world();
    await direct`
      insert into platform.billing_accounts
        (organisation_id, mode, stripe_customer_id, stripe_subscription_id, stripe_status)
      values (${scope.orgId}, 'self_serve', ${`cus_${scope.orgId}`}, ${`sub_${scope.orgId}`},
        'canceled')
    `;
    expect(await run()).toEqual([]);
    expect(await message(broadcastId)).toEqual({ status: "stopped", stop_reason: "read_only" });
  });

  it("stops for a plan without email", async () => {
    const { broadcastId } = await world({ plan: false });
    expect(await run()).toEqual([]);
    expect(await message(broadcastId)).toEqual({ status: "stopped", stop_reason: "no_plan" });
  });

  it("doesn't stop a message when it can't tell", async () => {
    const { broadcastId } = await world();
    platformDown = true;
    await expect(run()).rejects.toThrow("synthetic read failure");
    expect(await message(broadcastId)).toEqual({ status: "scheduled", stop_reason: null });
  });
});

const inScope = <T>(scope: { orgId: string; communityId: string }, work: Scoped<T>) =>
  withRequest({ requestId: newId() }, () => withAppTransaction(appSql, scope, work));

type Scoped<T> = Parameters<typeof withAppTransaction<T>>[2];

describe("an announcement from the service's sender", () => {
  // The broadcast world() makes is stopped first, so only the announcement is due.
  async function announced(plan: string, setting: (ids: Groups) => AnnouncementSettingInput) {
    const made = await world({ plan });
    const { scope } = made;
    await direct`update app.broadcasts set status = 'stopped' where org_id = ${scope.orgId}`;
    const groups = await inScope(scope, async (tx) => {
      const at = new Date(Date.now() - 3_600_000);
      const person = async (name: string) =>
        (
          await createPerson(tx, kms, KEY_ARN, {
            now: at,
            declaredAdult: true,
            householdId: null,
            dateOfBirth: null,
            givenName: "Synthetic",
            familyName: "Member",
            email: `${name}@mail.example.test`,
            phone: null,
            actorUserId,
          })
        ).personId;
      const group = async (name: string, members: string[]) => {
        const created = await createGroup(tx, { name, kind: "group", now: at, actorUserId });
        for (const personId of members) {
          await addMember(tx, kms, KEY_ARN, {
            groupId: created.id,
            personId,
            now: at,
            actorUserId,
            childView: "presence",
          });
        }
        return created.id;
      };
      const first = await person("first");
      const second = await person("second");
      const old = await person("old");
      const active = await group("Active", [first, second]);
      const archived = await group("Archived", [old]);
      await archiveGroup(tx, archived, { now: at, actorUserId });
      return { active, archived, first, second };
    });
    const at = new Date(Date.now() - 60_000);
    await inScope(scope, (tx) =>
      itemChanged(tx, scope, {
        type: "bulletin",
        id: newId(),
        wasLive: false,
        liveAt: at,
        wasDueAt: null,
        over: false,
        actorUserId,
        setting: setting(groups),
        pushEnabled: false,
        now: at,
      }),
    );
    const [row] = await direct<{ id: string }[]>`
      select id::text as id from app.broadcasts
      where org_id = ${scope.orgId} and kind = 'announcement'
    `;
    return { scope, groups, broadcastId: row!.id };
  }

  type Groups = { active: string; archived: string; first: string; second: string };

  const addresses = (sent: BulkMailMessage[]) => sent.map((m) => m.to).sort();

  it("needs the engagement module in the plan", async () => {
    const { broadcastId } = await announced(planKey, () => ({ email: true }));
    expect(await run()).toEqual([]);
    expect(await message(broadcastId)).toEqual({ status: "stopped", stop_reason: "no_plan" });
  });

  it("reaches the members of active groups, and nobody through an archived one", async () => {
    await announced(engagementPlanKey, () => ({ email: true, audience: "all_groups", ids: [] }));
    expect(addresses(await run())).toEqual(["first@mail.example.test", "second@mail.example.test"]);

    const chosen = await announced(engagementPlanKey, (groups) => ({
      email: true,
      audience: "groups",
      ids: [groups.archived],
    }));
    expect(await run()).toEqual([]);
    expect(await message(chosen.broadcastId)).toEqual({ status: "sent", stop_reason: null });
  });

  it("doesn't email a member removed from the group after the list was made", async () => {
    const { scope, groups } = await announced(engagementPlanKey, (ids) => ({
      email: true,
      audience: "groups",
      ids: [ids.active],
    }));
    const sent = await run({
      mail: async () => {
        await inScope(scope, (tx) =>
          removeMember(tx, {
            groupId: groups.active,
            personId: groups.second,
            now: new Date(),
            actorUserId,
            childView: "presence",
          }),
        );
      },
    });
    expect(addresses(sent)).toEqual(["first@mail.example.test"]);
  });
});
