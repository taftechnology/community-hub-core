import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { applyProductMigrations, newId } from "@community-hub/db";
import { createPlaintextAppSql, createPlaintextDirectSql } from "@community-hub/db/plaintext";

import { GivingError } from "../domain/error.js";
import type { SettingsInput } from "../domain/settings.js";
import { createSettingsRepository } from "./settings.js";

const RUNTIME = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../../packages/db/test/.runtime.json",
);

type Runtime = { productOnlyUrl: string; passwords: { app: string } };
const runtime = JSON.parse(readFileSync(RUNTIME, "utf8")) as Runtime;
const appUrl = `postgres://app:${encodeURIComponent(runtime.passwords.app)}@127.0.0.1:5432/hub_product_only`;

let direct: ReturnType<typeof createPlaintextDirectSql>;
let appSql: ReturnType<typeof createPlaintextAppSql>;

let clock = new Date("2026-12-14T02:00:00Z");
const now = () => clock;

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

async function makeScope(): Promise<Scope> {
  const orgId = newId();
  const communityId = newId();
  const tag = newId().replaceAll("-", "").slice(0, 12);
  await direct`insert into platform.organisations (id, slug, region, kind) values (${orgId}, ${`gst-o-${tag}`}, 'au', 'implicit')`;
  await direct`insert into platform.communities (id, organisation_id, slug, region) values (${communityId}, ${orgId}, ${`gst-c-${tag}`}, 'au')`;
  return { orgId, communityId };
}

const input: SettingsInput = {
  legalName: "St Example Parish",
  abn: "51824753556",
  isDgr: true,
  receiptPrefix: "EX",
  useDefaultWording: false,
  wording: "Thank you.",
};

const repo = () => createSettingsRepository({ sql: appSql, now });

async function code(run: () => Promise<unknown>): Promise<string> {
  try {
    await run();
  } catch (error) {
    return error instanceof GivingError ? error.code : String(error);
  }
  return "none";
}

describe("giving settings repository", () => {
  it("reads the defaults before anything is saved", async () => {
    const scope = await makeScope();
    expect(await repo().get(scope)).toMatchObject({
      providerAccountId: null,
      accountStatus: "not_set_up",
      receiptPrefix: "R",
      isDgr: false,
      useDefaultWording: true,
    });
  });

  it("saves and reads the receipt details, and rolls back when the audit hook fails", async () => {
    const scope = await makeScope();
    const saved = await repo().save(scope, input);
    expect(saved).toMatchObject({
      legalName: "St Example Parish",
      abn: "51824753556",
      isDgr: true,
    });
    await expect(
      repo().save(
        scope,
        { ...input, receiptPrefix: "ZZ" },
        {
          onCommitting: () => Promise.reject(new Error("audit failed")),
        },
      ),
    ).rejects.toThrow("audit failed");
    expect((await repo().get(scope)).receiptPrefix).toBe("EX");
  });

  it("refuses DGR without an ABN, in the repository and in the database", async () => {
    const scope = await makeScope();
    expect(await code(() => repo().save(scope, { ...input, abn: null }))).toBe("invalid_input");
    await repo().save(scope, input);
    await expect(
      direct`update app.giving_settings set abn = null where org_id = ${scope.orgId}::uuid`,
    ).rejects.toThrow();
  });

  it("records the account once, and refuses a different one", async () => {
    const scope = await makeScope();
    await repo().recordAccount(scope, "acct_synthetic1");
    await repo().recordAccount(scope, "acct_synthetic1");
    expect(await repo().get(scope)).toMatchObject({
      providerAccountId: "acct_synthetic1",
      accountStatus: "in_progress",
    });
    expect(await code(() => repo().recordAccount(scope, "acct_synthetic2"))).toBe("invalid_input");
  });

  it("lets a refresh run once a minute and not sooner", async () => {
    const scope = await makeScope();
    await repo().recordAccount(scope, "acct_synthetic3");
    clock = new Date("2026-12-14T02:00:00Z");
    expect(await repo().claimRefresh(scope)).toBe(true);
    clock = new Date("2026-12-14T02:00:59Z");
    expect(await repo().claimRefresh(scope)).toBe(false);
    clock = new Date("2026-12-14T02:01:00Z");
    expect(await repo().claimRefresh(scope)).toBe(true);
  });

  it("applies a status and reports Ready", async () => {
    const scope = await makeScope();
    expect(await repo().isReady(scope)).toBe(false);
    await repo().applyStatus(scope, { accountStatus: "ready", requirementsDue: 0 });
    expect(await repo().isReady(scope)).toBe(true);
    await repo().applyStatus(scope, { accountStatus: "restricted", requirementsDue: 2 });
    expect(await repo().isReady(scope)).toBe(false);
    expect((await repo().get(scope)).requirementsDue).toBe(2);
  });

  it("is tenant isolated", async () => {
    const a = await makeScope();
    const b = await makeScope();
    await repo().save(a, input);
    expect((await repo().get(b)).abn).toBeNull();
    expect(await repo().isReady(b)).toBe(false);
    await repo().applyStatus(a, { accountStatus: "ready", requirementsDue: 0 });
    expect(await repo().isReady(b)).toBe(false);
  });
});
