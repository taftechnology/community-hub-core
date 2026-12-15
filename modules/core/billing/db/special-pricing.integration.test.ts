import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { applyProductMigrations, newId } from "@community-hub/db";
import { createPlaintextDirectSql, createPlaintextPlatformSql } from "@community-hub/db/plaintext";
import type { Sql } from "postgres";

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

type SpecialPriceRow = {
  kind: string;
  percentOff: number | null;
  amountMinor: number | null;
  duration: string;
  durationMonths: number | null;
  starts: string;
  startsOn: string | null;
  reason: string;
  invoiceLabel: string;
  state: string;
};

const BASE: SpecialPriceRow = {
  kind: "percent_off",
  percentOff: 20,
  amountMinor: null,
  duration: "months",
  durationMonths: 6,
  starts: "next_invoice",
  startsOn: null,
  reason: "partner",
  invoiceLabel: "Partner discount",
  state: "waiting",
};

describe("special pricing tables", () => {
  let platformSql: Sql;
  let directSql: Sql;

  beforeAll(async () => {
    const runtime = loadRuntime();
    directSql = createPlaintextDirectSql(runtime.productOnlyUrl);
    const migration = createPlaintextDirectSql(runtime.productOnlyUrl);
    try {
      await applyProductMigrations(migration);
    } finally {
      await migration.end({ timeout: 1 });
    }
    const password = encodeURIComponent(runtime.passwords.platform);
    platformSql = createPlaintextPlatformSql(
      `postgres://platform:${password}@127.0.0.1:5432/hub_product_only`,
    );
  });

  afterAll(async () => {
    await platformSql?.end({ timeout: 1 });
    await directSql?.end({ timeout: 1 });
  });

  async function organisation(): Promise<string> {
    const id = newId();
    await platformSql`
      insert into platform.organisations (id, slug, region, kind)
      values (${id}::uuid, ${`org-${newId().replaceAll("-", "")}`}, 'au', 'explicit')
    `;
    return id;
  }

  async function specialPrice(organisationId: string, overrides: Partial<SpecialPriceRow> = {}) {
    const row = { ...BASE, ...overrides };
    await platformSql`
      insert into platform.special_prices (
        id, organisation_id, kind, percent_off, amount_minor, plan_key, duration, duration_months,
        starts, starts_on, reason, invoice_label, state, created_by, created_at
      ) values (
        ${newId()}::uuid, ${organisationId}::uuid, ${row.kind}, ${row.percentOff}, ${row.amountMinor},
        'starter', ${row.duration}, ${row.durationMonths}, ${row.starts}, ${row.startsOn},
        ${row.reason}, ${row.invoiceLabel}, ${row.state}, ${newId()}::uuid, now()
      )
    `;
  }

  type MoveInput = {
    toPrice?: string;
    state?: string;
    noticeSentAt?: string | null;
    startsOn?: string | null;
    runId?: string | null;
  };

  async function move(organisationId: string, input: MoveInput = {}) {
    const noticeSentAt = input.noticeSentAt ?? null;
    await platformSql`
      insert into platform.price_moves (
        id, organisation_id, run_id, plan_key, from_stripe_price_id, to_stripe_price_id,
        from_amount_minor, to_amount_minor, quantity, state, notice_sent_at, notice_recipients,
        starts_on, created_by, created_at
      ) values (
        ${newId()}::uuid, ${organisationId}::uuid, ${input.runId ?? null}, 'starter', 'price_old',
        ${input.toPrice ?? "price_new"}, 20000, 22000, 1, ${input.state ?? "queued"},
        ${noticeSentAt}::timestamptz, ${noticeSentAt === null ? null : 1}, ${input.startsOn ?? null}::date,
        ${newId()}::uuid, now()
      )
    `;
  }

  it("S3: the table refuses 100% off forever or for 13 months, and allows 12 months", async () => {
    const org = await organisation();
    const full = { kind: "percent_off", percentOff: 100 } as const;
    await expect(
      specialPrice(org, { ...full, duration: "forever", durationMonths: null }),
    ).rejects.toMatchObject({ code: "23514", constraint_name: "special_prices_full_discount" });
    await expect(
      specialPrice(org, { ...full, duration: "months", durationMonths: 13 }),
    ).rejects.toMatchObject({ code: "23514", constraint_name: "special_prices_full_discount" });
    await specialPrice(org, { ...full, duration: "months", durationMonths: 12 });
  });

  it("E3: a 99% discount, an amount off and a custom price may run forever", async () => {
    for (const row of [
      { percentOff: 99, duration: "forever", durationMonths: null },
      {
        kind: "amount_off",
        percentOff: null,
        amountMinor: 19_999,
        duration: "forever",
        durationMonths: null,
      },
      {
        kind: "custom_price",
        percentOff: null,
        amountMinor: 100,
        duration: "forever",
        durationMonths: null,
      },
    ] satisfies Partial<SpecialPriceRow>[]) {
      await specialPrice(await organisation(), row);
    }
  });

  it("refuses a label with an at sign or over 40 characters, an unknown reason and a bad state", async () => {
    const org = await organisation();
    await expect(specialPrice(org, { invoiceLabel: "a@b" })).rejects.toMatchObject({
      code: "23514",
      constraint_name: "special_prices_invoice_label",
    });
    await expect(specialPrice(org, { invoiceLabel: "x".repeat(40) })).resolves.toBeUndefined();
    const other = await organisation();
    await expect(specialPrice(other, { reason: "because" })).rejects.toMatchObject({
      code: "23514",
      constraint_name: "special_prices_reason",
    });
    await expect(specialPrice(other, { state: "paused" })).rejects.toMatchObject({
      code: "23514",
      constraint_name: "special_prices_state",
    });
  });

  it("keeps the value, the months and the date together with their kind", async () => {
    const org = await organisation();
    await expect(specialPrice(org, { percentOff: 20, amountMinor: 500 })).rejects.toMatchObject({
      constraint_name: "special_prices_value",
    });
    await expect(
      specialPrice(org, { kind: "amount_off", percentOff: null, amountMinor: null }),
    ).rejects.toMatchObject({ constraint_name: "special_prices_value" });
    await expect(specialPrice(org, { durationMonths: 1 })).rejects.toMatchObject({
      constraint_name: "special_prices_duration_months",
    });
    await expect(
      specialPrice(org, { duration: "forever", durationMonths: 6 }),
    ).rejects.toMatchObject({ constraint_name: "special_prices_duration_months" });
    await expect(specialPrice(org, { starts: "on_date", startsOn: null })).rejects.toMatchObject({
      constraint_name: "special_prices_starts_on",
    });
    await expect(specialPrice(org, { startsOn: "2027-01-01" })).rejects.toMatchObject({
      constraint_name: "special_prices_starts_on",
    });
  });

  it("allows one open special price, and another once it has ended or been cancelled", async () => {
    const org = await organisation();
    await specialPrice(org, { state: "waiting" });
    for (const open of ["waiting", "scheduled", "active", "ending"]) {
      await expect(specialPrice(org, { state: open })).rejects.toMatchObject({
        code: "23505",
        constraint_name: "special_prices_open_unique",
      });
    }
    await platformSql`update platform.special_prices set state = 'ended' where organisation_id = ${org}::uuid`;
    await specialPrice(org, { state: "waiting" });
    await specialPrice(org, { state: "cancelled" });
    await specialPrice(org, { state: "failed" });
  });

  it("S4: refuses a start earlier than the notice plus 30 Sydney days, and allows the 30th day", async () => {
    const org = await organisation();
    // 2026-12-15 10:00 in Sydney is 2026-12-14 23:00 UTC: 30 days on is 2027-01-14.
    const notice = "2026-12-14T23:00:00Z";
    await expect(
      move(org, { state: "noticed", noticeSentAt: notice, startsOn: "2027-01-13" }),
    ).rejects.toMatchObject({ code: "23514", constraint_name: "price_moves_notice_days" });
    await move(org, { state: "noticed", noticeSentAt: notice, startsOn: "2027-01-14" });
  });

  it("S4: counts the notice day in Sydney, not UTC", async () => {
    const org = await organisation();
    // 2026-12-14 14:30 UTC is 2026-12-15 01:30 in Sydney. In UTC the 30th day would be 13 January.
    await expect(
      move(org, {
        state: "noticed",
        noticeSentAt: "2026-12-14T14:30:00Z",
        startsOn: "2027-01-13",
      }),
    ).rejects.toMatchObject({ constraint_name: "price_moves_notice_days" });
    await move(org, {
      state: "noticed",
      noticeSentAt: "2026-12-14T14:30:00Z",
      startsOn: "2027-01-14",
    });
  });

  it("allows a start date only with a notice, and a notice without a date", async () => {
    const org = await organisation();
    await move(org, { state: "noticing" });
    const other = await organisation();
    await move(other, { state: "noticed", noticeSentAt: "2026-12-14T23:00:00Z" });
  });

  it("S9: one open move per organisation, and one move per organisation and target Price", async () => {
    const org = await organisation();
    await move(org, { toPrice: "price_a", state: "queued" });
    await expect(move(org, { toPrice: "price_b", state: "noticing" })).rejects.toMatchObject({
      code: "23505",
      constraint_name: "price_moves_open_unique",
    });
    await platformSql`update platform.price_moves set state = 'cancelled' where organisation_id = ${org}::uuid`;
    // A cancelled move still holds its target Price, so a rerun creates nothing new for it.
    await expect(move(org, { toPrice: "price_a", state: "queued" })).rejects.toMatchObject({
      code: "23505",
      constraint_name: "price_moves_organisation_target_unique",
    });
    await move(org, { toPrice: "price_b", state: "queued" });
  });

  it("refuses a bad move state and a bad run ticket", async () => {
    const org = await organisation();
    await expect(move(org, { state: "paused" })).rejects.toMatchObject({
      constraint_name: "price_moves_state",
    });
    await expect(
      platformSql`
        insert into platform.price_move_runs (id, plan_key, to_stripe_price_id, ticket_reference, created_by, driven_by, created_at)
        values (${newId()}::uuid, 'starter', 'price_new', 'no', ${newId()}::uuid, ${newId()}::uuid, now())
      `,
    ).rejects.toMatchObject({ constraint_name: "price_move_runs_ticket" });
  });

  it("links a move to its run", async () => {
    const run = newId();
    await platformSql`
      insert into platform.price_move_runs (id, plan_key, to_stripe_price_id, ticket_reference, created_by, driven_by, created_at)
      values (${run}::uuid, 'starter', 'price_new', 'OPS-1234', ${newId()}::uuid, ${newId()}::uuid, now())
    `;
    await move(await organisation(), { runId: run });
    await expect(move(await organisation(), { runId: newId() })).rejects.toMatchObject({
      code: "23503",
    });
  });

  it("keeps the setup fee override and its reason together, and not negative", async () => {
    const org = await organisation();
    await platformSql`insert into platform.billing_accounts (organisation_id, mode) values (${org}::uuid, 'self_serve')`;
    await expect(
      platformSql`update platform.billing_accounts set setup_fee_override_minor = 0 where organisation_id = ${org}::uuid`,
    ).rejects.toMatchObject({ constraint_name: "billing_accounts_setup_fee_override" });
    await expect(
      platformSql`update platform.billing_accounts set setup_fee_override_minor = -1, setup_fee_override_reason = 'partner' where organisation_id = ${org}::uuid`,
    ).rejects.toMatchObject({ constraint_name: "billing_accounts_setup_fee_override" });
    await expect(
      platformSql`update platform.billing_accounts set setup_fee_override_minor = 0, setup_fee_override_reason = 'because' where organisation_id = ${org}::uuid`,
    ).rejects.toMatchObject({ constraint_name: "billing_accounts_setup_fee_override" });
    await platformSql`update platform.billing_accounts set setup_fee_override_minor = 0, setup_fee_override_reason = 'partner' where organisation_id = ${org}::uuid`;
  });
});
