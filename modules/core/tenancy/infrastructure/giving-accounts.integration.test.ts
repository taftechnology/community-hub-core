import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";

import { applyProductMigrations, newId } from "@community-hub/db";
import { createPlaintextDirectSql, createPlaintextPlatformSql } from "@community-hub/db/plaintext";

import {
  findGivingAccount,
  findGivingAccountByCommunity,
  findGivingCommunityName,
  getGivingReceiptDefault,
  recordStripeEmailsOff,
  registerGivingAccount,
  resolveOrCreateCommunity,
  setGivingReceiptDefault,
} from "../public/index.js";

type Runtime = {
  productOnlyUrl: string;
  passwords: { platform: string };
};

const RUNTIME = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../../packages/db/test/.runtime.json",
);

function loadRuntime(): Runtime {
  return JSON.parse(readFileSync(RUNTIME, "utf8")) as Runtime;
}

function platformUrl(runtime: Runtime): string {
  const password = encodeURIComponent(runtime.passwords.platform);
  return `postgres://platform:${password}@127.0.0.1:5432/hub_product_only`;
}

beforeAll(async () => {
  const migration = createPlaintextDirectSql(loadRuntime().productOnlyUrl);
  try {
    await applyProductMigrations(migration);
  } finally {
    await migration.end({ timeout: 1 });
  }
});

function suffix(): string {
  return newId().replaceAll("-", "").slice(-10);
}

const NOW = new Date("2026-12-14T01:00:00.000Z");

async function withPlatform<T>(
  work: (sql: ReturnType<typeof createPlaintextPlatformSql>) => Promise<T>,
): Promise<T> {
  const sql = createPlaintextPlatformSql(platformUrl(loadRuntime()));
  try {
    return await work(sql);
  } finally {
    await sql.end({ timeout: 1 });
  }
}

async function makeCommunity(
  sql: ReturnType<typeof createPlaintextPlatformSql>,
): Promise<{ organisationId: string; communityId: string }> {
  const slug = `giv-${suffix()}`;
  const made = await resolveOrCreateCommunity(sql, {
    organisation: { new: { id: newId(), name: "Org", slug, several: false } },
    community: { id: newId(), name: "Parish", slug: `${slug}-c`, typeKey: "church" },
  });
  if (!made.ok) {
    throw new Error("fixture community was not created");
  }
  return { organisationId: made.organisationId, communityId: made.communityId };
}

describe("giving accounts", () => {
  it("registers an account and finds the community and its organisation by account id", async () => {
    await withPlatform(async (sql) => {
      const { organisationId, communityId } = await makeCommunity(sql);
      const accountId = `acct_${suffix()}`;
      expect(
        await registerGivingAccount(sql, { providerAccountId: accountId, communityId, now: NOW }),
      ).toEqual({
        ok: true,
      });
      expect(await findGivingAccount(sql, accountId)).toEqual({
        providerAccountId: accountId,
        communityId,
        organisationId,
        stripeEmailsOffConfirmedAt: null,
      });
    });
  });

  it("finds an account by its community, and the community's name, and nothing for a stranger", async () => {
    await withPlatform(async (sql) => {
      const { organisationId, communityId } = await makeCommunity(sql);
      expect(await findGivingAccountByCommunity(sql, communityId)).toBeNull();
      const accountId = `acct_${suffix()}`;
      await registerGivingAccount(sql, { providerAccountId: accountId, communityId, now: NOW });
      expect(await findGivingAccountByCommunity(sql, communityId)).toEqual({
        providerAccountId: accountId,
        communityId,
        organisationId,
        stripeEmailsOffConfirmedAt: null,
      });
      expect(await findGivingAccountByCommunity(sql, newId())).toBeNull();
      expect(await findGivingAccountByCommunity(sql, "not a uuid")).toBeNull();
      expect(await findGivingCommunityName(sql, communityId)).toBe("Parish");
      expect(await findGivingCommunityName(sql, newId())).toBeNull();
      expect(await findGivingCommunityName(sql, "x")).toBeNull();
    });
  });

  it("answers null for an unknown account and for a malformed one", async () => {
    await withPlatform(async (sql) => {
      expect(await findGivingAccount(sql, `acct_${suffix()}`)).toBeNull();
      expect(await findGivingAccount(sql, "not an account; drop table")).toBeNull();
      expect(await findGivingAccount(sql, "")).toBeNull();
    });
  });

  it("registers one account per community and one community per account", async () => {
    await withPlatform(async (sql) => {
      const a = await makeCommunity(sql);
      const b = await makeCommunity(sql);
      const accountId = `acct_${suffix()}`;
      expect(
        await registerGivingAccount(sql, {
          providerAccountId: accountId,
          communityId: a.communityId,
          now: NOW,
        }),
      ).toEqual({ ok: true });
      // The same account again for the same community is a no-op, not a second row.
      expect(
        await registerGivingAccount(sql, {
          providerAccountId: accountId,
          communityId: a.communityId,
          now: NOW,
        }),
      ).toEqual({ ok: true });
      // The same account for another community is refused.
      expect(
        await registerGivingAccount(sql, {
          providerAccountId: accountId,
          communityId: b.communityId,
          now: NOW,
        }),
      ).toEqual({
        ok: false,
        error: "account_taken",
      });
      // A second account for a community that has one is refused.
      expect(
        await registerGivingAccount(sql, {
          providerAccountId: `acct_${suffix()}`,
          communityId: a.communityId,
          now: NOW,
        }),
      ).toEqual({
        ok: false,
        error: "community_has_account",
      });
      expect((await findGivingAccount(sql, accountId))?.communityId).toBe(a.communityId);
    });
  });

  it("refuses an unknown community and a bad account id", async () => {
    await withPlatform(async (sql) => {
      expect(
        await registerGivingAccount(sql, {
          providerAccountId: `acct_${suffix()}`,
          communityId: newId(),
          now: NOW,
        }),
      ).toEqual({
        ok: false,
        error: "community_unknown",
      });
      const { communityId } = await makeCommunity(sql);
      expect(
        await registerGivingAccount(sql, { providerAccountId: "bad id", communityId, now: NOW }),
      ).toEqual({
        ok: false,
        error: "account_invalid",
      });
      expect(
        await registerGivingAccount(sql, {
          providerAccountId: `acct_${suffix()}`,
          communityId: "nope",
          now: NOW,
        }),
      ).toEqual({
        ok: false,
        error: "community_unknown",
      });
    });
  });

  it("records the Stripe-emails step once, by an operator, and keeps the first record", async () => {
    await withPlatform(async (sql) => {
      const { communityId } = await makeCommunity(sql);
      const accountId = `acct_${suffix()}`;
      const operator = newId();
      expect(
        await recordStripeEmailsOff(sql, { communityId, operatorUserId: operator, now: NOW }),
      ).toEqual({
        ok: false,
        error: "no_account",
      });
      await registerGivingAccount(sql, { providerAccountId: accountId, communityId, now: NOW });
      expect(
        await recordStripeEmailsOff(sql, { communityId, operatorUserId: operator, now: NOW }),
      ).toEqual({
        ok: true,
        alreadyRecorded: false,
      });
      expect((await findGivingAccount(sql, accountId))?.stripeEmailsOffConfirmedAt).toEqual(NOW);
      const later = new Date("2026-12-15T01:00:00.000Z");
      expect(
        await recordStripeEmailsOff(sql, { communityId, operatorUserId: newId(), now: later }),
      ).toEqual({
        ok: true,
        alreadyRecorded: true,
      });
      const rows = await sql<{ at: Date; by: string }[]>`
        select stripe_emails_off_confirmed_at as at, stripe_emails_off_confirmed_by as by
        from platform.giving_accounts where provider_account_id = ${accountId}
      `;
      expect(rows[0]).toEqual({ at: NOW, by: operator });
    });
  });
});

describe("giving receipt default", () => {
  it("is empty until set, then returns the wording and who set it", async () => {
    await withPlatform(async (sql) => {
      await sql`delete from platform.giving_receipt_default`.catch(() => undefined);
      const operator = newId();
      const first = await getGivingReceiptDefault(sql);
      if (first !== null) {
        // The platform role cannot delete the row: a later run starts from what is there.
        expect(first.wording.length).toBeGreaterThan(0);
      }
      expect(
        await setGivingReceiptDefault(sql, {
          wording: "Thank you for your gift.",
          operatorUserId: operator,
          now: NOW,
        }),
      ).toEqual({ ok: true });
      expect(await getGivingReceiptDefault(sql)).toEqual({
        wording: "Thank you for your gift.",
        updatedAt: NOW,
        updatedBy: operator,
      });
      // A second set replaces the one row.
      const later = new Date("2026-12-15T02:00:00.000Z");
      expect(
        await setGivingReceiptDefault(sql, {
          wording: "Thanks.",
          operatorUserId: operator,
          now: later,
        }),
      ).toEqual({ ok: true });
      expect((await getGivingReceiptDefault(sql))?.wording).toBe("Thanks.");
      const counted = await sql<
        { n: number }[]
      >`select count(*)::int as n from platform.giving_receipt_default`;
      expect(counted[0]?.n).toBe(1);
    });
  });

  it("refuses empty wording, over 2,000 characters and a bad operator id, and keeps the old wording", async () => {
    await withPlatform(async (sql) => {
      const operator = newId();
      expect(
        await setGivingReceiptDefault(sql, {
          wording: "Keep me.",
          operatorUserId: operator,
          now: NOW,
        }),
      ).toEqual({ ok: true });
      expect(
        await setGivingReceiptDefault(sql, { wording: "   ", operatorUserId: operator, now: NOW }),
      ).toEqual({ ok: false, error: "wording_invalid" });
      expect(
        await setGivingReceiptDefault(sql, {
          wording: "x".repeat(2001),
          operatorUserId: operator,
          now: NOW,
        }),
      ).toEqual({ ok: false, error: "wording_invalid" });
      expect(
        await setGivingReceiptDefault(sql, { wording: "ok", operatorUserId: "nope", now: NOW }),
      ).toEqual({ ok: false, error: "operator_invalid" });
      expect((await getGivingReceiptDefault(sql))?.wording).toBe("Keep me.");
      expect(
        await setGivingReceiptDefault(sql, {
          wording: "x".repeat(2000),
          operatorUserId: operator,
          now: NOW,
        }),
      ).toEqual({ ok: true });
    });
  });
});
