import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { applyProductMigrations, newId, withAppTransaction } from "@community-hub/db";
import { createPlaintextAppSql, createPlaintextDirectSql } from "@community-hub/db/plaintext";
import { withRequest } from "@community-hub/kernel";

import type { ProviderState } from "../domain/provider.js";
import { FakeProvider } from "../test/fixtures/fake-provider.js";
// The names of the audit events are registered by the module's own front door.
import "../public/index.js";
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

describe("giving a website to a community", () => {
  const OPERATOR = newId();

  /** A finished website that no community has. */
  function free(over: Partial<ProviderState> = {}): string {
    const siteId = `site-${newId()}`;
    provider.sites.set(siteId, { state: "ready", address: ADDRESS, publishedAt: null, ...over });
    return siteId;
  }
  const asked = <T>(work: () => Promise<T>) => withRequest({ requestId: newId() }, work);
  const assign = (scope: WebsiteScope, siteId: string, label = "st-anne") =>
    asked(() => service.assign(scope, { siteId, label, operatorUserId: OPERATOR }));
  const unassign = (scope: WebsiteScope, siteId: string) =>
    asked(() => service.unassign(scope, { siteId, operatorUserId: OPERATOR }));
  const available = (scope: WebsiteScope) => asked(() => service.available(scope, OPERATOR));
  const audited = (scope: WebsiteScope) =>
    direct`
      select action, actor_kind, actor_id::text as actor_id from app.audit_events
      where org_id = ${scope.orgId} and ${scope.communityId}::uuid = any(target_ids) order by seq
    `.then((rows) => rows.map((row) => ({ ...row })));
  const entry = (action: string) => ({ action, actor_kind: "support", actor_id: OPERATOR });

  it("keeps it for that community only, and records who did it", async () => {
    const scope = scopeOf();
    const siteId = free({ publishedAt: PUBLISHED });
    expect(await assign(scope, siteId)).toMatchObject({
      ok: true,
      value: { siteId, address: ADDRESS, state: "ready", lastPublishedAt: PUBLISHED },
    });
    expect(await service.read(scope)).toMatchObject({ siteId });
    expect(await service.read({ orgId: scope.orgId, communityId: newId() })).toBeNull();
    expect(provider.labels).toEqual(["st-anne"]);
    expect(await audited(scope)).toEqual([entry("website.site.assigned")]);
  });

  it("lists what no community has, and never another community's website", async () => {
    const [mine, other] = [scopeOf(), scopeOf()];
    const taken = free();
    const spare = free();
    await assign(other, taken);
    const found = await available(mine);
    expect(found).toMatchObject({ ok: true, value: { website: null } });
    expect(found.ok && found.value.sites.map((site) => site.siteId)).toEqual([spare]);
    expect(await service.read(mine)).toBeNull();
  });

  it("changes nothing when it is repeated, and refuses a second website", async () => {
    const scope = scopeOf();
    const siteId = free();
    await assign(scope, siteId);
    expect(await assign(scope, siteId)).toMatchObject({ ok: true, value: { siteId } });
    const second = free();
    expect(await assign(scope, second)).toEqual({ ok: false, error: "has_website" });
    expect(provider.owners.has(second)).toBe(false);
    expect(await audited(scope)).toHaveLength(1);
  });

  it("never gives one website to two communities, also at the same moment", async () => {
    const scopes = [scopeOf(), scopeOf()] as const;
    const siteId = free();
    const results = await Promise.all(scopes.map((scope) => assign(scope, siteId)));
    expect(results.filter((result) => result.ok)).toHaveLength(1);
    expect(results.find((result) => !result.ok)).toEqual({ ok: false, error: "site_gone" });
  });

  it("gives back the second of two websites assigned to one community at the same moment", async () => {
    const scope = scopeOf();
    const [first, second] = [free(), free()];
    provider.during = async () => {
      provider.during = null;
      expect(await assign(scope, second)).toMatchObject({ ok: true });
    };
    expect(await assign(scope, first)).toEqual({ ok: false, error: "has_website" });
    expect(await service.read(scope)).toMatchObject({ siteId: second });
    expect([...provider.owners.keys()]).toEqual([second]);
  });

  it("finds a website whose answer got lost, when the list is opened or it is tried again", async () => {
    for (const again of ["list", "assign"] as const) {
      const scope = scopeOf();
      const siteId = free({ publishedAt: PUBLISHED });
      provider.loseAnswer = true;
      expect(await assign(scope, siteId)).toEqual({ ok: false, error: "unavailable" });
      expect(await service.read(scope)).toBeNull();
      if (again === "list") {
        expect(await available(scope)).toMatchObject({
          ok: true,
          value: { website: { siteId, lastPublishedAt: PUBLISHED } },
        });
      } else {
        expect(await assign(scope, siteId)).toMatchObject({ ok: true });
      }
      expect(await service.read(scope)).toMatchObject({ siteId });
      expect(await audited(scope)).toEqual([entry("website.site.assigned")]);
    }
  });

  it("gives it back when another community's row still names it", async () => {
    const [old, next] = [scopeOf(), scopeOf()];
    const siteId = free();
    await assign(old, siteId);
    provider.owners.delete(siteId);
    expect(await assign(next, siteId)).toEqual({ ok: false, error: "site_held" });
    expect(provider.owners.has(siteId)).toBe(false);
    expect(await service.read(next)).toBeNull();
  });

  it("says why it was refused, and keeps nothing", async () => {
    const scope = scopeOf();
    const siteId = free();
    provider.refusal = "address_taken";
    expect(await assign(scope, siteId)).toEqual({ ok: false, error: "address_taken" });
    provider.refusal = null;
    provider.down = true;
    expect(await assign(scope, siteId)).toEqual({ ok: false, error: "unavailable" });
    expect(await available(scope)).toEqual({ ok: false, error: "unavailable" });
    expect(await service.read(scope)).toBeNull();
    expect(await audited(scope)).toEqual([]);
  });

  it("takes it back, frees it for another community, and records it", async () => {
    const [scope, next] = [scopeOf(), scopeOf()];
    const siteId = free();
    await assign(scope, siteId);
    expect(await unassign(scope, siteId)).toEqual({ ok: true, value: null });
    expect(await service.read(scope)).toBeNull();
    expect(await unassign(scope, siteId)).toEqual({ ok: true, value: null });
    expect(await audited(scope)).toEqual([
      entry("website.site.assigned"),
      entry("website.site.unassigned"),
    ]);
    expect(await assign(next, siteId)).toMatchObject({ ok: true });
  });

  it("keeps the website when it can't be taken back, or the page was out of date", async () => {
    const scope = scopeOf();
    const siteId = free();
    await assign(scope, siteId);
    expect(await unassign(scope, "site-of-an-old-page")).toEqual({ ok: false, error: "changed" });
    provider.refusal = "messages";
    expect(await unassign(scope, siteId)).toEqual({ ok: false, error: "messages" });
    provider.refusal = null;
    provider.loseAnswer = true;
    expect(await unassign(scope, siteId)).toEqual({ ok: false, error: "unavailable" });
    expect(await service.read(scope)).toMatchObject({ siteId });
    expect(await unassign(scope, siteId)).toEqual({ ok: true, value: null });
    expect(await service.read(scope)).toBeNull();
  });

  it("never touches another community's website", async () => {
    const [mine, other] = [scopeOf(), scopeOf()];
    const siteId = free();
    await assign(other, siteId);
    expect(await unassign(mine, siteId)).toEqual({ ok: true, value: null });
    expect(provider.owners.get(siteId)).toBe(other.communityId);
    expect(await service.read(other)).toMatchObject({ siteId });
  });
});
