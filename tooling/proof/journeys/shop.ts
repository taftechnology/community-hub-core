import type { Page } from "@playwright/test";

import type { Journey, JourneyContext } from "../src/journey.js";
import { openAdmin } from "../src/screens.js";
import { setCommunity } from "./lib/community.js";
import { TURNSTILE_TEST_TOKEN, readerAddress } from "./lib/forms-data.js";
import { readCommunityId, saveWebsiteAddress } from "./lib/forms.js";
import { startAsInvitee } from "./lib/invitee.js";
import { openNavScreen } from "./lib/nav.js";
import { card, publicCopyDecodes, shown, waitUntilCopyRefused } from "./lib/pictures.js";
import { waitForPlan } from "./lib/plan.js";
import { pictureFile } from "./lib/synthetic.js";
import { openWebsite, websiteOrigin, type Website, type WebsiteAnswer } from "./lib/website.js";

// The shop: a category and a product with a picture, read from the parish website. A hidden product
// is gone from the list and from its own address, its picture's public copy is removed, and so is
// the copy of a picture that is taken away. No order is taken while the shop can't take payments.

const STEP_MS = 30_000;

const PRICE = "12.50";
const PRICE_CENTS = 1250;
/** `apps/admin/src/shop-pictures.tsx`. */
const PICTURES_BOX = "I confirm that no child can be seen in these pictures.";

interface Listed {
  id: string;
  name: string;
  pictures: { url: string }[];
}

function button(page: Page, name: string) {
  return page.getByRole("button", { name, exact: true });
}

function dialog(page: Page) {
  return page.getByRole("dialog");
}

async function status(page: Page, message: string): Promise<void> {
  await page.getByRole("status").filter({ hasText: message }).waitFor({ timeout: STEP_MS });
}

async function tab(page: Page, name: string): Promise<void> {
  await page.getByRole("tab", { name, exact: true }).click();
}

export async function openProducts(page: Page): Promise<void> {
  await openNavScreen(page, "E-commerce", "Products");
  await page.getByRole("heading", { name: "Products", exact: true }).waitFor({ timeout: STEP_MS });
}

export async function confirmDelete(page: Page): Promise<void> {
  await page
    .getByRole("alertdialog")
    .or(page.getByRole("dialog"))
    .getByRole("button", { name: "Delete", exact: true })
    .click();
}

async function addCategory(page: Page, name: string): Promise<void> {
  await tab(page, "Categories");
  await button(page, "Add category").click();
  await dialog(page).getByLabel("Name", { exact: true }).fill(name);
  await dialog(page).getByRole("button", { name: "Save", exact: true }).click();
  await status(page, "Category added.");
}

async function addProduct(
  page: Page,
  ctx: JourneyContext,
  what: { product: string; category: string },
): Promise<void> {
  await tab(page, "Products");
  await button(page, "Add product").click();
  const form = dialog(page);
  await form.getByLabel("Name", { exact: true }).fill(what.product);
  await form.getByLabel("Category (optional)", { exact: true }).selectOption({
    label: what.category,
  });
  await form.getByLabel("Price in A$", { exact: true }).fill(PRICE);
  await form.getByLabel("Status", { exact: true }).selectOption({ label: "Active" });
  await form
    .getByLabel("Main picture file", { exact: true })
    .setInputFiles(pictureFile(ctx.tryId, 4));
  // Only an uploaded picture takes the card's name; the one on its way has another.
  await shown(card(page, "Main picture"), "the chosen product picture");
  await form.getByLabel(PICTURES_BOX, { exact: true }).check();
  await ctx.checkScreens(page);
  await form.getByRole("button", { name: "Save", exact: true }).click();
  await status(page, "Product added.");
}

/** Opens the product, lets `edit` change it, and saves. */
async function changeProduct(
  page: Page,
  product: string,
  edit: () => Promise<void>,
): Promise<void> {
  await button(page, `Edit ${product}`).click();
  await dialog(page).getByLabel("Name", { exact: true }).waitFor({ timeout: STEP_MS });
  await edit();
  await dialog(page).getByRole("button", { name: "Save", exact: true }).click();
  await status(page, "Product saved.");
}

async function setStatus(page: Page, label: string): Promise<void> {
  await dialog(page).getByLabel("Status", { exact: true }).selectOption({ label });
  // Shown again, a picture nobody confirmed asks for the box; a confirmed one does not.
  const box = dialog(page).getByLabel(PICTURES_BOX, { exact: true });
  if (label === "Active" && (await box.count()) > 0) {
    await box.check();
  }
}

/** The website's own reads, and the one write it is allowed. */
function publicShop(ctx: JourneyContext, parish: Website, community: string) {
  const base = `${ctx.target.apiOrigin(ctx.zone)}/v1/public/shop`;
  const answered = (answer: WebsiteAnswer, what: string) => {
    if (answer.blocked) {
      throw new Error(`the website was given no answer for ${what}`);
    }
    return answer;
  };
  return {
    async list(): Promise<Listed[]> {
      const answer = answered(
        await parish.get(`${base}/products?community=${community}`),
        "the products",
      );
      const products = (answer.body as { products?: Listed[] } | undefined)?.products;
      if (answer.status !== 200 || products === undefined) {
        throw new Error(`the website's product list answered ${String(answer.status)}`);
      }
      return products;
    },
    async oneStatus(id: string): Promise<number> {
      return answered(
        await parish.get(`${base}/products/${id}?community=${community}`),
        "the product",
      ).status;
    },
    async orderStatus(id: string): Promise<{ status: number; error: unknown }> {
      const answer = answered(
        await parish.post(`${base}/checkout`, {
          community,
          turnstile_token: TURNSTILE_TEST_TOKEN,
          items: [{ productId: id, quantity: 1 }],
          expectedTotalCents: PRICE_CENTS,
          name: "Proof Buyer",
          email: readerAddress(ctx.email),
          adult: true,
          return_path: "/shop",
        }),
        "the order",
      );
      return { status: answer.status, error: (answer.body as { error?: unknown })?.error };
    },
  };
}

type PublicShop = ReturnType<typeof publicShop>;

/** The product as the website lists it, with its picture. */
async function listedWithPicture(
  site: PublicShop,
  product: string,
): Promise<{ id: string; url: string }> {
  const found = (await site.list()).find((item) => item.name === product);
  if (found === undefined) {
    throw new Error("the website's list does not show the product");
  }
  const url = found.pictures[0]?.url;
  if (url === undefined) {
    throw new Error("the product has no picture on the website");
  }
  return { id: found.id, url };
}

async function prove(
  page: Page,
  ctx: JourneyContext,
  site: PublicShop,
  product: string,
): Promise<void> {
  const first = await listedWithPicture(site, product);
  if ((await site.oneStatus(first.id)) !== 200) {
    throw new Error("the product's own public address did not answer");
  }
  await publicCopyDecodes(page, ctx, first.url);

  const order = await site.orderStatus(first.id);
  if (order.status !== 409 || order.error !== "not_taking_orders") {
    throw new Error(`an order was answered ${String(order.status)}`);
  }

  await changeProduct(page, product, () => setStatus(page, "Inactive"));
  if ((await site.list()).some((item) => item.id === first.id)) {
    throw new Error("a hidden product is still listed");
  }
  const hidden = await site.oneStatus(first.id);
  if (hidden !== 404) {
    throw new Error(`a hidden product's own address answered ${String(hidden)}`);
  }
  await waitUntilCopyRefused(ctx, first.url);

  await changeProduct(page, product, () => setStatus(page, "Active"));
  const second = await listedWithPicture(site, product);
  await publicCopyDecodes(page, ctx, second.url);
  await changeProduct(page, product, async () => {
    await dialog(page).getByRole("button", { name: "Remove main picture", exact: true }).click();
  });
  const after = (await site.list()).find((item) => item.id === first.id);
  if (after === undefined || after.pictures.length > 0) {
    throw new Error("a removed picture is still on the website");
  }
  await waitUntilCopyRefused(ctx, second.url);
}

/** Deletes what was made, the product before its category. The category is tried either way. */
async function cleanUp(
  page: Page,
  what: { product: string; category: string },
  done: { product: boolean; category: boolean },
): Promise<void> {
  if (!done.category) {
    return;
  }
  let failure: unknown;
  if (done.product) {
    try {
      await openProducts(page);
      await tab(page, "Products");
      await button(page, `Delete ${what.product}`).click();
      await confirmDelete(page);
      await status(page, "Product deleted.");
    } catch (error) {
      failure = error;
    }
  }
  await openProducts(page);
  await tab(page, "Categories");
  await button(page, `Delete ${what.category}`).click();
  await confirmDelete(page);
  await status(page, "Category deleted.");
  if (failure !== undefined) {
    throw failure;
  }
}

/** A category and a product, run by the Community Admin the office journey invited. */
export const shop: Journey = {
  name: "shop",
  order: 10,
  needs: "billing-checkout",
  identity: "office",
  role: "community_admin",
  emailCodeBudget: 1,
  allow: { console: [], requests: [] },
  timeLimitMs: 12 * 60 * 1000,
  async run(page, ctx) {
    const what = { product: `Proof item ${ctx.tryId}`, category: `Proof shelf ${ctx.tryId}` };
    await startAsInvitee(page, ctx);
    await waitForPlan(page, ctx, { group: "E-commerce", label: "Products" });
    const community = await readCommunityId(page, ctx);
    // The product only answers a website the parish has saved.
    await saveWebsiteAddress(page, websiteOrigin(ctx));

    const visitor = await page.context().newPage();
    const done = { product: false, category: false };
    try {
      const site = publicShop(ctx, await openWebsite(visitor, ctx), community);
      await openProducts(page);
      done.category = true;
      await addCategory(page, what.category);
      done.product = true;
      await addProduct(page, ctx, what);
      await prove(page, ctx, site, what.product);
    } catch (error) {
      try {
        await openAdmin(page, ctx.adminUrl);
        await setCommunity(page, ctx);
        await cleanUp(page, what, done);
      } catch {
        // The first failure is the one to report.
        ctx.out.log("shop: the product or its category may be left");
      }
      throw error;
    } finally {
      await visitor.close();
    }
    await cleanUp(page, what, done);
  },
};
