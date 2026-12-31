import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { applyProductMigrations, newId, withAppTransaction } from "@community-hub/db";
import { createPlaintextAppSql, createPlaintextDirectSql } from "@community-hub/db/plaintext";

import { WebsiteError } from "../domain/error.js";
import { FakeProvider } from "./testing.js";
import { createWebsiteService, type WebsiteService } from "./service.js";
import type { WebsiteScope } from "./websites.js";

const RUNTIME = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../../packages/db/test/.runtime.json",
);

type Runtime = { productOnlyUrl: string; passwords: { app: string } };

const USER = "00000000-0000-4000-8000-0000000000aa";
const PUBLISHED = new Date("2026-12-31T03:00:00.000Z");

let direct: ReturnType<typeof createPlaintextDirectSql>;
let appSql: ReturnType<typeof createPlaintextAppSql>;
let provider: FakeProvider;
let service: WebsiteService;
let clock: number;
let events: string[];
let logged: object[];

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
  events = [];
  logged = [];
  service = createWebsiteService({
    transact: (scope, work) => withAppTransaction(appSql, scope, work),
    provider,
    now: () => new Date(clock),
    onCreated: async (_tx, _scope, event) => {
      events.push(`created ${event.userId}`);
    },
    onRemoved: async (_tx, _scope, event) => {
      events.push(`removed ${event.userId}`);
    },
    log: (event) => logged.push(event),
  });
});

const scopeOf = (): WebsiteScope => ({ orgId: newId(), communityId: newId() });
const request = (label = "st-anne") => ({ label, userId: USER });
const later = (ms = 3_000) => {
  clock += ms;
};

async function codeOf(work: Promise<unknown>): Promise<string> {
  try {
    await work;
  } catch (error) {
    if (error instanceof WebsiteError) {
      return error.code;
    }
    throw error;
  }
  return "done";
}

async function built(scope: WebsiteScope, label?: string) {
  await service.create(scope, request(label));
  provider.become(scope.communityId, { state: "ready" });
  later();
  return service.read(scope);
}

describe("creating a website", () => {
  it("follows it from the request to built", async () => {
    const scope = scopeOf();
    expect(await service.read(scope)).toEqual({ website: null, reachable: true });

    const made = await service.create(scope, request());
    expect(made.website).toMatchObject({
      state: "building",
      label: "st-anne",
      address: "https://st-anne.example.test",
    });
    expect(events).toEqual([`created ${USER}`]);

    provider.of(scope.communityId).percent = 40;
    later();
    expect((await service.read(scope)).website).toMatchObject({
      state: "building",
      percent: 40,
      stage: "Building the pages",
    });

    provider.become(scope.communityId, { state: "ready" });
    later();
    expect((await service.read(scope)).website).toMatchObject({
      state: "ready",
      percent: null,
      stage: null,
      firstPublishedAt: null,
    });
    expect(events).toHaveLength(1);
  });

  it("asks the provider at most every three seconds, and not at all once it is built", async () => {
    const scope = scopeOf();
    await service.create(scope, request());
    await service.read(scope);
    later(2_999);
    await service.read(scope);
    expect(provider.count("progress")).toBe(0);
    later(1);
    await Promise.all([service.read(scope), service.read(scope), service.read(scope)]);
    expect(provider.count("progress")).toBe(1);

    provider.become(scope.communityId, { state: "ready" });
    later();
    await service.read(scope);
    const asked = provider.calls.length;
    later(60_000);
    await service.read(scope);
    expect(provider.calls).toHaveLength(asked);
  });

  it("makes one website when two people press Create at once", async () => {
    const scope = scopeOf();
    const answers = await Promise.all([
      codeOf(service.create(scope, request())),
      codeOf(service.create(scope, request("st-anne-parish"))),
    ]);
    expect(answers.sort()).toEqual(["already_exists", "done"]);
    provider.of(scope.communityId);
    expect(await codeOf(service.create(scope, request("another")))).toBe("already_exists");
    expect(provider.count("create")).toBe(1);
  });

  it("finishes a request whose answer was lost, without a second website", async () => {
    const scope = scopeOf();
    provider.loseNextCreate = true;
    const lost = await service.create(scope, request());
    expect(lost).toMatchObject({ reachable: false, website: { state: "requested" } });
    expect(events).toEqual([]);

    later();
    await service.refresh(scope);
    expect((await service.read(scope)).website).toMatchObject({ state: "building" });
    provider.of(scope.communityId);
    expect(events).toEqual([`created ${USER}`]);
  });

  it("waits while the provider is down, and says so", async () => {
    const scope = scopeOf();
    provider.down = true;
    expect(await service.create(scope, request())).toMatchObject({ reachable: false });
    later();
    expect(await service.read(scope)).toMatchObject({
      reachable: false,
      website: { state: "requested" },
    });
    provider.down = false;
    later();
    expect(await service.read(scope)).toMatchObject({
      reachable: true,
      website: { state: "building" },
    });
  });

  it.each(["address_taken", "address_invalid", "limit_reached", "refused"] as const)(
    "leaves nothing behind when the answer is %s",
    async (refusal) => {
      const scope = scopeOf();
      provider.next.set("create", refusal);
      expect(await codeOf(service.create(scope, request()))).toBe(refusal);
      expect((await service.read(scope)).website).toBeNull();
      expect(await codeOf(service.create(scope, request()))).toBe("done");
    },
  );

  it("offers free addresses when the one asked for is taken", async () => {
    provider.taken.add("st-anne");
    await expect(service.create(scopeOf(), request())).rejects.toMatchObject({
      code: "address_taken",
      suggestions: ["st-anne-1"],
    });
  });

  it("shows a request that is refused later as failed, with the reason", async () => {
    const scope = scopeOf();
    provider.next.set("create", "unreachable");
    await service.create(scope, request());
    provider.taken.add("st-anne");
    later();
    expect((await service.read(scope)).website).toMatchObject({
      state: "failed",
      problem: "address_taken",
    });
    expect(await codeOf(service.create(scope, request("st-anne-1")))).toBe("done");
  });

  it("refuses a label that can't be an address, and asks nobody", async () => {
    expect(await codeOf(service.create(scopeOf(), request("St Anne")))).toBe("address_invalid");
    expect(await service.checkAddress(scopeOf(), "St Anne")).toMatchObject({ reason: "invalid" });
    expect(provider.calls).toEqual([]);
  });

  it("builds again after a failure, with a new attempt at the same address", async () => {
    const scope = scopeOf();
    await service.create(scope, request());
    const first = provider.of(scope.communityId).siteRef;
    provider.become(scope.communityId, { state: "failed" });
    later();
    expect((await service.read(scope)).website).toMatchObject({
      state: "failed",
      problem: "build_failed",
    });

    // The failed website holds the address, which must not stop its own community.
    expect(await service.checkAddress(scope, "st-anne")).toMatchObject({ available: true });
    expect(await service.checkAddress(scopeOf(), "st-anne")).toMatchObject({ available: false });

    expect((await service.create(scope, request())).website).toMatchObject({
      state: "building",
      problem: null,
    });
    expect(provider.of(scope.communityId).siteRef).not.toBe(first);
  });

  it("keeps the failed website when the old one can't be removed yet", async () => {
    const scope = scopeOf();
    await service.create(scope, request());
    provider.become(scope.communityId, { state: "failed" });
    later();
    await service.read(scope);
    provider.next.set("remove", "unreachable");
    expect(await codeOf(service.create(scope, request()))).toBe("unreachable");
    expect((await service.read(scope)).website).toMatchObject({ state: "failed" });
  });
});

describe("removing a website", () => {
  it("removes one that was never published, and frees the address", async () => {
    const scope = scopeOf();
    await built(scope);
    expect(await service.remove(scope, { userId: USER })).toEqual({
      website: null,
      reachable: true,
    });
    expect(provider.sites.size).toBe(0);
    expect(events).toEqual([`created ${USER}`, `removed ${USER}`]);
    expect(await codeOf(service.create(scope, request()))).toBe("done");
  });

  it("never removes a published one, also when we don't know yet that it is published", async () => {
    const scope = scopeOf();
    await built(scope);
    provider.become(scope.communityId, { publishedAt: PUBLISHED });
    expect(await codeOf(service.remove(scope, { userId: USER }))).toBe("published");
    expect((await service.read(scope)).website).toMatchObject({
      firstPublishedAt: PUBLISHED,
      lastPublishedAt: PUBLISHED,
    });
    expect(await codeOf(service.remove(scope, { userId: USER }))).toBe("published");
    // Once public, always kept, whatever the provider says about it later.
    provider.become(scope.communityId, { publishedAt: null });
    expect(await codeOf(service.remove(scope, { userId: USER }))).toBe("published");
    expect(provider.count("remove")).toBe(0);
    expect(events).toEqual([`created ${USER}`]);
  });

  it("finishes later when the provider stops answering half-way", async () => {
    const scope = scopeOf();
    await built(scope);
    provider.next.set("remove", "unreachable");
    expect(await service.remove(scope, { userId: USER })).toMatchObject({
      reachable: false,
      website: { state: "removing" },
    });
    later();
    await service.refresh(scope);
    expect((await service.read(scope)).website).toBeNull();
    expect(events.filter((event) => event.startsWith("removed"))).toHaveLength(1);
  });

  it("changes nothing when the provider can't be asked first", async () => {
    const scope = scopeOf();
    await built(scope);
    provider.down = true;
    expect(await codeOf(service.remove(scope, { userId: USER }))).toBe("unreachable");
    provider.down = false;
    expect((await service.read(scope)).website).toMatchObject({ state: "ready" });
  });

  it("refuses while it is being built, and when there is none", async () => {
    const scope = scopeOf();
    expect(await codeOf(service.remove(scope, { userId: USER }))).toBe("not_found");
    await service.create(scope, request());
    expect(await codeOf(service.remove(scope, { userId: USER }))).toBe("busy");
  });
});

describe("following a website", () => {
  it("learns that it was published, and keeps the first date", async () => {
    const scope = scopeOf();
    await built(scope);
    provider.become(scope.communityId, { publishedAt: PUBLISHED });
    later();
    await service.refresh(scope);
    const again = new Date(PUBLISHED.getTime() + 60_000);
    provider.become(scope.communityId, { publishedAt: again });
    later();
    await service.refresh(scope);
    expect((await service.read(scope)).website).toMatchObject({
      firstPublishedAt: PUBLISHED,
      lastPublishedAt: again,
    });
  });

  it("offers a new one when the website is gone at the provider", async () => {
    const scope = scopeOf();
    await built(scope);
    provider.sites.clear();
    later();
    await service.refresh(scope);
    expect((await service.read(scope)).website).toBeNull();
  });

  it("keeps what is known when the provider doesn't answer", async () => {
    const scope = scopeOf();
    const { website } = await built(scope);
    provider.down = true;
    later();
    await service.refresh(scope);
    expect((await service.read(scope)).website).toEqual(website);
  });

  it("drops an answer that comes after the website has changed", async () => {
    const scope = scopeOf();
    await built(scope);
    later();
    provider.during = async (call) => {
      if (call === "read") {
        provider.during = null;
        await service.remove(scope, { userId: USER });
        await service.create(scope, request("st-anne-parish"));
      }
    };
    await service.refresh(scope);
    expect((await service.read(scope)).website).toMatchObject({
      state: "building",
      label: "st-anne-parish",
    });
  });

  it("works on its own community only", async () => {
    const mine = scopeOf();
    const other = { orgId: mine.orgId, communityId: newId() };
    await built(mine, "st-anne");
    await built(other, "st-bede");
    await service.remove(other, { userId: USER });
    expect((await service.read(mine)).website).toMatchObject({ state: "ready", label: "st-anne" });
  });
});
