import { describe, expect, it, vi } from "vitest";

import { WEBSITE_COLLECTIONS } from "./collections.js";
import {
  createWebsiteHandler,
  type JellycubeKeys,
  type WebsiteFault,
  type WebsiteReads,
} from "./handler.js";
import { TEST_KEYS, signedRequest } from "./testing.js";

const PUBLIC_URL = "https://au.api.example.test";
const COMMUNITY = "00000000-0000-4000-8000-00000000000a";
const LIST = "/collections/engagement.notices/items";
const ITEM = { slug: "one", fields: { title: "One", date: "2027-01-03" }, body: "Text" };

function setup(over: Partial<WebsiteReads> = {}, keys: JellycubeKeys = TEST_KEYS) {
  const reads = {
    list: vi.fn<WebsiteReads["list"]>(over.list ?? (async () => ({ items: [ITEM], next: null }))),
    get: vi.fn<WebsiteReads["get"]>(over.get ?? (async () => ITEM)),
  };
  const faults: WebsiteFault[] = [];
  const handler = createWebsiteHandler({
    keys,
    publicUrl: PUBLIC_URL,
    reads,
    onFault: (fault) => faults.push(fault),
  });
  const unread = () => {
    expect(reads.list).not.toHaveBeenCalled();
    expect(reads.get).not.toHaveBeenCalled();
  };
  return { handler, reads, faults, unread };
}

const signed = (path: string, over: { keys?: JellycubeKeys; at?: number } = {}) =>
  signedRequest({ path, communityId: COMMUNITY, publicUrl: PUBLIC_URL, ...over });

describe("the website handler", () => {
  it("describes the four collections with their fields, and asks for no read", async () => {
    const { handler, faults, unread } = setup();
    const response = await handler(await signed("/collections"));
    expect(response.status).toBe(200);
    const { items } = (await response.json()) as {
      items: { key: string; label: string; fields: { name: string }[]; itemsUrl: string }[];
    };
    expect(items.map((item) => item.key)).toEqual(Object.keys(WEBSITE_COLLECTIONS));
    for (const item of items) {
      const own = WEBSITE_COLLECTIONS[item.key as keyof typeof WEBSITE_COLLECTIONS];
      expect(item.label).toBe(own.label);
      expect(item.fields.map((field) => field.name)).toEqual(own.fields.map((field) => field.name));
      expect(item.itemsUrl).toBe(`${PUBLIC_URL}/jellycube/collections/${item.key}/items`);
    }
    expect(faults).toEqual([]);
    unread();
  });

  it("reads with the signed community, whatever the address says", async () => {
    const { handler, reads } = setup({ list: async () => ({ items: [ITEM], next: "p2" }) });
    const listed = await handler(await signed(`${LIST}?cursor=p1&community=other&tenantRef=other`));
    expect(listed.status).toBe(200);
    expect(listed.headers.get("cache-control")).toBe("no-store");
    expect(await listed.json()).toMatchObject({
      items: [ITEM],
      next: `${PUBLIC_URL}/jellycube${LIST}?cursor=p2`,
    });
    expect(reads.list.mock.calls).toEqual([
      ["engagement.notices", { communityId: COMMUNITY, cursor: "p1" }],
    ]);
    expect((await handler(await signed(`${LIST}/one`))).status).toBe(200);
    expect(reads.get.mock.calls).toEqual([
      ["engagement.notices", { communityId: COMMUNITY, slug: "one" }],
    ]);
  });

  it("answers 401 with no read for a missing, wrong, old, early or repeated signature", async () => {
    const { handler, reads, unread } = setup();
    const wrongSecret = { ...TEST_KEYS, keySecret: `hks_${"0d".repeat(32)}` };
    const wrongKey = { ...TEST_KEYS, keyId: `hk_${"0d".repeat(8)}` };
    const good = await signed(LIST);
    const swapped = new Headers(good.headers);
    swapped.set("jellycube-tenant", "00000000-0000-4000-8000-00000000000b");
    const refused = {
      missing: new Request(good.url),
      "wrong secret": await signed(LIST, { keys: wrongSecret }),
      "wrong key": await signed(LIST, { keys: wrongKey }),
      old: await signed(LIST, { at: Date.now() - 6 * 60_000 }),
      early: await signed(LIST, { at: Date.now() + 6 * 60_000 }),
      "another community": new Request(good.url, { headers: swapped }),
      "another path": new Request(`${good.url}/one`, { headers: good.headers }),
      "another page": new Request(`${good.url}?cursor=p2`, { headers: good.headers }),
    };
    for (const [name, request] of Object.entries(refused)) {
      const response = await handler(request);
      expect(response.status, name).toBe(401);
      expect(response.headers.get("cache-control"), name).toBe("no-store");
    }
    unread();
    expect((await handler(good.clone())).status).toBe(200);
    expect((await handler(good.clone())).status).toBe(401);
    expect(reads.list).toHaveBeenCalledTimes(1);
  });

  it("answers an error when a read fails, and reports its class and code without its message", async () => {
    const coded = Object.assign(new TypeError("SECRET title"), { code: "bad_cursor" });
    const { handler, faults } = setup({
      list: () => Promise.reject(coded),
      get: () => Promise.reject(new RangeError("SECRET text")),
    });
    for (const path of [LIST, `${LIST}/one`]) {
      const response = await handler(await signed(path));
      expect(response.status).toBe(500);
      expect(await response.text()).not.toContain("SECRET");
    }
    expect(faults).toEqual([
      { errorClass: "TypeError", errorCode: "BAD_CURSOR" },
      { errorClass: "RangeError" },
    ]);
  });

  it("answers 404 for an item that isn't there and a collection we don't have", async () => {
    const { handler, reads, faults } = setup({ get: async () => null });
    expect((await handler(await signed(`${LIST}/gone`))).status).toBe(404);
    expect((await handler(await signed("/collections/people.members/items"))).status).toBe(404);
    expect(reads.list).not.toHaveBeenCalled();
    expect(faults).toEqual([]);
  });

  it("reads nothing from the environment", async () => {
    vi.stubEnv("JELLYCUBE_KEY_SECRET", `hks_${"0e".repeat(32)}`);
    vi.stubEnv("JELLYCUBE_PUBLIC_URL", "https://other.example.test");
    try {
      const { handler } = setup();
      expect((await handler(await signed("/collections"))).status).toBe(200);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
