import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createBroadcast, type BulkMailMessage } from "@community-hub/communications";
import { createLocalKmsPort } from "@community-hub/crypto/testing";
import { applyProductMigrations, newId, withAppTransaction } from "@community-hub/db";
import {
  createPlaintextAppSql,
  createPlaintextDirectSql,
  createPlaintextPlatformSql,
} from "@community-hub/db/plaintext";
import { assignPlan, upsertPlan } from "@community-hub/entitlements";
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

async function world(options: { plan?: boolean; profile?: boolean } = {}) {
  const slug = `broadcast-${newId().replaceAll("-", "").slice(-12)}`;
  const created = await createImplicitOrganisation(platform, {
    organisationSlug: slug,
    communitySlug: slug,
  });
  const scope = { orgId: created.organisationId, communityId: created.communityId };
  const at = new Date(Date.now() - 3_600_000);
  if (options.plan !== false) {
    await assignPlan(platform, { organisationId: scope.orgId, planKey, now: at });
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

async function run() {
  const sent: BulkMailMessage[] = [];
  const sender = createApiBroadcastSender({
    checkout,
    kms,
    keyArn: KEY_ARN,
    mail: {
      async send(message) {
        sent.push(message);
        return "sent";
      },
    },
    now: () => new Date(),
    unsubscribeBaseUrl: "https://api.example.test",
    mailPerSecond: 50,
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
