import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/inbox.js", () => ({ readMessage: async () => "123456" }));
vi.mock("../src/capture.js", () => ({
  captureTotpStart: async (
    _page: unknown,
    _store: unknown,
    _email: string,
    act: () => Promise<void>,
  ) => act(),
}));

import { stagingTarget } from "../src/target.js";
import { fakeContext } from "./lib/fake-context.js";
import { fakePage } from "./lib/fake-page.js";
import { shop } from "./shop.js";

const NAME = "Proof item abcdefgh";
const FIRST = "https://files.example.invalid/first";
const SECOND = "https://files.example.invalid/second";
const listed = (url?: string) => ({
  status: 200,
  body: {
    products: [{ id: "product-id", name: NAME, pictures: url === undefined ? [] : [{ url }] }],
  },
});
const EMPTY = { status: 200, body: { products: [] } };

const HIDE = 'click role(dialog) > role(button,"Save",exact)';
const REMOVE_PICTURE = 'click role(dialog) > role(button,"Remove main picture",exact)';
const PRODUCT_GONE = 'waitFor role(status) > filter("Product deleted.")';
const CATEGORY_GONE = 'waitFor role(status) > filter("Category deleted.")';

/** What the website is told, in the order the journey asks. */
const ANSWERS = [
  listed(FIRST),
  { status: 200, body: { product: { id: "product-id" } } },
  { status: 409, body: { error: "not_taking_orders" } },
  EMPTY,
  { status: 404, body: { error: "not_found" } },
  listed(SECOND),
  listed(),
];

interface Setup {
  answers?: typeof ANSWERS;
  /** The statuses the files address answers for each public copy, in turn; the last stays. */
  copies?: Record<string, number[]>;
}

function setup(given: Setup = {}) {
  const answers = [...(given.answers ?? ANSWERS)];
  const asked: { url: string; method?: string; body?: string }[] = [];
  const visitor = fakePage({
    pageEvaluation: (input) => {
      const request = typeof input === "string" ? { url: input } : (input as { url: string });
      asked.push({ method: typeof input === "string" ? "GET" : "POST", ...request });
      return { blocked: false, ...(answers.shift() ?? EMPTY) };
    },
  });
  const copies = given.copies ?? { [FIRST]: [200, 403], [SECOND]: [200, 403] };
  const fake = fakePage({
    second: visitor.page,
    pageEvaluation: () => 640,
    answers: {
      "/v1/access/communities/list": {
        body: { communities: [{ id: "community-id", slug: "proof-0a1b2c3d" }] },
      },
    },
  });
  // The visitor's page is at its own website.
  const lines: string[] = [];
  const ctx = fakeContext({
    journey: shop,
    target: {
      ...stagingTarget,
      publicBytes: async (url) => {
        const statuses = copies[url] ?? [404];
        const status = statuses.length > 1 ? (statuses.shift() as number) : (statuses[0] as number);
        return { status, bytes: new Uint8Array([1]) };
      },
    },
    out: {
      log: (line: string) => void lines.push(line),
    } as unknown as ReturnType<typeof fakeContext>["out"],
  });
  ctx.store.setSecret(ctx.email, "totpSecret", "FAKESECRET");
  return { ...fake, visitor, asked, ctx, lines };
}

function inOrder(log: readonly string[], entries: readonly string[]): void {
  let from = 0;
  for (const entry of entries) {
    const at = log.indexOf(entry, from);
    expect(at, `${entry} after position ${String(from)}`).toBeGreaterThanOrEqual(0);
    from = at + 1;
  }
}

async function failsAndCleans(given: Setup, message: string) {
  const { page, log, ctx } = setup(given);
  await expect(shop.run(page, ctx)).rejects.toThrow(message);
  inOrder(log, [PRODUCT_GONE, CATEGORY_GONE]);
}

const changed = (at: number, answer: { status: number; body: unknown }) =>
  ANSWERS.map((original, index) => (index === at ? answer : original)) as typeof ANSWERS;

afterEach(() => {
  vi.useRealTimers();
});

describe("shop", () => {
  it("is a later journey of the shared Community Admin, with one email code", () => {
    expect(shop).toMatchObject({
      name: "shop",
      needs: "billing-checkout",
      identity: "office",
      role: "community_admin",
      emailCodeBudget: 1,
    });
    expect(shop.allow).toEqual({ console: [], requests: [] });
  });

  it("shows the product on the website with its picture, sees it refused, and leaves nothing", async () => {
    const { page, log, ctx, asked } = setup();
    await shop.run(page, ctx);

    inOrder(log, [
      'click role(button,"Add category",exact)',
      'setInputFiles role(dialog) > label("Main picture file",exact)',
      HIDE,
      HIDE,
      REMOVE_PICTURE,
      PRODUCT_GONE,
      CATEGORY_GONE,
    ]);
    const api = stagingTarget.apiOrigin(ctx.zone);
    const list = `${api}/v1/public/shop/products?community=community-id`;
    const one = `${api}/v1/public/shop/products/product-id?community=community-id`;
    expect(asked.map((request) => request.url)).toEqual([
      list,
      one,
      `${api}/v1/public/shop/checkout`,
      list,
      one,
      list,
      list,
    ]);
    expect(JSON.parse(asked[2]?.body ?? "{}")).toMatchObject({
      community: "community-id",
      items: [{ productId: "product-id", quantity: 1 }],
      expectedTotalCents: 1250,
      adult: true,
    });
  });

  it("fails if the website's list does not show the product", async () => {
    await failsAndCleans({ answers: changed(0, EMPTY) }, "the website's list does not show");
  });

  it("fails if the product has no picture on the website", async () => {
    await failsAndCleans({ answers: changed(0, listed()) }, "has no picture");
  });

  it("fails if an order is taken while the shop can't take payments", async () => {
    await failsAndCleans(
      { answers: changed(2, { status: 201, body: { url: "x" } }) },
      "an order was answered 201",
    );
  });

  it("fails if a hidden product is still in the list", async () => {
    await failsAndCleans(
      { answers: changed(3, listed(FIRST)) },
      "a hidden product is still listed",
    );
  });

  it("fails if a hidden product still answers at its own address", async () => {
    await failsAndCleans(
      { answers: changed(4, { status: 200, body: {} }) },
      "a hidden product's own address answered 200",
    );
  });

  it("fails if a removed picture stays in the list", async () => {
    await failsAndCleans({ answers: changed(6, listed(SECOND)) }, "a removed picture is still");
  });

  it.each([
    ["a hidden product's", { [FIRST]: [200], [SECOND]: [200, 403] }],
    ["a removed", { [FIRST]: [200, 403], [SECOND]: [200] }],
  ])("fails if %s picture is still served", async (_what, copies) => {
    vi.useFakeTimers();
    const run = failsAndCleans({ copies }, "the public copy is still served");
    await vi.advanceTimersByTimeAsync(10 * 60 * 1000);
    await run;
  });
});
