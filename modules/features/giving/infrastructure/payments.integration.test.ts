import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { applyProductMigrations, newId, withAppTransaction } from "@community-hub/db";
import { createPlaintextAppSql, createPlaintextDirectSql } from "@community-hub/db/plaintext";

import { CheckoutRefusal } from "../domain/checkout.js";
import {
  checkGiftIn,
  createPaymentsRepository,
  paymentsReadyIn,
  type CheckGiftInput,
} from "./payments.js";

const RUNTIME = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../../packages/db/test/.runtime.json",
);

type Runtime = {
  productOnlyUrl: string;
  passwords: { app: string; identity: string; platform: string };
};

const runtime = JSON.parse(readFileSync(RUNTIME, "utf8")) as Runtime;
const appUrl = `postgres://app:${encodeURIComponent(runtime.passwords.app)}@127.0.0.1:5432/hub_product_only`;

type Direct = ReturnType<typeof createPlaintextDirectSql>;
type AppSql = ReturnType<typeof createPlaintextAppSql>;

let direct: Direct;
let appSql: AppSql;

beforeAll(async () => {
  direct = createPlaintextDirectSql(runtime.productOnlyUrl);
  await applyProductMigrations(direct);
  appSql = createPlaintextAppSql(appUrl);
});

afterAll(async () => {
  await appSql.end({ timeout: 1 });
  await direct.end({ timeout: 1 });
});

type Scope = { orgId: string; communityId: string };

// 13:00 on 14 Dec 2026 in Sydney.
const NOW = new Date("2026-12-14T02:00:00Z");
const AUTHOR = newId();

async function makeScope(
  settings: { account?: string | null; status?: string } | null = {},
): Promise<Scope> {
  const orgId = newId();
  const communityId = newId();
  const tag = newId().replaceAll("-", "").slice(-12);
  await direct`insert into platform.organisations (id, slug, region, kind) values (${orgId}, ${`pay-o-${tag}`}, 'au', 'implicit')`;
  await direct`insert into platform.communities (id, organisation_id, slug, region) values (${communityId}, ${orgId}, ${`pay-c-${tag}`}, 'au')`;
  if (settings !== null) {
    await direct`
      insert into app.giving_settings (org_id, community_id, provider_account_id, account_status)
      values (${orgId}, ${communityId},
              ${settings.account === undefined ? "acct_synthetic" : settings.account},
              ${settings.status ?? "ready"})
    `;
  }
  return { orgId, communityId };
}

async function plantCampaign(
  scope: Scope,
  options: {
    slug?: string;
    status?: string;
    endDate?: string;
    deleted?: boolean;
    recurring?: boolean;
  } = {},
): Promise<string> {
  const id = newId();
  const splits = JSON.stringify([
    { name: "Tiles", description: null, iconFileId: null },
    { name: "Gutters", description: null, iconFileId: null },
  ]);
  await direct`
    insert into app.giving_campaigns
      (org_id, community_id, id, title, description, slug, status, end_date, allow_recurring,
       splits, author_user_id, created_at, updated_at, deleted_at)
    values
      (${scope.orgId}, ${scope.communityId}, ${id}, 'Roof fund', 'Mend the roof',
       ${options.slug ?? `roof-${id}`}, ${options.status ?? "active"},
       ${options.endDate ?? null}::date, ${options.recurring ?? false},
       ${splits}::text::jsonb, ${AUTHOR}, now(), now(),
       ${options.deleted === true ? "2026-12-01T00:00:00Z" : null}::timestamptz)
  `;
  return id;
}

const gift = (campaign: string, over: Partial<CheckGiftInput> = {}): CheckGiftInput => ({
  campaign,
  amountCents: 2000,
  frequency: "once",
  splits: undefined,
  stripeEmailsOff: true,
  ...over,
});

const repo = () => createPaymentsRepository({ sql: appSql, now: () => NOW });

async function refusalOf(run: () => Promise<unknown>): Promise<string> {
  try {
    await run();
  } catch (error) {
    if (error instanceof CheckoutRefusal) {
      return error.code;
    }
    throw error;
  }
  return "none";
}

async function rowsWritten(scope: Scope): Promise<number> {
  const rows = await direct<{ n: number }[]>`
    select (
      (select count(*) from app.payments where community_id = ${scope.communityId}) +
      (select count(*) from app.donations where community_id = ${scope.communityId})
    )::int as n
  `;
  return rows[0]?.n ?? -1;
}

describe("checking a gift without writing", () => {
  it("answers the campaign's title and split names, by id or slug, and writes no row", async () => {
    const scope = await makeScope();
    const id = await plantCampaign(scope, { slug: "roof", recurring: true });
    const expected = { campaignTitle: "Roof fund", splitNames: ["Tiles", "Gutters"] };
    expect(await repo().checkGift(scope, gift(id))).toEqual(expected);
    expect(
      await repo().checkGift(
        scope,
        gift("roof", {
          frequency: "month",
          splits: [
            { name: "Tiles", cents: 1500 },
            { name: "Gutters", cents: 500 },
          ],
        }),
      ),
    ).toEqual(expected);
    expect(
      await withAppTransaction(appSql, scope, (tx) => checkGiftIn(tx, scope, gift(id), NOW)),
    ).toEqual(expected);
    expect(await rowsWritten(scope)).toBe(0);
  });

  it("gives each refusal, the same one the checkout gives, and writes no row", async () => {
    const scope = await makeScope();
    const open = await plantCampaign(scope);
    const inactive = await plantCampaign(scope, { status: "inactive" });
    const ended = await plantCampaign(scope, { endDate: "2026-12-13" });
    const deleted = await plantCampaign(scope, { deleted: true });
    const elsewhere = await plantCampaign(await makeScope());
    const cases: [CheckGiftInput, string][] = [
      [gift(newId()), "campaign_not_found"],
      [gift("no-such-slug"), "campaign_not_found"],
      [gift(deleted), "campaign_not_found"],
      [gift(elsewhere), "campaign_not_found"],
      [gift(inactive), "campaign_closed"],
      [gift(ended), "campaign_closed"],
      [gift(open, { stripeEmailsOff: false }), "payments_not_ready"],
      [gift(open, { amountCents: 99 }), "amount_out_of_range"],
      [gift(open, { amountCents: 10_000_001 }), "amount_out_of_range"],
      [gift(open, { frequency: "week" }), "recurring_not_allowed"],
      [gift(open, { splits: [{ name: "Tiles", cents: 100 }] }), "splits_invalid"],
      [gift(open, { splits: [{ name: "Bells", cents: 2000 }] }), "splits_invalid"],
    ];
    for (const [input, code] of cases) {
      expect(await refusalOf(() => repo().checkGift(scope, input))).toBe(code);
      expect(
        await refusalOf(() => repo().openCheckout(scope, { ...input, anonymous: false })),
      ).toBe(code);
    }
    expect(await rowsWritten(scope)).toBe(0);
  });

  it("says payments are ready only with a ready account and Stripe's donor emails off", async () => {
    const ready = await makeScope();
    const notReady = [
      await makeScope(null),
      await makeScope({ status: "in_progress" }),
      await makeScope({ status: "restricted" }),
      await makeScope({ account: null }),
    ];
    const inTx = (scope: Scope, off: boolean) =>
      withAppTransaction(appSql, scope, (tx) => paymentsReadyIn(tx, scope, off));
    expect(await repo().paymentsReady(ready, true)).toBe(true);
    expect(await inTx(ready, true)).toBe(true);
    expect(await repo().paymentsReady(ready, false)).toBe(false);
    for (const scope of notReady) {
      expect(await repo().paymentsReady(scope, true)).toBe(false);
      expect(await inTx(scope, true)).toBe(false);
      const id = await plantCampaign(scope);
      expect(await refusalOf(() => repo().checkGift(scope, gift(id)))).toBe("payments_not_ready");
      expect(await rowsWritten(scope)).toBe(0);
    }
  });
});
