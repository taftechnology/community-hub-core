import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { applyProductMigrations, newId, withAppTransaction } from "@community-hub/db";
import { createPlaintextAppSql, createPlaintextDirectSql } from "@community-hub/db/plaintext";

import type { ProviderState } from "../domain/provider.js";
import { FakeProvider } from "../test/fixtures/fake-provider.js";
import { createWebsiteService, type WebsiteService } from "./service.js";
import type { WebsiteScope } from "./websites.js";

const RUNTIME = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../../packages/db/test/.runtime.json",
);

type Runtime = { productOnlyUrl: string; passwords: { app: string } };

const PUBLISHED = new Date("2026-12-31T03:00:00.000Z");
const ADDRESS = "https://st-anne.example.test";

let direct: ReturnType<typeof createPlaintextDirectSql>;
let appSql: ReturnType<typeof createPlaintextAppSql>;
let provider: FakeProvider;
let service: WebsiteService;
let clock: number;
let unread: string[];

beforeAll(async () => {
  const runtime = JSON.parse(readFileSync(RUNTIME, "utf8")) as Runtime;
  direct = createPlaintextDirectSql(runtime.productOnlyUrl);
  await applyProductMigrations(direct);
  const password = encodeURIComponent(runtime.passwords.app);
  appSql = createPlaintextAppSql(`postgres://app:${password}@127.0.0.1:5432/hub_product_only`);
});

afterAll(async () => {
  await appSql?.end({ timeout: 1 });
  await direct?.end({ timeout: 1 });
});

beforeEach(() => {
  provider = new FakeProvider();
  clock = Date.UTC(2026, 11, 31);
  unread = [];
  service = createWebsiteService({
    transact: (scope, work) => withAppTransaction(appSql, scope, work),
    provider,
    now: () => new Date(clock),
    onUnread: (errorCode) => unread.push(errorCode),
  });
});

const scopeOf = (): WebsiteScope => ({ orgId: newId(), communityId: newId() });
const later = (ms = 3_000) => {
  clock += ms;
};

/** A website the community has, known here and at the provider. */
async function websiteOf(scope: WebsiteScope, over: Partial<ProviderState> = {}): Promise<string> {
  const siteId = `site-${newId()}`;
  provider.sites.set(siteId, { state: "ready", address: ADDRESS, publishedAt: null, ...over });
  await withAppTransaction(appSql, scope, async (tx) => {
    await tx`delete from app.websites`;
    await tx`
      insert into app.websites (org_id, community_id, site_id, address, created_at, updated_at, checked_at)
      values (${scope.orgId}, ${scope.communityId}, ${siteId}, ${ADDRESS}, now(), now(),
        ${new Date(clock - 60_000)})
    `;
  });
  return siteId;
}

describe("a community's website", () => {
  it("is null when there is none, and nobody is asked", async () => {
    const scope = scopeOf();
    expect(await service.read(scope)).toBeNull();
    await service.refresh(scope);
    expect(provider.asked).toEqual([]);
  });

  it("is read from what is known, without asking the provider", async () => {
    const scope = scopeOf();
    const siteId = await websiteOf(scope);
    expect(await service.read(scope)).toEqual({
      siteId,
      address: ADDRESS,
      state: "ready",
      firstPublishedAt: null,
      lastPublishedAt: null,
    });
    expect(provider.asked).toEqual([]);
  });

  it("learns that it was published, and keeps the first date", async () => {
    const scope = scopeOf();
    const siteId = await websiteOf(scope, { publishedAt: PUBLISHED });
    await service.refresh(scope);
    expect(provider.asked).toEqual([{ communityId: scope.communityId, siteId }]);
    const again = new Date(PUBLISHED.getTime() + 60_000);
    provider.sites.set(siteId, { state: "suspended", address: ADDRESS, publishedAt: again });
    later();
    await service.refresh(scope);
    expect(await service.read(scope)).toMatchObject({
      state: "suspended",
      firstPublishedAt: PUBLISHED,
      lastPublishedAt: again,
    });
  });

  it("asks at most every three seconds, also when two copies of the service run", async () => {
    const scope = scopeOf();
    await websiteOf(scope);
    await Promise.all([service.refresh(scope), service.refresh(scope), service.refresh(scope)]);
    later(2_999);
    await service.refresh(scope);
    expect(provider.asked).toHaveLength(1);
    later(1);
    await service.refresh(scope);
    expect(provider.asked).toHaveLength(2);
  });

  it("forgets a website that is gone at the provider", async () => {
    const scope = scopeOf();
    await websiteOf(scope);
    provider.sites.clear();
    await service.refresh(scope);
    expect(await service.read(scope)).toBeNull();
  });

  it("keeps what is known when the provider doesn't answer", async () => {
    const scope = scopeOf();
    await websiteOf(scope, { publishedAt: PUBLISHED });
    const known = await service.read(scope);
    provider.down = true;
    await service.refresh(scope);
    expect(await service.read(scope)).toEqual(known);
    expect(unread).toEqual(["NETWORK_ERROR"]);
  });

  it("drops an answer that comes after the community has another website", async () => {
    const scope = scopeOf();
    await websiteOf(scope, { publishedAt: PUBLISHED });
    let second = "";
    provider.during = async () => {
      provider.during = null;
      second = await websiteOf(scope);
    };
    await service.refresh(scope);
    expect(await service.read(scope)).toMatchObject({ siteId: second, lastPublishedAt: null });
  });

  it("works on its own community only", async () => {
    const mine = scopeOf();
    const other = { orgId: mine.orgId, communityId: newId() };
    await websiteOf(mine);
    await websiteOf(other, { publishedAt: PUBLISHED });
    await service.refresh(other);
    expect(await service.read(mine)).toMatchObject({ lastPublishedAt: null });
    expect(await service.read(other)).toMatchObject({ lastPublishedAt: PUBLISHED });
  });
});
