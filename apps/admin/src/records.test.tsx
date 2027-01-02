import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import axe from "axe-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { addDays, dayIn, matchesDateFilter, refusalOf } from "./records-api";
import { clearCommunitySuspended } from "./suspended-communities";
import { chooseCommunity, communitiesLoaded } from "./test-support/communities-list";
import {
  accessFor,
  ADD,
  cleanup,
  COMPLETE,
  CREATE,
  deferred,
  DELETE,
  DOCS,
  docsBody,
  installApi,
  json,
  LIST,
  listBody,
  makeDocument,
  makeListed,
  makeRecord,
  OPEN,
  OTHER_SLUG,
  READ,
  REMOVE,
  renderRecords,
  SLUG,
  stubStore,
  UPDATE,
  UPLOADS,
  uuid,
  type Handler,
} from "./test-support/records-harness";

const TICK = "These documents hold no child's details";

async function settle(): Promise<void> {
  await act(async () => {});
  await act(async () => {});
}

const click = (name: string | RegExp) => {
  fireEvent.click(screen.getByRole("button", { name }));
};

const type = (label: string, value: string) => {
  fireEvent.change(screen.getByLabelText(label), { target: { value } });
};

async function menu(rowName: string, item: string): Promise<void> {
  click(`Actions for ${rowName}`);
  fireEvent.click(await screen.findByRole("menuitem", { name: item }));
}

const dialog = async (name: string) => screen.findByRole("dialog", { name });

function pick(...files: File[]): void {
  fireEvent.change(screen.getByLabelText("Choose documents"), { target: { files } });
}

const file = (name: string, mime = "application/pdf", size = 10) => {
  const made = new File(["x"], name, { type: mime });
  Object.defineProperty(made, "size", { value: size });
  return made;
};

const uploadHandlers = (): Record<string, Handler> => ({
  [UPLOADS]: () => json(200, { uploadId: uuid(), url: "https://store.test/", fields: {} }),
  [COMPLETE]: () => json(200, { fileId: uuid() }),
});

/** Opens the one record of the list, with these documents. */
async function openRecord(
  documents = [] as ReturnType<typeof makeDocument>[],
  more: Record<string, Handler> = {},
) {
  const record = makeRecord({ title: "Fire certificate" });
  const api = installApi({
    [LIST]: () => json(200, listBody([record])),
    [READ]: () => json(200, { record, documents }),
    ...more,
  });
  const view = renderRecords();
  fireEvent.click(await screen.findByRole("button", { name: record.title }));
  await screen.findByRole("heading", { name: record.title });
  return { api, record, view };
}

const axeClean = async (node: Element) => {
  const result = await axe.run(node, {
    rules: { "color-contrast": { enabled: false }, region: { enabled: false } },
  });
  expect(result.violations).toEqual([]);
};

describe("Records screen", () => {
  beforeEach(() => {
    sessionStorage.clear();
    stubStore();
  });
  afterEach(() => {
    cleanup();
    clearCommunitySuspended(SLUG);
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  describe("access and states", () => {
    it.each([
      [{ manage: false }, "You do not have access to this page."],
      [{ entitled: false }, /Records is not included in your plan/],
    ])("asks the service nothing for %o", async (who, words) => {
      const api = installApi({});
      renderRecords(accessFor(who));
      await communitiesLoaded();
      await settle();
      expect(screen.getByText(words)).toBeTruthy();
      expect(api.calls).toHaveLength(0);
    });

    it("says No records yet, with four counts of nothing", async () => {
      installApi({ [LIST]: () => json(200, listBody([])) });
      renderRecords();
      expect(await screen.findByText("No records yet")).toBeTruthy();
      for (const name of ["Upcoming", "Due", "Completed", "Overdue"]) {
        expect(screen.getByRole("group", { name }).textContent).toContain("0");
      }
    });

    it.each([
      ["refused", () => json(500), "Couldn't load records. Try again."],
      [
        "offline",
        () => Promise.reject(new TypeError("offline")),
        "You seem to be offline. Check your connection and try again.",
      ],
    ])("offers Retry after a %s list", async (_label, first, words) => {
      let calls = 0;
      installApi({ [LIST]: () => (++calls === 1 ? first() : json(200, listBody([]))) });
      renderRecords();
      expect(await screen.findByText(words)).toBeTruthy();
      click("Retry");
      expect(await screen.findByText("No records yet")).toBeTruthy();
    });

    it.each([
      ["read-only", accessFor(), "read_only" as const],
      ["suspended", accessFor({ suspended: true }), "ok" as const],
    ])("turns the write buttons off in a %s community", async (_label, access, billing) => {
      const record = makeRecord();
      const document = makeDocument();
      installApi({
        [LIST]: () => json(200, listBody([record])),
        [READ]: () => json(200, { record, documents: [document] }),
      });
      renderRecords(access, billing);
      const add = await screen.findByRole("button", { name: "Add record" });
      expect(add.hasAttribute("disabled")).toBe(true);
      fireEvent.click(await screen.findByRole("button", { name: record.title }));
      await screen.findByRole("heading", { name: record.title });
      for (const name of ["Edit", "Delete", "Add documents"]) {
        const button = screen.getByRole("button", { name });
        expect(
          button.hasAttribute("disabled") || button.getAttribute("aria-disabled") === "true",
        ).toBe(true);
      }
      click(`Actions for ${document.name}`);
      const remove = await screen.findByRole("menuitem", { name: "Remove" });
      expect(remove.getAttribute("aria-disabled")).toBe("true");
    });
  });

  describe("the Records tab", () => {
    it("counts the whole list while search, status and date filter the table", async () => {
      const today = dayIn(new Date(), "Australia/Sydney");
      const rows = [
        makeRecord({ title: "Alpha", status: "due", dueDate: addDays(today, 10) }),
        makeRecord({ title: "Beta", status: "overdue", dueDate: addDays(today, -40) }),
        makeRecord({ title: "Gamma", status: "renewed", state: "renewed", dueDate: today }),
      ];
      installApi({ [LIST]: () => json(200, listBody(rows)) });
      renderRecords();
      await screen.findByRole("button", { name: "Alpha" });
      const shown = () =>
        rows.map((r) => r.title).filter((t) => screen.queryByRole("button", { name: t }));

      type("Search by title", "bet");
      expect(shown()).toEqual(["Beta"]);
      expect(screen.getByRole("group", { name: "Due" }).textContent).toContain("1");
      type("Search by title", "nothing like it");
      expect(screen.getByText("No records found")).toBeTruthy();
      type("Search by title", "");
      type("Status", "renewed");
      expect(shown()).toEqual(["Gamma"]);
      type("Status", "");
      type("Due date range", "next30");
      expect(shown()).toEqual(["Alpha", "Gamma"]);
      type("Due date range", "past30");
      expect(shown()).toEqual(["Gamma"]);
      type("Due date range", "past90");
      expect(shown()).toEqual(["Beta", "Gamma"]);
    });

    it("counts its date filters from the community's day, ends included", () => {
      expect(dayIn(new Date("2027-03-09T20:00:00Z"), "Australia/Sydney")).toBe("2027-03-10");
      expect(dayIn(new Date("2027-03-09T20:00:00Z"), "America/New_York")).toBe("2027-03-09");
      expect(matchesDateFilter("2027-04-09", "next30", "2027-03-10")).toBe(true);
      expect(matchesDateFilter("2027-04-10", "next30", "2027-03-10")).toBe(false);
      expect(matchesDateFilter("2027-02-08", "past30", "2027-03-10")).toBe(true);
      expect(matchesDateFilter("2027-02-07", "past30", "2027-03-10")).toBe(false);
      expect(matchesDateFilter("2027-06-08", "next90", "2027-03-10")).toBe(true);
    });

    it("shows a row's due date, notify days, renewal and status in words", async () => {
      installApi({
        [LIST]: () => json(200, listBody([makeRecord({ status: "overdue", autoRenewal: true })])),
      });
      renderRecords();
      const table = await screen.findByRole("table", { name: "Records" });
      for (const words of ["12 Mar 2027", "5 days", "Yes", "Overdue"]) {
        expect(within(table).getByText(words)).toBeTruthy();
      }
      for (const words of ["12 Mar 2027", "5 days"]) {
        expect(within(table).getByText(words).className).toContain("whitespace-nowrap");
      }
    });
  });

  describe("adding and editing", () => {
    it("asks for a title and a date before anything is sent", async () => {
      const api = installApi({ [LIST]: () => json(200, listBody([])) });
      renderRecords();
      await screen.findByText("No records yet");
      click("Add record");
      await dialog("Add record");
      type("Notify before (days)", "366");
      click("Save");
      expect(screen.getByText("Enter a title.")).toBeTruthy();
      expect(screen.getByText("Enter a due date.")).toBeTruthy();
      expect(screen.getByText("Enter a whole number from 0 to 365.")).toBeTruthy();
      expect(document.activeElement).toBe(screen.getByLabelText("Title"));
      expect(api.count(CREATE)).toBe(0);
    });

    it("sends one save while one is running, and leaves notify days to the server", async () => {
      const answer = deferred<Response>();
      const api = installApi({
        [LIST]: () => json(200, listBody([])),
        [CREATE]: () => answer.promise,
      });
      renderRecords();
      await screen.findByText("No records yet");
      click("Add record");
      await dialog("Add record");
      type("Title", "Licence");
      type("Due date", "2027-05-01");
      click("Save");
      const form = screen.getByLabelText("Title").closest("form")!;
      fireEvent.submit(form);
      expect(api.count(CREATE)).toBe(1);
      expect(api.bodies(CREATE)[0]).toEqual({
        communitySlug: expect.any(String),
        title: "Licence",
        dueDate: "2027-05-01",
        autoRenewal: false,
        state: "open",
      });
      await act(async () => {
        answer.resolve(json(200, { id: uuid() }));
      });
      expect(await screen.findByText("Record added.")).toBeTruthy();
      expect(screen.queryByRole("dialog")).toBeNull();
    });

    it("cannot be closed while a save is running", async () => {
      const answer = deferred<Response>();
      const api = installApi({
        [LIST]: () => json(200, listBody([])),
        [CREATE]: () => answer.promise,
      });
      renderRecords();
      await screen.findByText("No records yet");
      click("Add record");
      const open = await dialog("Add record");
      type("Title", "Licence");
      type("Due date", "2027-05-01");
      click("Save");
      const lists = api.count(LIST);
      fireEvent.keyDown(open, { key: "Escape" });
      click("Cancel");
      await settle();
      expect(screen.getByRole("dialog", { name: "Add record" })).toBeTruthy();
      await act(async () => {
        answer.resolve(json(200, { id: uuid() }));
      });
      expect(await screen.findByText("Record added.")).toBeTruthy();
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(api.count(LIST)).toBe(lists + 1);
    });

    it("can be closed again after a failed save", async () => {
      installApi({
        [LIST]: () => json(200, listBody([])),
        [CREATE]: () => json(500),
      });
      renderRecords();
      await screen.findByText("No records yet");
      click("Add record");
      await dialog("Add record");
      type("Title", "Licence");
      type("Due date", "2027-05-01");
      click("Save");
      await screen.findByText("The record could not be saved. Try again.");
      click("Cancel");
      await waitFor(() => {
        expect(screen.queryByRole("dialog")).toBeNull();
      });
    });

    it("says so at the limit of 500", async () => {
      installApi({
        [LIST]: () => json(200, listBody([])),
        [CREATE]: () => json(409, { code: "limit_reached" }),
      });
      renderRecords();
      await screen.findByText("No records yet");
      click("Add record");
      await dialog("Add record");
      type("Title", "Licence");
      type("Due date", "2027-05-01");
      click("Save");
      expect(await screen.findByText(/has 500 records/)).toBeTruthy();
    });

    it("keeps what was typed after someone else's change, until the newer one is asked for", async () => {
      const record = makeRecord({ title: "Old title" });
      const newer = { ...record, title: "Their title", version: 2 };
      let saves = 0;
      const api = installApi({
        [LIST]: () => json(200, listBody([record])),
        [READ]: () => json(200, { record: newer, documents: [] }),
        [UPDATE]: () =>
          ++saves === 1 ? json(409, { code: "conflict" }) : json(200, { updated: true }),
      });
      renderRecords();
      await screen.findByRole("button", { name: "Old title" });
      await menu("Old title", "Edit");
      await dialog("Edit record");
      type("Title", "My title");
      click("Save");
      expect(await screen.findByText("Someone else changed this record.")).toBeTruthy();
      expect(screen.getByLabelText<HTMLInputElement>("Title").value).toBe("My title");
      click("Load the newer version");
      await screen.findByText("The newer version is loaded.");
      expect(screen.getByLabelText<HTMLInputElement>("Title").value).toBe("Their title");
      expect(document.activeElement).toBe(screen.getByLabelText("Title"));
      click("Save");
      await screen.findByText("Record saved.");
      expect(api.bodies(UPDATE)[1]).toMatchObject({ id: record.id, version: 2 });
    });
  });

  describe("deleting", () => {
    it("asks first, then removes the record and moves focus to the title", async () => {
      const record = makeRecord({ title: "Old licence" });
      let gone = false;
      const api = installApi({
        [LIST]: () => json(200, listBody(gone ? [] : [record])),
        [DELETE]: () => {
          gone = true;
          return json(200, { deleted: true });
        },
      });
      renderRecords();
      await screen.findByRole("button", { name: "Old licence" });
      await menu("Old licence", "Delete");
      const asked = await dialog("Delete record?");
      expect(asked.textContent).toMatch(
        /It is hidden now and can be restored until \d{1,2} \w+ \d{4}\. Then it is deleted for good\. Its documents go with it\./,
      );
      expect(api.count(DELETE)).toBe(0);
      fireEvent.click(within(asked).getByRole("button", { name: "Delete" }));
      expect(await screen.findByText("No records yet")).toBeTruthy();
      expect(screen.getByText("Record deleted.")).toBeTruthy();
      await waitFor(() => {
        expect(document.activeElement?.textContent).toBe("Records");
      });
    });

    it("says why in the dialog when it is refused", async () => {
      const record = makeRecord({ title: "Old licence" });
      installApi({
        [LIST]: () => json(200, listBody([record])),
        [DELETE]: () => json(423, { error: "community_suspended" }),
      });
      renderRecords();
      await screen.findByRole("button", { name: "Old licence" });
      await menu("Old licence", "Delete");
      const asked = await dialog("Delete record?");
      fireEvent.click(within(asked).getByRole("button", { name: "Delete" }));
      expect(
        await within(asked).findByText("This community is suspended, so nothing was changed."),
      ).toBeTruthy();
      fireEvent.click(within(asked).getByRole("button", { name: "Cancel" }));
      await waitFor(() => {
        expect(screen.getByRole("button", { name: "Add record" }).hasAttribute("disabled")).toBe(
          true,
        );
      });
    });
  });

  describe("one record", () => {
    it("says when it has gone", async () => {
      const record = makeRecord();
      installApi({
        [LIST]: () => json(200, listBody([record])),
        [READ]: () => json(404),
      });
      renderRecords();
      fireEvent.click(await screen.findByRole("button", { name: record.title }));
      expect(await screen.findByText("This record no longer exists.")).toBeTruthy();
      expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
    });

    it("focuses its title, and keeps the record's id out of the address", async () => {
      const { record } = await openRecord();
      expect(document.activeElement).toBe(screen.getByRole("heading", { name: record.title }));
      expect(window.location.href).not.toContain(record.id);
      click("Back to records");
      await waitFor(() => {
        expect(document.activeElement?.textContent).toBe("Records");
      });
    });

    it("uploads nothing until the box is ticked, and a new choice unticks it", async () => {
      const { api } = await openRecord([], uploadHandlers());
      pick(file("a.pdf"));
      click("Add documents");
      await settle();
      expect(screen.getByText("Tick the box to confirm before adding documents.")).toBeTruthy();
      await settle();
      expect(api.count(UPLOADS)).toBe(0);
      fireEvent.click(screen.getByLabelText(TICK));
      pick(file("b.pdf"));
      expect(screen.getByLabelText<HTMLInputElement>(TICK).checked).toBe(false);
    });

    it("adds the good files and names each refused one with its reason", async () => {
      let uploads = 0;
      const { api, record } = await openRecord([], {
        ...uploadHandlers(),
        [COMPLETE]: () =>
          ++uploads === 2
            ? json(422, { error: "file_rejected", reason: "type" })
            : json(200, { fileId: uuid() }),
        [ADD]: () => json(200, { ids: [uuid()] }),
      });
      pick(
        file("good.pdf"),
        file("fake.pdf"),
        file("movie.mp4", "video/mp4"),
        file("huge.pdf", "application/pdf", 10_485_761),
      );
      fireEvent.click(screen.getByLabelText(TICK));
      click("Add documents");
      expect(await screen.findByText("1 document added.")).toBeTruthy();
      expect(api.count(UPLOADS)).toBe(2);
      expect(api.bodies(ADD)).toEqual([
        {
          communitySlug: expect.any(String),
          recordId: record.id,
          files: [{ fileId: expect.any(String), name: "good.pdf" }],
          noChildDetails: true,
        },
      ]);
      const refused = screen.getByText("These files were not added:").parentElement!;
      expect(refused.textContent).toContain("fake.pdf: Only PDF, Word, Excel");
      expect(refused.textContent).toContain("movie.mp4: Only PDF, Word, Excel");
      expect(refused.textContent).toContain("huge.pdf: The file is larger than 10 MB.");
      expect(screen.getByLabelText<HTMLInputElement>(TICK).checked).toBe(false);
    });

    it("refuses more than 10 at once and more than 20 in all before uploading", async () => {
      const documents = Array.from({ length: 18 }, () => makeDocument());
      const { api } = await openRecord(documents, uploadHandlers());
      const many = (n: number) => Array.from({ length: n }, (_, i) => file(`${String(i)}.pdf`));
      for (const [count, words] of [
        [11, "Choose up to 10 documents at once."],
        [3, "A record holds up to 20 documents. You can add 2 more."],
      ] as const) {
        pick(...many(count));
        fireEvent.click(screen.getByLabelText(TICK));
        click("Add documents");
        expect(screen.getByText(words)).toBeTruthy();
      }
      expect(api.count(UPLOADS)).toBe(0);
    });

    it("says when a record is full", async () => {
      await openRecord(Array.from({ length: 20 }, () => makeDocument()));
      expect(screen.getByText(/This record has 20 documents/)).toBeTruthy();
      expect(screen.queryByLabelText("Choose documents")).toBeNull();
    });

    it("opens a document in a new tab", async () => {
      const document_ = makeDocument();
      const open = vi.spyOn(window, "open").mockReturnValue(null);
      const { api } = await openRecord([document_], {
        [OPEN]: () => json(200, { url: "https://store.test/signed" }),
      });
      click(document_.name);
      await waitFor(() => {
        expect(open).toHaveBeenCalledWith(
          "https://store.test/signed",
          "_blank",
          "noopener,noreferrer",
        );
      });
      expect(api.bodies(OPEN)[0]).toMatchObject({ id: document_.id });
    });

    it("removes a document after asking, and moves focus to the Documents heading", async () => {
      const document_ = makeDocument();
      const documents = [document_];
      const { api } = await openRecord(documents, {
        [REMOVE]: () => {
          documents.length = 0;
          return json(200, { removed: true });
        },
      });
      await menu(document_.name, "Remove");
      const asked = await dialog("Remove document?");
      expect(api.count(REMOVE)).toBe(0);
      fireEvent.click(within(asked).getByRole("button", { name: "Remove" }));
      expect(await screen.findByText("Document removed.")).toBeTruthy();
      expect(await screen.findByText("No documents yet")).toBeTruthy();
      await waitFor(() => {
        expect(document.activeElement).toBe(screen.getByRole("heading", { name: "Documents" }));
      });
    });
  });

  describe("refused and failed states", () => {
    it.each([
      [json(409, { code: "limit_reached" }), /A record holds up to 20 documents\. Remove one/],
      [json(409, { code: "file_in_use" }), /already on a record/],
      [json(409), /The upload did not finish/],
      [json(500), /The documents could not be added/],
    ])("says why documents were not added (%#)", async (answer, words) => {
      await openRecord([], { ...uploadHandlers(), [ADD]: () => answer });
      pick(file("a.pdf"));
      fireEvent.click(screen.getByLabelText(TICK));
      click("Add documents");
      expect(await screen.findByText(words)).toBeTruthy();
      expect(screen.queryByText(/document added/)).toBeNull();
    });

    it("says why a document was not opened or removed", async () => {
      const document_ = makeDocument();
      await openRecord([document_], {
        [OPEN]: () => json(500),
        [REMOVE]: () => json(500),
      });
      click(document_.name);
      expect(await screen.findByText("The document could not be opened. Try again.")).toBeTruthy();
      await menu(document_.name, "Remove");
      const asked = await dialog("Remove document?");
      fireEvent.click(within(asked).getByRole("button", { name: "Remove" }));
      expect(
        await within(asked).findByText("The document could not be removed. Try again."),
      ).toBeTruthy();
    });

    it("offers Retry when the record cannot be read", async () => {
      const record = makeRecord();
      let reads = 0;
      installApi({
        [LIST]: () => json(200, listBody([record])),
        [READ]: () => (++reads === 1 ? json(500) : json(200, { record, documents: [] })),
      });
      renderRecords();
      fireEvent.click(await screen.findByRole("button", { name: record.title }));
      expect(await screen.findByText("Couldn't load the record. Try again.")).toBeTruthy();
      click("Retry");
      expect(await screen.findByRole("heading", { name: record.title })).toBeTruthy();
    });

    it("offers Retry on the Documents tab, and says when the next page fails", async () => {
      const first = makeListed({ name: "first.pdf" });
      let calls = 0;
      installApi({
        [LIST]: () => json(200, listBody([])),
        [DOCS]: (body) =>
          ++calls === 1 || body.cursor
            ? json(500)
            : json(200, docsBody([first], { createdAt: first.createdAt, id: first.id })),
      });
      renderRecords();
      await screen.findByText("No records yet");
      fireEvent.click(screen.getByRole("tab", { name: "Documents" }));
      expect(await screen.findByText("Couldn't load the documents. Try again.")).toBeTruthy();
      click("Retry");
      await screen.findByRole("button", { name: "first.pdf" });
      click("Load more");
      expect(await screen.findByText("Couldn't load the documents. Try again.")).toBeTruthy();
      expect(screen.getByRole("button", { name: "first.pdf" })).toBeTruthy();
    });
  });

  describe("the Documents tab", () => {
    async function documentsTab(handler: Handler) {
      const api = installApi({ [LIST]: () => json(200, listBody([])), [DOCS]: handler });
      const view = renderRecords();
      await screen.findByText("No records yet");
      fireEvent.click(screen.getByRole("tab", { name: "Documents" }));
      return { api, view };
    }

    it("says No documents yet, or No documents found under a filter", async () => {
      await documentsTab(() => json(200, docsBody([])));
      expect(await screen.findByText("No documents yet")).toBeTruthy();
      type("Date added", "week");
      expect(await screen.findByText("No documents found")).toBeTruthy();
    });

    it("asks only after a pause in typing, and by a period or one day, never both", async () => {
      const { api } = await documentsTab(() => json(200, docsBody([])));
      await screen.findByText("No documents yet");
      vi.useFakeTimers();
      type("Search by record title", "ins");
      await act(() => vi.advanceTimersByTimeAsync(200));
      type("Search by record title", "insur");
      await act(() => vi.advanceTimersByTimeAsync(200));
      expect(api.count(DOCS)).toBe(1);
      await act(() => vi.advanceTimersByTimeAsync(250));
      expect(api.count(DOCS)).toBe(2);
      expect(api.bodies(DOCS)[1]).toMatchObject({ search: "insur" });
      vi.useRealTimers();
      type("Date added", "month");
      await settle();
      type("Or one day", "2027-02-03");
      await settle();
      expect(api.bodies(DOCS).at(-1)).toMatchObject({ day: "2027-02-03" });
      expect(api.bodies(DOCS).at(-1)).not.toHaveProperty("period");
    });

    it("loads the next page through the cursor and keeps the first", async () => {
      const first = makeListed({ name: "first.pdf" });
      const second = makeListed({ name: "second.pdf" });
      const cursor = { createdAt: first.createdAt, id: first.id };
      const { api } = await documentsTab((body) =>
        json(200, body.cursor ? docsBody([second]) : docsBody([first], cursor)),
      );
      await screen.findByRole("button", { name: "first.pdf" });
      click("Load more");
      expect(await screen.findByRole("button", { name: "second.pdf" })).toBeTruthy();
      expect(screen.getByRole("button", { name: "first.pdf" })).toBeTruthy();
      expect(api.bodies(DOCS)[1]).toMatchObject({ cursor });
      expect(screen.getByText("1 more document shown.")).toBeTruthy();
      expect(screen.queryByRole("button", { name: "Load more" })).toBeNull();
    });

    it("drops an answer that a newer filter overtook", async () => {
      const late = deferred<Response>();
      const { api } = await documentsTab((body) =>
        body.period === "today"
          ? late.promise
          : json(200, docsBody([makeListed({ name: "kept.pdf" })])),
      );
      await screen.findByRole("button", { name: "kept.pdf" });
      type("Date added", "today");
      type("Date added", "year");
      await settle();
      await act(async () => {
        late.resolve(json(200, docsBody([makeListed({ name: "stale.pdf" })])));
      });
      expect(api.count(DOCS)).toBe(3);
      expect(screen.queryByText("stale.pdf")).toBeNull();
    });

    it("lists each file with its record, type, size and date, and removes one", async () => {
      const listed = makeListed({ name: "cover.pdf" });
      let gone = false;
      installApi({
        [LIST]: () => json(200, listBody([])),
        [DOCS]: () => json(200, docsBody(gone ? [] : [listed])),
        [REMOVE]: () => {
          gone = true;
          return json(200, { removed: true });
        },
      });
      renderRecords();
      await screen.findByText("No records yet");
      fireEvent.click(screen.getByRole("tab", { name: "Documents" }));
      const table = await screen.findByRole("table", { name: "Documents" });
      for (const words of ["Building insurance", "PDF", "2 KB", "10 Dec 2026"]) {
        expect(within(table).getByText(words)).toBeTruthy();
      }
      for (const words of ["PDF", "2 KB", "10 Dec 2026"]) {
        expect(within(table).getByText(words).className).toContain("whitespace-nowrap");
      }
      await menu("cover.pdf", "Remove");
      fireEvent.click(
        within(await dialog("Remove document?")).getByRole("button", { name: "Remove" }),
      );
      expect(await screen.findByText("No documents yet")).toBeTruthy();
      await waitFor(() => {
        expect(document.activeElement?.textContent).toBe("Document removed.");
      });
    });
  });

  it("drops an answer for a community that is no longer chosen", async () => {
    const late = deferred<Response>();
    installApi({
      [LIST]: (body) =>
        body.communitySlug === OTHER_SLUG
          ? json(200, listBody([makeRecord({ title: "Theirs" })]))
          : late.promise,
    });
    renderRecords();
    await communitiesLoaded();
    await settle();
    chooseCommunity(OTHER_SLUG);
    await screen.findByRole("button", { name: "Theirs" });
    await act(async () => {
      late.resolve(json(200, listBody([makeRecord({ title: "Mine" })])));
    });
    expect(screen.queryByRole("button", { name: "Mine" })).toBeNull();
    expect(screen.getByRole("button", { name: "Theirs" })).toBeTruthy();
  });

  it("checks a file's type, size and name in the browser", () => {
    expect(refusalOf(file("a.txt", "text/plain"))).toBeNull();
    expect(refusalOf(file("a.pdf", "application/pdf", 0))).toBe("The file is empty.");
    expect(refusalOf(file("a.gif", "image/gif"))).toMatch(/^Only PDF/);
    expect(refusalOf(file(`${"a".repeat(252)}.pdf`))).toMatch(/longer than 255/);
  });

  it("has no axe violations on the list, the form, a record or the Documents tab", async () => {
    const record = makeRecord();
    const document_ = makeDocument();
    installApi({
      [LIST]: () => json(200, listBody([record])),
      [READ]: () => json(200, { record, documents: [document_] }),
      [DOCS]: () => json(200, docsBody([makeListed()])),
    });
    const view = renderRecords();
    await screen.findByRole("button", { name: record.title });
    await axeClean(view.container);
    click("Add record");
    await axeClean(await dialog("Add record"));
    click("Cancel");
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });
    fireEvent.click(screen.getByRole("button", { name: record.title }));
    await screen.findByRole("button", { name: document_.name });
    await axeClean(view.container);
    click("Back to records");
    fireEvent.click(await screen.findByRole("tab", { name: "Documents" }));
    await screen.findByRole("table", { name: "Documents" });
    await axeClean(view.container);
  });
});
