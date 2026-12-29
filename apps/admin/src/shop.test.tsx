import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import axe from "axe-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { formatMoney } from "./membership-api";
import { shrinkPicture } from "./picture-shrink";
import { clearCommunitySuspended } from "./suspended-communities";
import { communitiesLoaded } from "./test-support/communities-list";
import { FakeXhr } from "./test-support/bulletins-harness";
import {
  accessFor,
  CATEGORIES,
  CATEGORY_CREATE,
  CATEGORY_DELETE,
  CATEGORY_UPDATE,
  cleanup,
  COMPLETE,
  CREATE,
  DELETE,
  installApi,
  json,
  LIST,
  listBody,
  makeCategory,
  makeDetail,
  makeProduct,
  picture,
  READ,
  renderShop,
  SETTINGS,
  SETTINGS_SAVE,
  settingsBody,
  SLUG,
  UPDATE,
  UPLOADS,
  uuid,
  type Handler,
} from "./test-support/shop-harness";

vi.mock("./picture-shrink", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./picture-shrink")>();
  return { ...actual, shrinkPicture: vi.fn() };
});

const BOX = "I confirm that no child can be seen in these pictures.";

const settle = async () => {
  await act(async () => {});
  await act(async () => {});
};
const clickOn = (node: HTMLElement) => {
  node.focus();
  fireEvent.click(node);
};
const click = (name: string | RegExp) => {
  clickOn(screen.getByRole("button", { name }));
};
const type = (label: string | RegExp, value: string) => {
  fireEvent.change(screen.getByLabelText(label), { target: { value } });
};
const valueOf = (label: string | RegExp) =>
  (screen.getByLabelText(label) as HTMLInputElement).value;
const dialog = (name: string) => screen.findByRole("dialog", { name });
const press = (inside: HTMLElement, name: string | RegExp) => {
  clickOn(within(inside).getByRole("button", { name }));
};
const openTab = (name: string) => {
  clickOn(screen.getByRole("tab", { name }));
};
const axeClean = async (node: Element) => {
  const result = await axe.run(node, {
    rules: { "color-contrast": { enabled: false }, region: { enabled: false } },
  });
  expect(result.violations).toEqual([]);
};
/** The words that a field is described by: where its error is said. */
const saidBy = (label: string | RegExp) =>
  (screen.getByLabelText(label).getAttribute("aria-describedby") ?? "")
    .split(" ")
    .map((id) => document.getElementById(id)?.textContent ?? "")
    .join(" ");

const books = makeCategory({ name: "Books", products: 2 });
const empty = makeCategory({ name: "Gifts" });
const categories = () => json(200, { categories: [books, empty] });

function api(handlers: Record<string, Handler> = {}) {
  return installApi({
    [LIST]: () => json(200, listBody([])),
    [CATEGORIES]: categories,
    [SETTINGS]: () => json(200, settingsBody()),
    ...handlers,
  });
}

async function openAdd(handlers: Record<string, Handler> = {}) {
  const service = api(handlers);
  renderShop();
  await screen.findByText("No products yet");
  click("Add product");
  const form = await dialog("Add product");
  await within(form).findByRole("option", { name: "Books" });
  return { service, form };
}

async function openEdit(
  over: Parameters<typeof makeDetail>[0] = {},
  handlers: Record<string, Handler> = {},
) {
  const detail = makeDetail(over);
  const row = makeProduct({ id: detail.id, name: detail.name, sku: detail.sku });
  const service = api({
    [LIST]: () => json(200, listBody([row])),
    [READ]: () => json(200, { product: detail }),
    [UPDATE]: () => json(200, { updated: true }),
    ...handlers,
  });
  renderShop();
  clickOn(await screen.findByRole("button", { name: /^Edit Candle/ }));
  const form = await dialog("Edit product");
  await within(form).findByLabelText("Name");
  return { service, form, detail };
}

const choose = async (label: string) => {
  fireEvent.change(screen.getByLabelText(label), {
    target: { files: [new File(["synthetic"], "synthetic.png", { type: "image/png" })] },
  });
  for (;;) {
    await settle();
    const waiting = FakeXhr.instances.filter((xhr) => xhr.status === 0 && xhr.body !== null);
    if (waiting.length === 0) {
      return;
    }
    await act(async () => {
      for (const xhr of waiting) {
        xhr.finish(204);
      }
    });
  }
};

const uploads: Record<string, Handler> = {
  [UPLOADS]: () =>
    json(200, { uploadId: "upload-1", url: "https://store.example.test/", fields: { key: "k" } }),
  [COMPLETE]: () => json(200, { fileId: uuid() }),
};

describe("Shop products screen", () => {
  beforeEach(() => {
    sessionStorage.clear();
    FakeXhr.reset();
    vi.stubGlobal("XMLHttpRequest", FakeXhr);
    vi.spyOn(URL, "createObjectURL").mockImplementation(() => "blob:synthetic");
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined);
    vi.mocked(shrinkPicture).mockImplementation(() =>
      Promise.resolve({
        kind: "ok",
        file: new File(["jpeg"], "picture.jpg", { type: "image/jpeg" }),
      }),
    );
  });
  afterEach(() => {
    cleanup();
    clearCommunitySuspended(SLUG);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  describe("access, the list and its states", () => {
    it.each([
      [{ manage: false }, "You do not have access to this page."],
      [{ entitled: false }, /is not included in your plan/],
    ])("asks the service nothing for %o", async (who, words) => {
      const service = installApi({});
      renderShop(accessFor(who));
      await communitiesLoaded();
      await settle();
      expect(screen.getByText(words)).toBeTruthy();
      expect(service.calls).toHaveLength(0);
    });

    it("shows the cards and each product", async () => {
      api({
        [LIST]: () =>
          json(
            200,
            listBody(
              [
                makeProduct({
                  name: "Rosary",
                  sku: "ROS-1",
                  categoryName: "Books",
                  priceCents: 120005,
                  sold: 3,
                  status: "sold_out",
                  pictureUrl: "https://bucket.example.test/p",
                }),
              ],
              { total: 7, active: 4 },
            ),
          ),
      });
      const view = renderShop();
      const table = await screen.findByRole("table", { name: "Products" });
      for (const words of ["Rosary", "ROS-1", "Books", formatMoney(120005), "3", "Sold out"]) {
        expect(within(table).getByText(words)).toBeTruthy();
      }
      expect(
        within(screen.getByRole("group", { name: "Total products" })).getByText("7"),
      ).toBeTruthy();
      expect(
        within(screen.getByRole("group", { name: "Active products" })).getByText("4"),
      ).toBeTruthy();
      expect(table.querySelector("img")?.getAttribute("src")).toBe("https://bucket.example.test/p");
      expect(screen.getByRole("button", { name: "Edit Rosary, ROS-1" })).toBeTruthy();
      expect(screen.getByRole("button", { name: "Delete Rosary, ROS-1" })).toBeTruthy();
      await axeClean(view.container);
    });

    it("searches, filters by category and pages by cursor", async () => {
      const service = api({
        [LIST]: (body) =>
          json(
            200,
            listBody([makeProduct()], {
              nextCursor: body.cursor === undefined ? "page-2" : null,
              total: 26,
            }),
          ),
      });
      renderShop();
      await screen.findByRole("table", { name: "Products" });
      click("Next page");
      await screen.findByRole("button", { name: "Previous page" });
      expect(service.bodies(LIST).at(-1)).toEqual({ communitySlug: SLUG, cursor: "page-2" });
      click("Previous page");
      await screen.findByRole("button", { name: "Next page" });
      expect(service.bodies(LIST).at(-1)).toEqual({ communitySlug: SLUG });
      click("Next page");
      await screen.findByRole("button", { name: "Previous page" });
      type("Search by name or SKU", "  ros ");
      click("Search");
      await settle();
      expect(service.bodies(LIST).at(-1)).toEqual({ communitySlug: SLUG, search: "ros" });
      await screen.findByRole("option", { name: "Books" });
      type("Category", books.id);
      await settle();
      expect(service.bodies(LIST).at(-1)).toEqual({
        communitySlug: SLUG,
        search: "ros",
        categoryId: books.id,
      });
    });

    it("goes back a page when the last product of a later page is deleted", async () => {
      const first = makeProduct({ name: "First page candle" });
      const last = makeProduct({ name: "Last candle", sku: null });
      let gone = false;
      const service = api({
        [LIST]: (body) =>
          json(
            200,
            body.cursor === undefined
              ? listBody([first], { nextCursor: gone ? null : "page-2" })
              : listBody(gone ? [] : [last], { total: gone ? 1 : 2 }),
          ),
        [DELETE]: () => {
          gone = true;
          return json(200, { deleted: true });
        },
      });
      renderShop();
      await screen.findByText("First page candle");
      click("Next page");
      await screen.findByText("Last candle");
      click("Delete Last candle");
      press(await screen.findByRole("dialog", { name: "Delete product?" }), "Delete");
      expect(await screen.findByText("First page candle")).toBeTruthy();
      expect(screen.getByText("Product deleted.")).toBeTruthy();
      expect(screen.queryByRole("button", { name: "Previous page" })).toBeNull();
      expect(service.count(LIST)).toBe(4);
    });

    it("stops at the first page when every page comes back empty", async () => {
      let calls = 0;
      const service = api({
        [LIST]: () =>
          json(200, ++calls === 1 ? listBody([makeProduct()], { nextCursor: "p2" }) : listBody([])),
      });
      renderShop();
      await screen.findByRole("table", { name: "Products" });
      click("Next page");
      expect(await screen.findByText("No products yet")).toBeTruthy();
      await settle();
      expect(service.count(LIST)).toBe(3);
    });

    it("says when nothing matches, and offers Retry after a failure", async () => {
      let calls = 0;
      api({ [LIST]: () => (++calls === 1 ? json(500) : json(200, listBody([]))) });
      renderShop();
      expect(await screen.findByText("Couldn't load products. Try again.")).toBeTruthy();
      click("Retry");
      expect(await screen.findByText("No products yet")).toBeTruthy();
      type("Search by name or SKU", "zzz");
      click("Search");
      expect(await screen.findByText("No products match")).toBeTruthy();
    });

    it.each([
      ["a read-only community", accessFor(), "read_only" as const],
      ["a suspended community", accessFor({ suspended: true }), "ok" as const],
    ])("turns every change off in %s", async (_label, access, billing) => {
      api({
        [LIST]: () => json(200, listBody([makeProduct({ name: "Rosary", sku: null })])),
        [SETTINGS]: () => json(200, settingsBody({ pickupText: "Hall, Sunday" })),
      });
      renderShop(access, billing);
      await screen.findByRole("table", { name: "Products" });
      const off = (name: string) =>
        expect(screen.getByRole("button", { name }).getAttribute("aria-disabled")).toBe("true");
      off("Add product");
      off("Edit Rosary");
      off("Delete Rosary");
      if (billing === "read_only") {
        expect(screen.getByText("Read-only until billing is settled.")).toBeTruthy();
      }
      openTab("Categories");
      await screen.findByText("Books");
      off("Add category");
      off("Edit Books");
      off("Delete Gifts");
      openTab("Settings");
      await screen.findByLabelText("How buyers collect their order");
      off("Save");
      expect(
        screen
          .getByRole("switch", { name: "Our prices include GST" })
          .getAttribute("aria-disabled"),
      ).toBe("true");
    });
  });

  describe("adding and editing a product", () => {
    it("sends every field, with the money as whole cents", async () => {
      const { service, form } = await openAdd({ [CREATE]: () => json(200, { id: uuid() }) });
      type("Name", "Candle");
      type("SKU (optional)", "CAN-1");
      type("Category (optional)", books.id);
      type("Description (optional)", "Beeswax");
      type("Price in A$", "19.99");
      type("Cost in A$ (optional)", "0.29");
      type("Status", "inactive");
      fireEvent.click(screen.getByLabelText("Featured"));
      fireEvent.click(screen.getByLabelText("No GST on this product"));
      await axeClean(form);
      press(form, "Save");
      await waitFor(() => expect(service.count(CREATE)).toBe(1));
      expect(service.bodies(CREATE)[0]).toEqual({
        communitySlug: SLUG,
        name: "Candle",
        sku: "CAN-1",
        categoryId: books.id,
        description: "Beeswax",
        priceCents: 1999,
        costCents: 29,
        featured: true,
        gstFree: true,
        status: "inactive",
      });
      expect(await screen.findByText("Product added.")).toBeTruthy();
      expect(screen.queryByRole("dialog")).toBeNull();
    });

    it("sends the empty fields as none", async () => {
      const { service, form } = await openAdd({ [CREATE]: () => json(200, { id: uuid() }) });
      type("Name", "Candle");
      type("Price in A$", "1");
      press(form, "Save");
      await waitFor(() => expect(service.count(CREATE)).toBe(1));
      expect(service.bodies(CREATE)[0]).toMatchObject({
        sku: null,
        categoryId: null,
        description: null,
        priceCents: 100,
        costCents: null,
        status: "draft",
      });
    });

    it.each([
      ["0.99", ""],
      ["10000.01", ""],
      ["12.345", ""],
      ["", ""],
      ["12", "-1"],
      ["12", "1.005"],
      ["12", "10000.01"],
    ])("refuses price %j and cost %j before sending", async (price, cost) => {
      const { service, form } = await openAdd();
      type("Name", "Candle");
      type("Price in A$", price);
      type("Cost in A$ (optional)", cost);
      press(form, "Save");
      const field = cost === "" ? "Price in A$" : "Cost in A$ (optional)";
      expect(screen.getByLabelText(field).getAttribute("aria-invalid")).toBe("true");
      expect(document.activeElement).toBe(screen.getByLabelText(field));
      expect(service.count(CREATE)).toBe(0);
    });

    it("asks for a name", async () => {
      const { service, form } = await openAdd();
      type("Price in A$", "5");
      press(form, "Save");
      expect(saidBy("Name")).toContain("Enter a name.");
      expect(service.count(CREATE)).toBe(0);
    });

    it("fills the form from the product and saves over its version", async () => {
      const { service, form, detail } = await openEdit({
        version: 4,
        priceCents: 1205,
        costCents: 700,
        description: "Old",
        categoryId: books.id,
      });
      expect(valueOf("Price in A$")).toBe("12.05");
      expect(valueOf("Cost in A$ (optional)")).toBe("7");
      expect(valueOf("Category (optional)")).toBe(books.id);
      press(form, "Save");
      await waitFor(() => expect(service.count(UPDATE)).toBe(1));
      expect(service.bodies(UPDATE)[0]).toMatchObject({
        id: detail.id,
        version: 4,
        priceCents: 1205,
        costCents: 700,
      });
      expect(service.bodies(UPDATE)[0]).not.toHaveProperty("main");
      expect(service.bodies(UPDATE)[0]).not.toHaveProperty("gallery");
      expect(service.bodies(UPDATE)[0]).not.toHaveProperty("noChildrenConfirmed");
      expect(await screen.findByText("Product saved.")).toBeTruthy();
      await waitFor(() =>
        expect(document.activeElement).toBe(screen.getByRole("button", { name: /^Edit Candle/ })),
      );
    });

    it.each([
      ["sku_taken", "SKU (optional)", "Another product already has this SKU."],
      ["category_gone", "Category (optional)", "This category no longer exists."],
    ])("says %s beside its field and keeps what was typed", async (code, label, words) => {
      const { form } = await openEdit({}, { [UPDATE]: () => json(409, { code }) });
      type("Name", "Typed name");
      press(form, "Save");
      await waitFor(() => expect(saidBy(label)).toContain(words));
      expect(document.activeElement).toBe(screen.getByLabelText(label));
      expect(valueOf("Name")).toBe("Typed name");
    });

    it.each([
      [409, "limit_reached", /500 products/],
      [402, "", "Read-only until billing is settled."],
      [403, "", "You do not have permission to do that."],
      [404, "", "This product no longer exists."],
      [502, "pictures_failed", /pictures couldn't be published, so nothing was saved/],
      [500, "", "The product could not be saved. Try again."],
    ])("says a %i %s refusal and keeps what was typed", async (status, code, words) => {
      const { form } = await openEdit({}, { [UPDATE]: () => json(status, { code }) });
      type("Name", "Typed name");
      press(form, "Save");
      expect(await within(form).findByText(words)).toBeTruthy();
      expect(valueOf("Name")).toBe("Typed name");
    });

    it("moves to the message of a refused save, again when it is the same one", async () => {
      const { service } = await openEdit({}, { [UPDATE]: () => json(500) });
      const form = screen.getByRole("dialog", { name: "Edit product" });
      type("Name", "Typed name");
      for (const times of [1, 2]) {
        screen.getByLabelText("Name").focus();
        press(form, "Save");
        await waitFor(() => expect(service.count(UPDATE)).toBe(times));
        const message = await within(form).findByRole("group", {
          name: "The product could not be saved. Try again.",
        });
        await waitFor(() => expect(document.activeElement).toBe(message));
        // Focus reads it: as an alert too it would be said twice.
        expect(within(form).queryByRole("alert")).toBeNull();
      }
      expect(valueOf("Name")).toBe("Typed name");
    });

    it("moves to the message about a picture that did not upload, each time", async () => {
      const { form } = await openAdd({ [UPLOADS]: () => json(500) });
      type("Name", "Candle");
      type("Price in A$", "5");
      await choose("Main picture file");
      for (let times = 0; times < 2; times += 1) {
        screen.getByLabelText("Name").focus();
        press(form, "Save");
        const message = within(form).getByRole("group", { name: /A picture did not upload/ });
        await waitFor(() => expect(document.activeElement).toBe(message));
      }
    });

    it("keeps what was typed when offline", async () => {
      const { form } = await openEdit(
        {},
        { [UPDATE]: () => Promise.reject(new TypeError("offline")) },
      );
      type("Name", "Typed name");
      press(form, "Save");
      expect(await within(form).findByText(/You seem to be offline/)).toBeTruthy();
      expect(valueOf("Name")).toBe("Typed name");
    });

    it("on a conflict keeps what was typed and loads the newer version on request", async () => {
      let reads = 0;
      const detail = makeDetail({ version: 1 });
      const { service, form } = await openEdit(detail, {
        [READ]: () =>
          json(200, {
            product:
              ++reads === 1 ? detail : { ...detail, version: 2, name: "Their name", sku: "THEIRS" },
          }),
        [UPDATE]: (body) =>
          body.version === 1 ? json(409, { code: "conflict" }) : json(200, { updated: true }),
      });
      type("Name", "My name");
      press(form, "Save");
      expect(await within(form).findByText("Someone else changed this product.")).toBeTruthy();
      expect(valueOf("Name")).toBe("My name");
      press(form, "Load the newer version");
      await waitFor(() => expect(valueOf("SKU (optional)")).toBe("THEIRS"));
      expect(valueOf("Name")).toBe("My name");
      press(form, "Save");
      await waitFor(() => expect(service.count(UPDATE)).toBe(2));
      expect(service.bodies(UPDATE)[1]).toMatchObject({
        version: 2,
        name: "My name",
        sku: "THEIRS",
      });
    });
  });

  describe("pictures and the confirmation", () => {
    it("uploads a main picture and more, and describes them", async () => {
      const { service, form } = await openAdd({
        ...uploads,
        [CREATE]: () => json(200, { id: uuid() }),
      });
      type("Name", "Candle");
      type("Price in A$", "5");
      await choose("Main picture file");
      await choose("Gallery files");
      expect(service.bodies(UPLOADS)[0]).toMatchObject({ purpose: "product_picture" });
      fireEvent.change(
        within(screen.getByRole("group", { name: "Main picture" })).getByLabelText(
          "Describe this picture",
        ),
        { target: { value: " A candle " } },
      );
      // A draft is not shown on the website, so nothing is asked.
      expect(screen.queryByRole("checkbox", { name: BOX })).toBeNull();
      await axeClean(form);
      press(form, "Save");
      await waitFor(() => expect(service.count(CREATE)).toBe(1));
      const sent = service.bodies(CREATE)[0]!;
      expect(sent.main).toMatchObject({ alt: "A candle" });
      expect(sent.gallery).toHaveLength(1);
      expect(sent).not.toHaveProperty("noChildrenConfirmed");
    });

    it.each([
      ["draft", false],
      ["inactive", false],
      ["active", true],
      ["sold_out", true],
    ])("with a new picture and status %s asks for the box: %s", async (status, asks) => {
      const { service, form } = await openAdd({
        ...uploads,
        [CREATE]: () => json(200, { id: uuid() }),
      });
      type("Name", "Candle");
      type("Price in A$", "5");
      await choose("Main picture file");
      type("Status", status);
      expect(screen.queryByRole("checkbox", { name: BOX }) !== null).toBe(asks);
      press(form, "Save");
      if (asks) {
        expect(service.count(CREATE)).toBe(0);
        const box = screen.getByRole("checkbox", { name: BOX });
        expect(box.getAttribute("aria-invalid")).toBe("true");
        expect(document.activeElement).toBe(box);
        expect(screen.getByRole("alert").textContent).toMatch(/Confirm that no child/);
        fireEvent.click(box);
        press(form, "Save");
      }
      await waitFor(() => expect(service.count(CREATE)).toBe(1));
      expect(service.bodies(CREATE)[0]!.noChildrenConfirmed).toBe(asks ? true : undefined);
    });

    it("needs no box without a picture", async () => {
      await openAdd();
      type("Status", "active");
      expect(screen.queryByRole("checkbox", { name: BOX })).toBeNull();
    });

    it("asks again for each new picture", async () => {
      await openEdit({ status: "active", main: picture() }, uploads);
      expect(screen.queryByRole("checkbox", { name: BOX })).toBeNull();
      await choose("Gallery files");
      const box = screen.getByRole("checkbox", { name: BOX }) as HTMLInputElement;
      fireEvent.click(box);
      expect(box.checked).toBe(true);
      await choose("Gallery files");
      expect(box.checked).toBe(false);
    });

    it("asks for the box when a stored, unconfirmed picture becomes Active", async () => {
      const { service, form } = await openEdit({ main: picture({ confirmed: false }) });
      type("Status", "active");
      press(form, "Save");
      expect(service.count(UPDATE)).toBe(0);
      fireEvent.click(screen.getByRole("checkbox", { name: BOX }));
      press(form, "Save");
      await waitFor(() => expect(service.count(UPDATE)).toBe(1));
      expect(service.bodies(UPDATE)[0]).toMatchObject({ noChildrenConfirmed: true });
      expect(service.bodies(UPDATE)[0]).not.toHaveProperty("main");
    });

    it("shows the box when the service asks for it, and keeps what was typed", async () => {
      const { form } = await openEdit(
        { status: "active", main: picture() },
        {
          [UPDATE]: () => json(422, { code: "confirm_no_children", field: "noChildrenConfirmed" }),
        },
      );
      type("Name", "Typed name");
      press(form, "Save");
      const box = await screen.findByRole("checkbox", { name: BOX });
      await waitFor(() => expect(document.activeElement).toBe(box));
      expect(box.getAttribute("aria-invalid")).toBe("true");
      expect(valueOf("Name")).toBe("Typed name");
    });

    it("says which picture the service refused", async () => {
      const { form } = await openEdit(
        { main: picture() },
        { [UPDATE]: () => json(422, { code: "picture_invalid", field: "main" }) },
      );
      press(form, "Save");
      expect(
        await within(form).findByText("The main picture can't be used. Remove it and add another."),
      ).toBeTruthy();
    });

    it("sends a removed main picture as none", async () => {
      const { service, form } = await openEdit({ main: picture() });
      click("Remove main picture");
      press(form, "Save");
      await waitFor(() => expect(service.count(UPDATE)).toBe(1));
      expect(service.bodies(UPDATE)[0]).toMatchObject({ main: null });
    });
  });

  describe("deleting a product", () => {
    it("asks first, says what orders keep, and then deletes", async () => {
      const row = makeProduct({ name: "Rosary", sku: null });
      const service = api({
        [LIST]: () => json(200, listBody([row])),
        [DELETE]: () => json(200, { deleted: true }),
      });
      renderShop();
      await screen.findByRole("table", { name: "Products" });
      click("Delete Rosary");
      const ask = await screen.findByRole("dialog", { name: "Delete product?" });
      expect(ask.textContent).toContain("Orders keep the name and price they were made with.");
      expect(service.count(DELETE)).toBe(0);
      press(ask, "Delete");
      expect(await screen.findByText("Product deleted.")).toBeTruthy();
      expect(service.bodies(DELETE)).toEqual([{ communitySlug: SLUG, id: row.id }]);
    });
  });

  describe("categories", () => {
    const open = async (handlers: Record<string, Handler> = {}) => {
      const service = api(handlers);
      const view = renderShop();
      await screen.findByText("No products yet");
      openTab("Categories");
      await screen.findByText("Books");
      return { service, view };
    };

    it("lists them with colour names and counts, and keeps one in use", async () => {
      const { view } = await open();
      expect(screen.getByText("2 products")).toBeTruthy();
      expect(screen.getByText("0 products")).toBeTruthy();
      expect(screen.getAllByText("Blue")).toHaveLength(2);
      const used = screen.getByRole("button", { name: "Delete Books" });
      expect(used.getAttribute("aria-disabled")).toBe("true");
      expect(
        document.getElementById(used.getAttribute("aria-describedby") ?? "")?.textContent,
      ).toContain("can't be deleted");
      fireEvent.click(used);
      expect(screen.queryByRole("dialog")).toBeNull();
      await axeClean(view.container);
    });

    it("adds one and edits one over its version", async () => {
      const { service } = await open({
        [CATEGORY_CREATE]: () => json(200, { id: uuid() }),
        [CATEGORY_UPDATE]: () => json(200, { updated: true }),
      });
      click("Add category");
      const form = await dialog("Add category");
      type("Name", "Clothes");
      type("Description (optional)", "Shirts");
      type("Colour", "teal");
      press(form, "Save");
      await waitFor(() => expect(service.count(CATEGORY_CREATE)).toBe(1));
      expect(service.bodies(CATEGORY_CREATE)[0]).toEqual({
        communitySlug: SLUG,
        name: "Clothes",
        description: "Shirts",
        colour: "teal",
      });
      expect(await screen.findByText("Category added.")).toBeTruthy();
      click("Edit Books");
      press(await dialog("Edit category"), "Save");
      await waitFor(() => expect(service.count(CATEGORY_UPDATE)).toBe(1));
      expect(service.bodies(CATEGORY_UPDATE)[0]).toMatchObject({
        id: books.id,
        version: 1,
        description: null,
      });
    });

    it.each([
      ["name_taken", "Another category already has this name."],
      ["limit_reached", /50 categories/],
      ["conflict", "Someone else changed this category."],
    ])("says %s and keeps what was typed", async (code, words) => {
      await open({ [CATEGORY_CREATE]: () => json(409, { code }) });
      click("Add category");
      const form = await dialog("Add category");
      type("Name", "Clothes");
      press(form, "Save");
      expect(await within(form).findByText(words)).toBeTruthy();
      expect(valueOf("Name")).toBe("Clothes");
    });

    it("says why when the service finds the category in use", async () => {
      await open({ [CATEGORY_DELETE]: () => json(409, { code: "category_in_use" }) });
      click("Delete Gifts");
      const ask = await screen.findByRole("dialog", { name: "Delete category?" });
      press(ask, "Delete");
      expect(await within(ask).findByText(/has products, so it can't be deleted/)).toBeTruthy();
    });
  });

  describe("settings", () => {
    const open = async (
      over: Parameters<typeof settingsBody>[0],
      handlers: Record<string, Handler> = {},
      access = accessFor(),
    ) => {
      const service = api({ [SETTINGS]: () => json(200, settingsBody(over)), ...handlers });
      const view = renderShop(access);
      await screen.findByText("No products yet");
      openTab("Settings");
      await screen.findByLabelText("How buyers collect their order");
      return { service, view };
    };
    const gst = () => screen.getByRole("switch", { name: "Our prices include GST" });

    it("says the shop can't take orders without the pick-up text, and saves it", async () => {
      const { service, view } = await open(
        { pricesIncludeGst: true },
        { [SETTINGS_SAVE]: () => json(200, { saved: true }) },
      );
      expect(screen.getByText(/can't take orders until/)).toBeTruthy();
      await axeClean(view.container);
      type("How buyers collect their order", "At the hall");
      click("Save");
      await waitFor(() => expect(service.count(SETTINGS_SAVE)).toBe(1));
      expect(service.bodies(SETTINGS_SAVE)[0]).toEqual({
        communitySlug: SLUG,
        pickupText: "At the hall",
        pricesIncludeGst: true,
      });
      expect(await screen.findByText("Pick-up text saved.")).toBeTruthy();
    });

    it("keeps typed text when the save fails and when the tab is left", async () => {
      await open({ pickupText: "Old" }, { [SETTINGS_SAVE]: () => json(500) });
      type("How buyers collect their order", "New words");
      click("Save");
      expect(await screen.findByText(/could not be saved/)).toBeTruthy();
      expect(valueOf("How buyers collect their order")).toBe("New words");
      openTab("Categories");
      openTab("Settings");
      await screen.findByLabelText("How buyers collect their order");
      expect(valueOf("How buyers collect their order")).toBe("New words");
    });

    it("saves the GST switch with the stored text, not the unsaved one", async () => {
      const { service } = await open(
        { pickupText: "Old" },
        { [SETTINGS_SAVE]: () => json(200, { saved: true }) },
      );
      type("How buyers collect their order", "Not saved yet");
      fireEvent.click(gst());
      await waitFor(() => expect(service.count(SETTINGS_SAVE)).toBe(1));
      expect(service.bodies(SETTINGS_SAVE)[0]).toEqual({
        communitySlug: SLUG,
        pickupText: "Old",
        pricesIncludeGst: true,
      });
      expect(valueOf("How buyers collect their order")).toBe("Not saved yet");
    });

    it.each([
      [true, "To turn this on, add your ABN in the giving settings"],
      [false, "someone who manages the giving settings must add your ABN there"],
    ])("without an ABN keeps GST off (may open settings: %s)", async (may, words) => {
      const { service } = await open({ hasAbn: false }, {}, accessFor({ givingSettings: may }));
      expect(screen.getByText(new RegExp(words))).toBeTruthy();
      expect(screen.queryByRole("link") !== null).toBe(may);
      expect(gst().getAttribute("aria-disabled")).toBe("true");
      fireEvent.click(gst());
      await settle();
      expect(service.count(SETTINGS_SAVE)).toBe(0);
    });

    it("says abn_missing when the ABN has gone", async () => {
      await open({}, { [SETTINGS_SAVE]: () => json(409, { code: "abn_missing" }) });
      fireEvent.click(gst());
      expect(
        await screen.findByText("Add your ABN in the giving settings before you turn this on."),
      ).toBeTruthy();
    });
  });
});
