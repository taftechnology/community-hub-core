import "./test-support/prosemirror-dom";

import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import axe from "axe-core";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { bulletinsCsv } from "./bulletins-csv";
import { chooseCommunity, communitiesLoaded } from "./test-support/communities-list";
import {
  cleanup,
  DELETE,
  detailOf,
  DOWNLOAD,
  DUPLICATE,
  GET,
  installApi,
  json,
  LIST,
  listBody,
  makeRow,
  manageAccess,
  OPEN,
  OTHER_SLUG,
  renderBulletins,
  SET_STATUS,
  SLUG,
  VIEW,
} from "./test-support/bulletins-harness";

function threeRows() {
  return [
    makeRow({ title: "Easter Bulletin", publishDate: "2026-04-05", views: 10, downloads: 1 }),
    makeRow({ title: "Advent Bulletin", status: "draft", publishDate: "2026-12-01", views: 5 }),
    makeRow({
      title: "Christmas Bulletin",
      kind: "text",
      publishDate: "2026-12-25",
      views: 15,
      downloads: 3,
    }),
  ];
}

function rowOf(title: string): HTMLElement {
  const row = screen.getByText(title).closest("[role=row]");
  if (row === null) {
    throw new Error(`no row for ${title}`);
  }
  return row as HTMLElement;
}

async function loaded(rows = threeRows()) {
  const api = installApi({ [LIST]: () => json(200, listBody(rows)) });
  const view = renderBulletins();
  await screen.findByText(rows[0]!.title);
  return { api, ...view, rows };
}

describe("Opening from navigation state", () => {
  async function settle(): Promise<void> {
    await act(async () => {});
    await act(async () => {});
  }

  const noManage = {
    ...manageAccess,
    permissions: { ...manageAccess.permissions, "bulletins.manage": false },
  };
  const unentitled = {
    ...manageAccess,
    entitlements: { ...manageAccess.entitlements, "module.engagement": false },
  };

  it("opens the bulletin named in the state through view once, then clears the state with a replace", async () => {
    const rows = threeRows();
    const api = installApi({
      [LIST]: () => json(200, listBody(rows)),
      [VIEW]: () => json(200, detailOf(rows[0]!)),
    });
    const { router } = renderBulletins(manageAccess, { initialState: { open: rows[0]!.id } });
    expect(await screen.findByRole("heading", { name: "Easter Bulletin" })).toBeTruthy();
    await settle();
    expect(api.calls.filter((c) => c.path === VIEW).length).toBe(1);
    expect(api.calls.find((c) => c.path === VIEW)!.body).toEqual({
      communitySlug: SLUG,
      id: rows[0]!.id,
    });
    expect(router.state.location.state).toBeNull();
    expect(router.state.historyAction).toBe("REPLACE");
    expect(router.state.location.pathname).toBe("/engagement/bulletins");
    expect(router.state.location.search).toBe("");
    expect(router.state.location.hash).toBe("");
  });

  it("starts a new bulletin once from the state and keeps the form", async () => {
    const rows = threeRows();
    const api = installApi({ [LIST]: () => json(200, listBody(rows)) });
    const { router } = renderBulletins(manageAccess, { initialState: { create: true } });
    expect(await screen.findByRole("heading", { name: "New bulletin" })).toBeTruthy();
    await settle();
    expect(screen.getByRole("heading", { name: "New bulletin" })).toBeTruthy();
    expect(api.calls.filter((c) => c.path === VIEW).length).toBe(0);
    expect(router.state.location.state).toBeNull();
    expect(router.state.historyAction).toBe("REPLACE");
  });

  it("a bulletin that has gone shows the screen's message and the list", async () => {
    const rows = threeRows();
    installApi({ [LIST]: () => json(200, listBody(rows)), [VIEW]: () => json(404) });
    const { router } = renderBulletins(manageAccess, { initialState: { open: rows[0]!.id } });
    expect(await screen.findByText("The bulletin could not be opened. Try again.")).toBeTruthy();
    expect(screen.getByText("Easter Bulletin")).toBeTruthy();
    expect(router.state.location.state).toBeNull();
  });

  it("in StrictMode sends exactly one view request for an open", async () => {
    const rows = threeRows();
    const api = installApi({
      [LIST]: () => json(200, listBody(rows)),
      [VIEW]: () => json(200, detailOf(rows[0]!)),
    });
    renderBulletins(manageAccess, { strict: true, initialState: { open: rows[0]!.id } });
    expect(await screen.findByRole("heading", { name: "Easter Bulletin" })).toBeTruthy();
    await settle();
    expect(api.calls.filter((c) => c.path === VIEW).length).toBe(1);
  });

  it("in StrictMode the create form is still showing afterwards", async () => {
    const rows = threeRows();
    const api = installApi({ [LIST]: () => json(200, listBody(rows)) });
    renderBulletins(manageAccess, { strict: true, initialState: { create: true } });
    expect(await screen.findByRole("heading", { name: "New bulletin" })).toBeTruthy();
    await settle();
    await settle();
    expect(screen.getByRole("heading", { name: "New bulletin" })).toBeTruthy();
    expect(api.calls.filter((c) => c.path === VIEW).length).toBe(0);
  });

  it("waits for the permissions to load before it opens anything", async () => {
    const rows = threeRows();
    const api = installApi({
      [LIST]: () => json(200, listBody(rows)),
      [VIEW]: () => json(200, detailOf(rows[0]!)),
    });
    const { router, setLoaded } = renderBulletins(manageAccess, {
      initialState: { open: rows[0]!.id },
      loaded: false,
    });
    await screen.findByText("Easter Bulletin");
    await settle();
    expect(api.calls.filter((c) => c.path === VIEW).length).toBe(0);
    expect(router.state.location.state).toEqual({ open: rows[0]!.id });
    setLoaded(true);
    expect(await screen.findByRole("heading", { name: "Easter Bulletin" })).toBeTruthy();
    await settle();
    expect(api.calls.filter((c) => c.path === VIEW).length).toBe(1);
    expect(router.state.location.state).toBeNull();
  });

  it("a community switched before the permissions load gives no request and clears the state", async () => {
    const rows = threeRows();
    const api = installApi({
      [LIST]: () => json(200, listBody(rows)),
      [VIEW]: () => json(200, detailOf(rows[0]!)),
    });
    const { router, setLoaded } = renderBulletins(manageAccess, {
      initialState: { open: rows[0]!.id },
      loaded: false,
    });
    await screen.findByText("Easter Bulletin");
    chooseCommunity(OTHER_SLUG);
    await settle();
    setLoaded(true);
    await waitFor(() => expect(router.state.location.state).toBeNull());
    await settle();
    expect(api.calls.filter((c) => c.path === VIEW).length).toBe(0);
    expect(router.state.historyAction).toBe("REPLACE");
  });

  it("a person without bulletins.manage makes no view request and the state is cleared", async () => {
    const rows = threeRows();
    const api = installApi({ [VIEW]: () => json(200, detailOf(rows[0]!)) });
    const { router } = renderBulletins(noManage, { initialState: { open: rows[0]!.id } });
    await waitFor(() => expect(router.state.location.state).toBeNull());
    await settle();
    expect(api.calls.filter((c) => c.path === VIEW).length).toBe(0);
    expect(screen.getByText("You do not have access to this page.")).toBeTruthy();
  });

  it("an unentitled community makes no view request and the state is cleared", async () => {
    const rows = threeRows();
    const api = installApi({ [VIEW]: () => json(200, detailOf(rows[0]!)) });
    const { router } = renderBulletins(unentitled, { initialState: { open: rows[0]!.id } });
    await waitFor(() => expect(router.state.location.state).toBeNull());
    await settle();
    expect(api.calls.filter((c) => c.path === VIEW).length).toBe(0);
    expect(screen.getByText(/Bulletins are not included in your plan/)).toBeTruthy();
  });

  it("dash pin 24: a person without bulletins.manage makes no view request", async () => {
    const rows = threeRows();
    const api = installApi({ [VIEW]: () => json(200, detailOf(rows[0]!)) });
    const { router } = renderBulletins(noManage, { initialState: { open: rows[0]!.id } });
    await waitFor(() => expect(router.state.location.state).toBeNull());
    await settle();
    expect(api.calls.filter((c) => c.path === VIEW).length).toBe(0);
  });
});

describe("Bulletins list", () => {
  beforeEach(() => {
    sessionStorage.clear();
  });
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("shows the stat cards' totals", async () => {
    await loaded();
    const stat = (name: string) =>
      screen.getByText(name, { selector: "dt" }).nextElementSibling?.textContent;
    expect(stat("Total")).toBe("3");
    expect(stat("Published")).toBe("2");
    expect(stat("Draft")).toBe("1");
    expect(stat("Views")).toBe("30");
    expect(stat("Downloads")).toBe("4");
  });

  it("asks for the list of this community and nothing else on load", async () => {
    const { api } = await loaded();
    expect(api.calls).toEqual([{ path: LIST, body: { communitySlug: SLUG } }]);
  });

  it("filters rows by title, status and publish date range", async () => {
    await loaded();

    fireEvent.change(screen.getByLabelText("Search by title"), { target: { value: "advent" } });
    expect(screen.queryByText("Easter Bulletin")).toBeNull();
    expect(screen.getByText("Advent Bulletin")).toBeTruthy();
    fireEvent.change(screen.getByLabelText("Search by title"), { target: { value: "" } });

    fireEvent.change(screen.getByLabelText("Status"), { target: { value: "published" } });
    expect(screen.queryByText("Advent Bulletin")).toBeNull();
    expect(screen.getByText("Easter Bulletin")).toBeTruthy();
    expect(screen.getByText("Christmas Bulletin")).toBeTruthy();
    fireEvent.change(screen.getByLabelText("Status"), { target: { value: "all" } });

    fireEvent.change(screen.getByLabelText("Publish date from"), {
      target: { value: "2026-12-01" },
    });
    fireEvent.change(screen.getByLabelText("Publish date to"), { target: { value: "2026-12-31" } });
    expect(screen.queryByText("Easter Bulletin")).toBeNull();
    expect(screen.getByText("Advent Bulletin")).toBeTruthy();
    expect(screen.getByText("Christmas Bulletin")).toBeTruthy();
  });

  it("shows the no-match state when the filters hide every row", async () => {
    await loaded();
    fireEvent.change(screen.getByLabelText("Search by title"), { target: { value: "zzz" } });
    expect(screen.getByText("No bulletins match these filters")).toBeTruthy();
  });

  it("shows the empty state with a Create button", async () => {
    installApi({ [LIST]: () => json(200, listBody([])) });
    renderBulletins();
    expect(await screen.findByText("No bulletins yet")).toBeTruthy();
    expect(screen.getAllByRole("button", { name: "Create bulletin" }).length).toBeGreaterThan(0);
  });

  it("shows the loading state until the list arrives", async () => {
    let release: (r: Response) => void = () => {};
    installApi({ [LIST]: () => new Promise<Response>((resolve) => (release = resolve)) });
    renderBulletins();
    await communitiesLoaded();
    expect(screen.getByText("Loading...")).toBeTruthy();
    await act(async () => {
      release(json(200, listBody([])));
    });
    expect(await screen.findByText("No bulletins yet")).toBeTruthy();
  });

  it("shows the load error and retries", async () => {
    let attempts = 0;
    installApi({
      [LIST]: () => {
        attempts += 1;
        return attempts === 1 ? json(500) : json(200, listBody(threeRows()));
      },
    });
    renderBulletins();
    expect(await screen.findByText("Bulletins could not be loaded")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByText("Easter Bulletin")).toBeTruthy();
    expect(attempts).toBe(2);
  });

  it("the publish switch calls set-status and then reloads", async () => {
    const rows = threeRows();
    const api = installApi({
      [LIST]: () => json(200, listBody(rows)),
      [SET_STATUS]: () => json(200, detailOf({ ...rows[0]!, status: "draft" })),
    });
    renderBulletins();
    await screen.findByText("Easter Bulletin");
    const toggle = within(rowOf("Easter Bulletin")).getByRole("switch", {
      name: "Published Easter Bulletin",
    });
    expect((toggle as HTMLInputElement).checked).toBe(true);
    fireEvent.click(toggle);
    await waitFor(() => expect(api.calledPaths().filter((p) => p === LIST).length).toBe(2));
    const call = api.calls.find((c) => c.path === SET_STATUS)!;
    expect(call.body).toMatchObject({ communitySlug: SLUG, id: rows[0]!.id, status: "draft" });
    expect(typeof call.body.timeZone).toBe("string");
  });

  it("publishing a draft sends status published", async () => {
    const rows = threeRows();
    const api = installApi({
      [LIST]: () => json(200, listBody(rows)),
      [SET_STATUS]: () => json(200, detailOf(rows[1]!)),
    });
    renderBulletins();
    await screen.findByText("Advent Bulletin");
    fireEvent.click(
      within(rowOf("Advent Bulletin")).getByRole("switch", { name: "Published Advent Bulletin" }),
    );
    await waitFor(() => expect(api.calledPaths()).toContain(SET_STATUS));
    expect(api.calls.find((c) => c.path === SET_STATUS)!.body).toMatchObject({
      status: "published",
    });
  });

  it("bulk delete confirms once and sends every selected id in one call", async () => {
    const rows = threeRows();
    const api = installApi({
      [LIST]: () => json(200, listBody(rows)),
      [DELETE]: () => json(200, { deleted: 2 }),
    });
    renderBulletins();
    await screen.findByText("Easter Bulletin");
    fireEvent.click(screen.getByRole("checkbox", { name: "Select Easter Bulletin" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "Select Advent Bulletin" }));
    fireEvent.click(screen.getByRole("button", { name: /Delete selected/ }));
    expect(api.calledPaths()).not.toContain(DELETE);
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("Delete 2 bulletins?")).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: "Delete" }));
    await waitFor(() => expect(api.calledPaths()).toContain(DELETE));
    const deletes = api.calls.filter((c) => c.path === DELETE);
    expect(deletes).toHaveLength(1);
    expect(deletes[0]!.body).toEqual({ communitySlug: SLUG, ids: [rows[0]!.id, rows[1]!.id] });
  });

  it("deleting one bulletin asks first", async () => {
    const rows = threeRows();
    const api = installApi({
      [LIST]: () => json(200, listBody(rows)),
      [DELETE]: () => json(200, { deleted: 1 }),
    });
    renderBulletins();
    await screen.findByText("Easter Bulletin");
    fireEvent.click(screen.getByRole("button", { name: "Delete Easter Bulletin" }));
    expect(api.calledPaths()).not.toContain(DELETE);
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Delete" }));
    await waitFor(() => expect(api.calledPaths()).toContain(DELETE));
    expect(api.calls.find((c) => c.path === DELETE)!.body).toEqual({
      communitySlug: SLUG,
      ids: [rows[0]!.id],
    });
  });

  it("duplicates a bulletin and reloads", async () => {
    const rows = threeRows();
    const api = installApi({
      [LIST]: () => json(200, listBody(rows)),
      [DUPLICATE]: () => json(200, detailOf(rows[0]!)),
    });
    renderBulletins();
    await screen.findByText("Easter Bulletin");
    fireEvent.click(screen.getByRole("button", { name: "Duplicate Easter Bulletin" }));
    await waitFor(() => expect(api.calledPaths().filter((p) => p === LIST).length).toBe(2));
    expect(api.calls.find((c) => c.path === DUPLICATE)!.body).toEqual({
      communitySlug: SLUG,
      id: rows[0]!.id,
    });
  });

  it("downloads only PDF bulletins, through the link the API returns", async () => {
    const rows = threeRows();
    const api = installApi({
      [LIST]: () => json(200, listBody(rows)),
      [DOWNLOAD]: () => json(200, { url: "https://files.example.test/d?sig=1" }),
    });
    const open = vi.spyOn(window, "open").mockReturnValue(null);
    renderBulletins();
    await screen.findByText("Easter Bulletin");
    expect(screen.queryByRole("button", { name: "Download Christmas Bulletin" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Download Easter Bulletin" }));
    await waitFor(() => expect(open).toHaveBeenCalled());
    expect(open).toHaveBeenCalledWith(
      "https://files.example.test/d?sig=1",
      "_blank",
      "noopener,noreferrer",
    );
    expect(api.calls.find((c) => c.path === DOWNLOAD)!.body).toEqual({
      communitySlug: SLUG,
      id: rows[0]!.id,
    });
  });

  describe("Export CSV", () => {
    async function exported(): Promise<string> {
      let blob: Blob | undefined;
      vi.stubGlobal("URL", {
        ...URL,
        createObjectURL: (b: Blob) => {
          blob = b;
          return "blob:test";
        },
        revokeObjectURL: () => {},
      });
      vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
      fireEvent.click(screen.getByRole("button", { name: "Export CSV" }));
      await waitFor(() => expect(blob).toBeDefined());
      return await new Promise<string>((resolve) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result));
        reader.readAsText(blob!);
      });
    }

    it("has exactly the six columns and exports the filtered rows", async () => {
      await loaded();
      fireEvent.change(screen.getByLabelText("Search by title"), { target: { value: "advent" } });
      const text = await exported();
      const lines = text.trimEnd().split("\n");
      expect(lines[0]).toBe('"Title","Status","Publish Date","Views","Downloads","Author"');
      expect(lines).toHaveLength(2);
      expect(lines[1]).toBe('"Advent Bulletin","Draft","2026-12-01","5","0","Ada Example"');
    });

    it("escapes a title that starts with a formula character", async () => {
      await loaded([makeRow({ title: "=SUM(A1)" })]);
      const text = await exported();
      expect(text).toContain(`"'=SUM(A1)"`);
      expect(text).not.toMatch(/(^|,|\n)"=SUM/);
    });

    it("the CSV helper escapes titles and authors that start with a formula character", () => {
      const csv = bulletinsCsv([makeRow({ title: "=SUM(A1)", author: "+cmd" })]);
      expect(csv.split("\n")[1]).toContain(`"'=SUM(A1)"`);
      expect(csv.split("\n")[1]).toContain(`"'+cmd"`);
    });
  });

  describe("View", () => {
    it("shows a PDF bulletin's details and opens the PDF in a new tab from the open link", async () => {
      const rows = threeRows();
      const api = installApi({
        [LIST]: () => json(200, listBody(rows)),
        [VIEW]: () => json(200, detailOf({ ...rows[0]!, views: 11 }, { fileId: "f" })),
        [OPEN]: () => json(200, { url: "https://files.example.test/o?sig=2" }),
      });
      const open = vi.spyOn(window, "open").mockReturnValue(null);
      renderBulletins();
      await screen.findByText("Easter Bulletin");
      fireEvent.click(screen.getByRole("button", { name: "View Easter Bulletin" }));
      expect(await screen.findByRole("heading", { name: "Easter Bulletin" })).toBeTruthy();
      expect(api.calls.find((c) => c.path === VIEW)!.body).toEqual({
        communitySlug: SLUG,
        id: rows[0]!.id,
      });
      expect(screen.getByText("Published")).toBeTruthy();
      expect(screen.getByText("2026-04-05")).toBeTruthy();
      expect(screen.getByText("11")).toBeTruthy();
      fireEvent.click(screen.getByRole("button", { name: "Open PDF" }));
      await waitFor(() => expect(open).toHaveBeenCalled());
      expect(open).toHaveBeenCalledWith(
        "https://files.example.test/o?sig=2",
        "_blank",
        "noopener,noreferrer",
      );
      expect(api.calls.find((c) => c.path === OPEN)!.body).toEqual({
        communitySlug: SLUG,
        id: rows[0]!.id,
      });
    });

    it("shows a text bulletin's sanitised HTML and no Open PDF button", async () => {
      const rows = threeRows();
      installApi({
        [LIST]: () => json(200, listBody(rows)),
        [VIEW]: () =>
          json(200, detailOf(rows[2]!, { html: "<p>Merry <strong>Christmas</strong></p>" })),
      });
      renderBulletins();
      await screen.findByText("Christmas Bulletin");
      fireEvent.click(screen.getByRole("button", { name: "View Christmas Bulletin" }));
      expect(await screen.findByText("Christmas", { selector: "strong" })).toBeTruthy();
      expect(screen.queryByRole("button", { name: "Open PDF" })).toBeNull();
    });

    it("goes back to the list", async () => {
      const rows = threeRows();
      installApi({
        [LIST]: () => json(200, listBody(rows)),
        [VIEW]: () => json(200, detailOf(rows[0]!)),
      });
      renderBulletins();
      await screen.findByText("Easter Bulletin");
      fireEvent.click(screen.getByRole("button", { name: "View Easter Bulletin" }));
      await screen.findByRole("button", { name: "Open PDF" });
      fireEvent.click(screen.getByRole("button", { name: "Back to bulletins" }));
      expect(await screen.findByText("Advent Bulletin")).toBeTruthy();
    });
  });

  it("keeps the bulletin being edited in state: the address never carries an id", async () => {
    const rows = threeRows();
    installApi({
      [LIST]: () => json(200, listBody(rows)),
      [GET]: () => json(200, detailOf(rows[0]!, { fileId: "f" })),
    });
    const { router } = renderBulletins();
    await screen.findByText("Easter Bulletin");
    fireEvent.click(screen.getByRole("button", { name: "Edit Easter Bulletin" }));
    await screen.findByLabelText("Title");
    expect(router.state.location.pathname).toBe("/engagement/bulletins");
    expect(router.state.location.search).toBe("");
    expect(router.state.location.hash).toBe("");
    expect(window.location.href).not.toContain(rows[0]!.id);
  });

  it("shows the upgrade prompt, and makes no request, when the community lacks module.engagement", () => {
    const api = installApi({});
    renderBulletins({
      ...manageAccess,
      entitlements: { ...manageAccess.entitlements, "module.engagement": false },
    });
    expect(screen.getByText(/Bulletins are not included in your plan/)).toBeTruthy();
    expect(api.calls).toEqual([]);
  });

  it("shows no access, and makes no request, without bulletins.manage", () => {
    const api = installApi({});
    renderBulletins({
      ...manageAccess,
      permissions: { ...manageAccess.permissions, "bulletins.manage": false },
    });
    expect(screen.getByText("You do not have access to this page.")).toBeTruthy();
    expect(api.calls).toEqual([]);
  });

  it("passes axe on the list", async () => {
    const { container } = await loaded();
    const results = await axe.run(container);
    expect(results.violations).toEqual([]);
    document.documentElement.dataset.theme = "dark";
    const dark = await axe.run(container);
    expect(dark.violations).toEqual([]);
    delete document.documentElement.dataset.theme;
  });

  it("has no analytics SDK and keeps ids out of the address in its source", () => {
    for (const file of [
      "bulletins.tsx",
      "bulletin-view.tsx",
      "bulletin-form.tsx",
      "bulletins-api.ts",
      "file-upload.ts",
    ]) {
      const text = fs.readFileSync(path.resolve(__dirname, file), "utf-8");
      expect(text).not.toMatch(
        /analytics|gtag|segment|posthog|mixpanel|useSearchParams|useParams|navigate\(/i,
      );
    }
  });
});
