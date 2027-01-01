import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import axe from "axe-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { chooseCommunity, communitiesLoaded } from "./test-support/communities-list";
import {
  accessFor,
  cleanup,
  communityAdmin,
  deferred,
  DELETE,
  detailOf,
  exporter,
  EXPORT,
  FORMS_LIST,
  GET,
  installApi,
  json,
  LIST,
  listBody,
  makeChildRow,
  makeRow,
  noAccess,
  OTHER_SLUG,
  reader,
  renderEnquiries,
  SLUG,
  SUMMARY,
  summaryBody,
  unentitledReader,
} from "./test-support/enquiries-harness";

async function settle(): Promise<void> {
  await act(async () => {});
  await act(async () => {});
}

function rowOf(text: string): HTMLElement {
  const row = screen.getByText(text).closest("[role=row]");
  if (row === null) {
    throw new Error(`no row for ${text}`);
  }
  return row as HTMLElement;
}

describe("Enquiries list", () => {
  beforeEach(() => {
    sessionStorage.clear();
  });
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    delete document.documentElement.dataset.theme;
  });

  describe("access (pin 86)", () => {
    it("a person without enquiries.view sees no access, no control, and nothing is requested", async () => {
      const api = installApi({});
      renderEnquiries(noAccess);
      await communitiesLoaded();
      await settle();
      expect(screen.getByText("You do not have access to this page.")).toBeTruthy();
      expect(screen.queryByRole("button")).toBeNull();
      expect(api.calls).toHaveLength(0);
    });

    it("an unentitled community sees the upgrade prompt and nothing is requested", async () => {
      const api = installApi({});
      renderEnquiries(unentitledReader);
      await communitiesLoaded();
      await settle();
      expect(screen.getByText(/not included in your plan/)).toBeTruthy();
      expect(api.calls).toHaveLength(0);
    });

    it("pin 86: the export button is hidden without enquiries.export and shown with it", async () => {
      installApi({
        [LIST]: () => json(200, listBody([makeRow()])),
        [SUMMARY]: () => json(200, summaryBody()),
      });
      const first = renderEnquiries(reader);
      await screen.findAllByText("Contact Us");
      expect(screen.queryByRole("button", { name: "Export" })).toBeNull();
      first.unmount();
      cleanup();
      vi.restoreAllMocks();
      installApi({
        [LIST]: () => json(200, listBody([makeRow()])),
        [SUMMARY]: () => json(200, summaryBody()),
      });
      renderEnquiries(exporter);
      await screen.findAllByText("Contact Us");
      expect(screen.getByRole("button", { name: "Export" })).toBeTruthy();
    });
  });

  describe("the list", () => {
    it("shows the three counts and a row for each enquiry", async () => {
      const row = makeRow({ name: "Sentinel Beta", email: "beta@example.org" });
      installApi({
        [LIST]: () => json(200, listBody([row], { total: 41 })),
        [SUMMARY]: () => json(200, summaryBody({ total: 41, thisWeek: 5, today: 2 })),
      });
      renderEnquiries();
      await screen.findByText("Sentinel Beta");
      expect(screen.getByText("Total").closest("div")?.textContent).toContain("41");
      expect(screen.getByText("This week").closest("div")?.textContent).toContain("5");
      expect(screen.getByText("Today").closest("div")?.textContent).toContain("2");
      const cells = rowOf("Sentinel Beta").textContent ?? "";
      expect(cells).toContain(row.reference);
      expect(cells).toContain("Contact Us");
      expect(cells).toContain("beta@example.org");
      expect(screen.getByText("Showing 1 of 41 enquiries")).toBeTruthy();
    });

    it("shows the empty state, and an error with Retry", async () => {
      let fail = true;
      installApi({
        [LIST]: () => (fail ? json(500, {}) : json(200, listBody([]))),
        [SUMMARY]: () => json(200, summaryBody({ total: 0, thisWeek: 0, today: 0 })),
      });
      renderEnquiries();
      await screen.findByText("Enquiries could not be loaded");
      fail = false;
      fireEvent.click(screen.getByRole("button", { name: "Retry" }));
      await screen.findByText("No enquiries yet.");
    });

    it("says when enquiries are deleted, on a list with rows and on an empty one", async () => {
      const line =
        "Enquiries are deleted 24 months after they arrive. Export them if you need to keep them longer.";
      for (const rows of [[makeRow()], []]) {
        installApi({
          [LIST]: () => json(200, listBody(rows)),
          [SUMMARY]: () => json(200, summaryBody()),
        });
        renderEnquiries();
        await screen.findAllByText(rows.length === 0 ? "No enquiries yet." : "Contact Us");
        expect(screen.getAllByText(line)).toHaveLength(1);
        cleanup();
        vi.restoreAllMocks();
      }
    });

    it("pin 57: a child's row shows Child's submission and Withheld and no value", async () => {
      const child = makeChildRow();
      installApi({
        [LIST]: () => json(200, listBody([child, makeRow({ name: "Sentinel Gamma" })])),
        [SUMMARY]: () => json(200, summaryBody()),
      });
      renderEnquiries();
      await screen.findByText("Sentinel Gamma");
      const row = rowOf(child.reference);
      expect(within(row).getByText("Child's submission")).toBeTruthy();
      expect(within(row).getAllByText("Withheld")).toHaveLength(2);
      expect(row.textContent).not.toMatch(/@/);
    });
  });

  describe("filters, search and pages are the server's (pins 75 and 88)", () => {
    it("pin 75: the search, the form and the date range travel in the body, and a match on page 2 is found", async () => {
      const pageOne = [makeRow({ name: "Sentinel Page One" })];
      const pageTwo = [makeRow({ name: "Sentinel Page Two" })];
      const api = installApi({
        [LIST]: (body) => {
          if (body.cursor === "cursor-2") {
            return json(200, listBody(pageTwo, { total: 30 }));
          }
          return json(200, listBody(pageOne, { total: 30, nextCursor: "cursor-2" }));
        },
        [SUMMARY]: () => json(200, summaryBody()),
      });
      const { router } = renderEnquiries();
      await screen.findByText("Sentinel Page One");
      fireEvent.click(screen.getByRole("button", { name: "Next page" }));
      await screen.findByText("Sentinel Page Two");
      expect(api.bodies(LIST).at(-1)?.cursor).toBe("cursor-2");

      fireEvent.change(screen.getByRole("textbox", { name: "Search enquiries" }), {
        target: { value: "needle.person@example.org" },
      });
      fireEvent.submit(screen.getByRole("textbox", { name: "Search enquiries" }));
      await waitFor(() => {
        expect(api.bodies(LIST).at(-1)?.search).toBe("needle.person@example.org");
      });
      // A new search starts again at the first page.
      expect(api.bodies(LIST).at(-1)?.cursor).toBeUndefined();
      expect(router.state.location.search).toBe("");
      expect(router.state.location.pathname).toBe("/enquiries");
    });

    it("pin 75: a date range is sent as from and to, and Clear sends neither", async () => {
      const api = installApi({
        [LIST]: () => json(200, listBody([makeRow()])),
        [SUMMARY]: () => json(200, summaryBody()),
      });
      renderEnquiries();
      await screen.findAllByText("Contact Us");
      fireEvent.click(screen.getByRole("button", { name: /Submitted/ }));
      fireEvent.change(await screen.findByLabelText("From"), { target: { value: "2026-12-01" } });
      fireEvent.change(screen.getByLabelText("To"), { target: { value: "2026-12-10" } });
      fireEvent.click(screen.getByRole("button", { name: "Apply" }));
      await waitFor(() => {
        const body = api.bodies(LIST).at(-1);
        expect(body?.from).toBe("2026-12-01");
        expect(body?.to).toBe("2026-12-10");
      });
      fireEvent.click(screen.getByRole("button", { name: /Submitted/ }));
      fireEvent.click(await screen.findByRole("button", { name: "Clear" }));
      await waitFor(() => {
        const body = api.bodies(LIST).at(-1);
        expect(body?.from).toBeUndefined();
        expect(body?.to).toBeUndefined();
      });
    });

    it("pin 75: choosing a form sends its id; a manager's forms come from the forms list", async () => {
      const formId = "00000000-0000-4000-8000-0000000000f9";
      const api = installApi({
        [LIST]: () => json(200, listBody([makeRow()])),
        [SUMMARY]: () => json(200, summaryBody()),
        [FORMS_LIST]: () =>
          json(200, {
            forms: [
              {
                id: formId,
                slug: "prayer",
                title: "Prayer Request",
                status: "active",
                rowVersion: 1,
                updatedAt: "2026-12-10T01:00:00.000Z",
                submissionCount: 2,
              },
            ],
            stats: { total: 1, active: 1, inactiveAndDraft: 0, totalSubmissions: 2 },
          }),
      });
      renderEnquiries(accessFor({ view: true, manage: true }));
      await screen.findAllByText("Contact Us");
      const select = await screen.findByRole("combobox", { name: "Form" });
      fireEvent.change(select, { target: { value: formId } });
      await waitFor(() => {
        expect(api.bodies(LIST).at(-1)?.formId).toBe(formId);
      });
    });

    it("pin 70b: the form filter asks for the system form too, and nothing else does", async () => {
      const api = installApi({
        [LIST]: () => json(200, listBody([makeRow()])),
        [SUMMARY]: () => json(200, summaryBody()),
        [FORMS_LIST]: () =>
          json(200, {
            forms: [
              {
                id: "00000000-0000-4000-8000-0000000000fa",
                slug: "system-event-rsvp",
                title: "Event RSVP",
                status: "active",
                rowVersion: 1,
                updatedAt: "2026-12-10T01:00:00.000Z",
                submissionCount: 0,
              },
            ],
            stats: { total: 1, active: 1, inactiveAndDraft: 0, totalSubmissions: 0 },
          }),
      });
      renderEnquiries(accessFor({ view: true, manage: true }));
      await screen.findAllByText("Contact Us");
      const select = await screen.findByRole("combobox", { name: "Form" });
      await within(select).findByRole("option", { name: "Event RSVP" });
      expect(api.bodies(FORMS_LIST)).toEqual([{ communitySlug: SLUG, includeSystem: true }]);
    });

    it("without forms.manage the forms list is never asked for, and the form choices are the forms seen", async () => {
      const api = installApi({
        [LIST]: () => json(200, listBody([makeRow({ formTitle: "Prayer Request" })])),
        [SUMMARY]: () => json(200, summaryBody()),
      });
      renderEnquiries(reader);
      await screen.findAllByText("Prayer Request");
      const select = screen.getByRole("combobox", { name: "Form" });
      expect(within(select).getByRole("option", { name: "Prayer Request" })).toBeTruthy();
      expect(api.count(FORMS_LIST)).toBe(0);
    });

    it("pin 88: nothing typed or chosen reaches the address, the page title or a message", async () => {
      installApi({
        [LIST]: () => json(200, listBody([makeRow()])),
        [SUMMARY]: () => json(200, summaryBody()),
      });
      const before = document.title;
      const { router, container } = renderEnquiries();
      await screen.findAllByText("Contact Us");
      const box = screen.getByRole("textbox", { name: "Search enquiries" });
      fireEvent.change(box, { target: { value: "0491 570 111" } });
      fireEvent.submit(box);
      await settle();
      expect(router.state.location.search).toBe("");
      expect(router.state.location.hash).toBe("");
      expect(router.state.location.pathname).toBe("/enquiries");
      expect(document.title).toBe(before);
      expect(container.querySelector("[role=status]")?.textContent ?? "").not.toContain("0491");
    });

    it("drops a slow answer that was overtaken by a newer search (the generation counter)", async () => {
      const slow = deferred<Response>();
      const first = [makeRow({ name: "Sentinel Stale" })];
      const second = [makeRow({ name: "Sentinel Fresh" })];
      let calls = 0;
      installApi({
        [LIST]: (body) => {
          calls += 1;
          if (body.search === "fresh") {
            return json(200, listBody(second));
          }
          return calls === 1 ? json(200, listBody(first)) : slow.promise;
        },
        [SUMMARY]: () => json(200, summaryBody()),
      });
      renderEnquiries();
      await screen.findByText("Sentinel Stale");
      const box = screen.getByRole("textbox", { name: "Search enquiries" });
      fireEvent.change(box, { target: { value: "slow" } });
      fireEvent.submit(box);
      await settle();
      fireEvent.change(box, { target: { value: "fresh" } });
      fireEvent.submit(box);
      await screen.findByText("Sentinel Fresh");
      await act(async () => {
        slow.resolve(json(200, listBody([makeRow({ name: "Sentinel Overtaken" })])));
      });
      await settle();
      expect(screen.queryByText("Sentinel Overtaken")).toBeNull();
      expect(screen.getByText("Sentinel Fresh")).toBeTruthy();
    });

    it("drops the screen's answers when the community changes", async () => {
      const slow = deferred<Response>();
      installApi({
        [LIST]: (body) =>
          body.communitySlug === SLUG
            ? slow.promise
            : json(200, listBody([makeRow({ name: "Sentinel Other" })])),
        [SUMMARY]: () => json(200, summaryBody()),
      });
      renderEnquiries();
      await communitiesLoaded();
      chooseCommunity(OTHER_SLUG);
      await screen.findByText("Sentinel Other");
      await act(async () => {
        slow.resolve(json(200, listBody([makeRow({ name: "Sentinel Wrong Parish" })])));
      });
      await settle();
      expect(screen.queryByText("Sentinel Wrong Parish")).toBeNull();
    });
  });

  describe("export", () => {
    function stubDownload() {
      const create = vi.fn(() => "blob:test");
      const revoke = vi.fn();
      vi.stubGlobal(
        "URL",
        Object.assign(URL, { createObjectURL: create, revokeObjectURL: revoke }),
      );
      return create;
    }

    it("sends the current filters, downloads the file and says how many child rows were left out", async () => {
      const create = stubDownload();
      const api = installApi({
        [LIST]: () => json(200, listBody([makeRow()])),
        [SUMMARY]: () => json(200, summaryBody()),
        [EXPORT]: () =>
          new Response('"Reference"\n"R1"\n', {
            status: 200,
            headers: {
              "content-type": "text/csv; charset=utf-8",
              "x-enquiries-left-out": "3",
              "x-enquiries-truncated": "0",
            },
          }),
      });
      renderEnquiries(exporter);
      await screen.findAllByText("Contact Us");
      fireEvent.change(screen.getByRole("textbox", { name: "Search enquiries" }), {
        target: { value: "R1" },
      });
      fireEvent.submit(screen.getByRole("textbox", { name: "Search enquiries" }));
      await settle();
      fireEvent.click(screen.getByRole("button", { name: "Export" }));
      await screen.findByText(/3 child submissions were left out/);
      expect(create).toHaveBeenCalledTimes(1);
      expect(api.bodies(EXPORT).at(-1)?.search).toBe("R1");
      expect(api.bodies(EXPORT).at(-1)?.cursor).toBeUndefined();
    });

    it("says when the file was cut at the row limit, and says nothing about children when none were left out", async () => {
      stubDownload();
      installApi({
        [LIST]: () => json(200, listBody([makeRow()])),
        [SUMMARY]: () => json(200, summaryBody()),
        [EXPORT]: () =>
          new Response('"Reference"\n', {
            status: 200,
            headers: {
              "content-type": "text/csv; charset=utf-8",
              "x-enquiries-left-out": "0",
              "x-enquiries-truncated": "1",
            },
          }),
      });
      renderEnquiries(exporter);
      await screen.findAllByText("Contact Us");
      fireEvent.click(screen.getByRole("button", { name: "Export" }));
      await screen.findByText(/first 5,000 enquiries/);
      expect(screen.queryByText(/left out/)).toBeNull();
    });

    it("an export that fails says so", async () => {
      installApi({
        [LIST]: () => json(200, listBody([makeRow()])),
        [SUMMARY]: () => json(200, summaryBody()),
        [EXPORT]: () => json(500, {}),
      });
      renderEnquiries(exporter);
      await screen.findAllByText("Contact Us");
      fireEvent.click(screen.getByRole("button", { name: "Export" }));
      await screen.findByText("The file could not be exported. Try again.");
    });
  });

  describe("delete", () => {
    it("asks, then deletes and reads the list again", async () => {
      const row = makeRow({ name: "Sentinel Doomed" });
      let remaining = [row];
      const api = installApi({
        [LIST]: () => json(200, listBody(remaining)),
        [SUMMARY]: () => json(200, summaryBody()),
        [DELETE]: () => {
          remaining = [];
          return json(200, { deleted: true });
        },
      });
      renderEnquiries();
      await screen.findByText("Sentinel Doomed");
      fireEvent.click(screen.getByRole("button", { name: `Actions for ${row.reference}` }));
      fireEvent.click(await screen.findByRole("menuitem", { name: "Delete" }));
      await screen.findByText("Delete this enquiry? This cannot be undone.");
      fireEvent.click(screen.getByRole("button", { name: "Delete" }));
      await screen.findByText("No enquiries yet.");
      expect(api.bodies(DELETE)[0]?.submissionId).toBe(row.id);
    });

    it("a child's row has no Print in its menu, an adult's has", async () => {
      const child = makeChildRow();
      const adult = makeRow();
      installApi({
        [LIST]: () => json(200, listBody([child, adult])),
        [SUMMARY]: () => json(200, summaryBody()),
      });
      renderEnquiries();
      await screen.findByText(adult.reference);
      fireEvent.click(screen.getByRole("button", { name: `Actions for ${child.reference}` }));
      const childItems = (await screen.findAllByRole("menuitem")).map((i) => i.textContent);
      expect(childItems).toEqual(["View", "Delete"]);
      fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
      await settle();
      fireEvent.click(screen.getByRole("button", { name: `Actions for ${adult.reference}` }));
      const adultItems = (await screen.findAllByRole("menuitem")).map((i) => i.textContent);
      expect(adultItems).toEqual(["View", "Print", "Delete"]);
    });
  });

  describe("accessibility (axe)", () => {
    it("finds nothing on the list, the open row menu, the date popover and in the dark theme", async () => {
      const row = makeRow();
      installApi({
        [LIST]: () => json(200, listBody([row, makeChildRow()])),
        [SUMMARY]: () => json(200, summaryBody()),
      });
      const { container } = renderEnquiries(communityAdmin);
      await screen.findAllByText("Contact Us");
      expect((await axe.run(container)).violations).toEqual([]);
      fireEvent.click(screen.getByRole("button", { name: `Actions for ${row.reference}` }));
      await screen.findAllByRole("menuitem");
      const rules = { rules: { region: { enabled: false } } };
      expect((await axe.run(document.body, rules)).violations).toEqual([]);
      fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
      await settle();
      document.documentElement.dataset.theme = "dark";
      expect((await axe.run(document.body, rules)).violations).toEqual([]);
    });

    it("finds nothing on the empty list, the error and the no-access page", async () => {
      installApi({
        [LIST]: () => json(200, listBody([])),
        [SUMMARY]: () => json(200, summaryBody({ total: 0, thisWeek: 0, today: 0 })),
      });
      const empty = renderEnquiries();
      await screen.findByText("No enquiries yet.");
      expect((await axe.run(empty.container)).violations).toEqual([]);
      empty.unmount();
      cleanup();
      vi.restoreAllMocks();
      const denied = renderEnquiries(noAccess);
      await communitiesLoaded();
      expect((await axe.run(denied.container)).violations).toEqual([]);
    });
  });
});

describe("Opening from navigation state", () => {
  const CHILD_NOTICE =
    "Child's submission. The details are held securely and can be opened only by a Community Admin.";

  beforeEach(() => {
    sessionStorage.clear();
  });
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("opens the enquiry named in the state with one detail read, then clears the state with a replace", async () => {
    const row = makeRow({ name: "Sentinel Nav" });
    const api = installApi({
      [LIST]: () => json(200, listBody([row])),
      [SUMMARY]: () => json(200, summaryBody()),
      [GET]: () => json(200, detailOf(row)),
    });
    const { router } = renderEnquiries(reader, { initialState: { open: row.id } });
    expect(await screen.findByText("Your name")).toBeTruthy();
    await settle();
    expect(api.bodies(GET)).toEqual([{ communitySlug: SLUG, submissionId: row.id }]);
    expect(router.state.location.state).toBeNull();
    expect(router.state.historyAction).toBe("REPLACE");
    expect(router.state.location.pathname).toBe("/enquiries");
    expect(router.state.location.search).toBe("");
  });

  it("opens a child's enquiry with the same detail read as a click, and shows only the notice", async () => {
    const child = makeChildRow();
    const api = installApi({
      [LIST]: () => json(200, listBody([child])),
      [SUMMARY]: () => json(200, summaryBody()),
      [GET]: () => json(200, detailOf(child)),
    });
    const { router } = renderEnquiries(reader, { initialState: { open: child.id } });
    expect(await screen.findByText(CHILD_NOTICE)).toBeTruthy();
    await settle();
    expect(api.bodies(GET)).toEqual([{ communitySlug: SLUG, submissionId: child.id }]);
    expect(screen.queryByRole("button", { name: "Print" })).toBeNull();
    expect(router.state.location.state).toBeNull();
    expect(router.state.historyAction).toBe("REPLACE");
  });

  it("a create request is ignored and cleared: no form and no detail read", async () => {
    const row = makeRow({ name: "Sentinel Delta" });
    const api = installApi({
      [LIST]: () => json(200, listBody([row])),
      [SUMMARY]: () => json(200, summaryBody()),
      [GET]: () => json(200, detailOf(row)),
    });
    const { router } = renderEnquiries(reader, { initialState: { create: true } });
    await waitFor(() => expect(router.state.location.state).toBeNull());
    expect(await screen.findByText("Sentinel Delta")).toBeTruthy();
    await settle();
    expect(api.count(GET)).toBe(0);
    expect(screen.queryByText("Your name")).toBeNull();
    expect(router.state.historyAction).toBe("REPLACE");
  });

  it("a person without enquiries.view makes no detail read and the state is cleared", async () => {
    const row = makeRow();
    const api = installApi({ [GET]: () => json(200, detailOf(row)) });
    const { router } = renderEnquiries(noAccess, { initialState: { open: row.id } });
    await waitFor(() => expect(router.state.location.state).toBeNull());
    await settle();
    expect(api.count(GET)).toBe(0);
    expect(api.count(LIST)).toBe(0);
    expect(screen.getByText("You do not have access to this page.")).toBeTruthy();
  });

  it("an unentitled community makes no detail read and the state is cleared", async () => {
    const row = makeRow();
    const api = installApi({ [GET]: () => json(200, detailOf(row)) });
    const { router } = renderEnquiries(unentitledReader, { initialState: { open: row.id } });
    await waitFor(() => expect(router.state.location.state).toBeNull());
    await settle();
    expect(api.count(GET)).toBe(0);
    expect(screen.getByText(/Enquiries are not included in your plan/)).toBeTruthy();
  });

  it("waits for the permissions to load before it opens anything", async () => {
    const row = makeRow({ name: "Sentinel Epsilon" });
    const api = installApi({
      [LIST]: () => json(200, listBody([row])),
      [SUMMARY]: () => json(200, summaryBody()),
      [GET]: () => json(200, detailOf(row)),
    });
    const { router, setLoaded } = renderEnquiries(reader, {
      initialState: { open: row.id },
      loaded: false,
    });
    expect(await screen.findByText("Sentinel Epsilon")).toBeTruthy();
    await settle();
    expect(api.count(GET)).toBe(0);
    expect(router.state.location.state).toEqual({ open: row.id });
    setLoaded(true);
    expect(await screen.findByText("Your name")).toBeTruthy();
    await settle();
    expect(api.count(GET)).toBe(1);
    expect(router.state.location.state).toBeNull();
  });

  it("a community switched before the permissions load gives no request and clears the state", async () => {
    const row = makeRow({ name: "Sentinel Zeta" });
    const api = installApi({
      [LIST]: () => json(200, listBody([row])),
      [SUMMARY]: () => json(200, summaryBody()),
      [GET]: () => json(200, detailOf(row)),
    });
    const { router, setLoaded } = renderEnquiries(reader, {
      initialState: { open: row.id },
      loaded: false,
    });
    await communitiesLoaded();
    await screen.findByText("Sentinel Zeta");
    chooseCommunity(OTHER_SLUG);
    await settle();
    setLoaded(true);
    await waitFor(() => expect(router.state.location.state).toBeNull());
    await settle();
    expect(api.count(GET)).toBe(0);
    expect(router.state.historyAction).toBe("REPLACE");
  });

  it("dash pin 24: a person without enquiries.view who is later given it makes no detail read", async () => {
    const row = makeRow();
    const api = installApi({
      [LIST]: () => json(200, listBody([row])),
      [SUMMARY]: () => json(200, summaryBody()),
      [GET]: () => json(200, detailOf(row)),
    });
    const { router, setAccess } = renderEnquiries(noAccess, { initialState: { open: row.id } });
    await waitFor(() => expect(router.state.location.state).toBeNull());
    await settle();
    setAccess(reader);
    await settle();
    await settle();
    expect(api.count(GET)).toBe(0);
  });
});
