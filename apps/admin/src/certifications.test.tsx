import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import axe from "axe-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { communitiesLoaded } from "./test-support/communities-list";
import {
  admin,
  ATTACH,
  CHILD_VIEW,
  cleanup,
  DELETE,
  FRESH,
  installApi,
  json,
  LIST,
  listBody,
  makeChildRow,
  makeRow,
  manager,
  noAccess,
  OPEN,
  READ,
  renderCertifications,
  SECOND_FACTOR,
  STATUS,
  unentitled,
} from "./test-support/certifications-harness";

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

const CHILD_PERSON = "Childsentinel Omegaquill";

describe("Certifications screen", () => {
  beforeEach(() => {
    sessionStorage.clear();
  });
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  describe("access", () => {
    it("without certifications.manage there is no content and nothing is requested", async () => {
      const api = installApi({});
      renderCertifications(noAccess);
      await communitiesLoaded();
      await settle();
      expect(screen.getByText("You do not have access to this page.")).toBeTruthy();
      expect(api.calls).toHaveLength(0);
    });

    it("an unentitled community sees the upgrade prompt and nothing is requested", async () => {
      const api = installApi({});
      renderCertifications(unentitled);
      await communitiesLoaded();
      await settle();
      expect(screen.getByText(/not included in your plan/)).toBeTruthy();
      expect(api.calls).toHaveLength(0);
    });
  });

  describe("the list", () => {
    it("shows the four counts, the columns and a row for each request", async () => {
      const row = makeRow({ status: "PROCESSING" });
      installApi({
        [LIST]: () =>
          json(
            200,
            listBody([row], { stats: { total: 9, pending: 4, processing: 3, completed: 2 } }),
          ),
      });
      renderCertifications();
      await screen.findByText(row.referenceNo);
      for (const [label, value] of [
        ["Total Requests", "9"],
        ["Pending", "4"],
        ["In Progress", "3"],
        ["Completed", "2"],
      ] as const) {
        expect(screen.getAllByText(label)[0]?.closest("div")?.textContent).toContain(value);
      }
      for (const header of ["Reference", "Requester", "Document Type", "Requested At", "Status"]) {
        expect(screen.getByRole("columnheader", { name: header })).toBeTruthy();
      }
      const cells = rowOf(row.referenceNo).textContent ?? "";
      expect(cells).toContain(row.requester.name);
      expect(cells).toContain(row.requester.email);
      expect(cells).toContain("Baptismal Certificate");
      expect(cells).toContain("In Progress");
      expect(cells).toMatch(/\d{1,2} \w{3} 2026, \d{1,2}:\d{2} (am|pm)/);
    });

    it("a deleted contact reads Deleted contact", async () => {
      const row = makeRow({ requester: { name: null, email: null, deleted: true } });
      installApi({ [LIST]: () => json(200, listBody([row])) });
      renderCertifications();
      await screen.findByText("Deleted contact");
    });

    it("the status filter is sent to the service; search filters the loaded rows by reference, name, email and type", async () => {
      const a = makeRow({ documentType: "Baptismal Certificate" });
      const b = makeRow({ documentType: "Marriage Certificate" });
      const api = installApi({ [LIST]: () => json(200, listBody([a, b])) });
      renderCertifications();
      await screen.findByText(a.referenceNo);
      const search = screen.getByLabelText("Search by Ref #, Name, Email...");
      fireEvent.change(search, { target: { value: "marriage" } });
      expect(screen.queryByText(a.referenceNo)).toBeNull();
      expect(screen.getByText(b.referenceNo)).toBeTruthy();
      fireEvent.change(search, { target: { value: b.requester.email } });
      expect(screen.getByText(b.referenceNo)).toBeTruthy();
      fireEvent.change(search, { target: { value: "" } });
      expect(api.count(LIST)).toBe(1);
      fireEvent.change(screen.getByLabelText("Status"), { target: { value: "COMPLETED" } });
      await waitFor(() => {
        expect(api.count(LIST)).toBe(2);
      });
      expect(api.bodies(LIST)[1]).toMatchObject({ status: "COMPLETED" });
    });

    it("a child's row says Child's request, Hidden, and a search for its type finds nothing", async () => {
      const child = makeChildRow();
      installApi({ [LIST]: () => json(200, listBody([child, makeRow()])) });
      renderCertifications();
      await screen.findByText(child.referenceNo);
      const row = rowOf(child.referenceNo);
      expect(within(row).getByText("Child's request")).toBeTruthy();
      expect(within(row).getByText("Hidden")).toBeTruthy();
      fireEvent.change(screen.getByLabelText("Search by Ref #, Name, Email..."), {
        target: { value: "hidden" },
      });
      expect(screen.queryByText(child.referenceNo)).toBeNull();
    });

    it("says when the list is the newest 500", async () => {
      installApi({ [LIST]: () => json(200, listBody([makeRow()], { truncated: true })) });
      renderCertifications();
      await screen.findByText("Showing the newest 500 requests.");
    });

    it("shows the empty state, and an error with Retry", async () => {
      let fail = true;
      installApi({ [LIST]: () => (fail ? json(500, {}) : json(200, listBody([]))) });
      renderCertifications();
      await screen.findByText("Couldn't load certification requests. Try again.");
      fail = false;
      fireEvent.click(screen.getByRole("button", { name: "Retry" }));
      await screen.findByText("No certification requests found");
    });
  });

  it("says when requests are deleted, on a list with rows and on an empty one", async () => {
    const row = makeRow();
    for (const rows of [[row], []]) {
      installApi({ [LIST]: () => json(200, listBody(rows)) });
      renderCertifications();
      await screen.findByText(
        rows.length === 0 ? "No certification requests found" : row.referenceNo,
      );
      expect(
        screen.getAllByText("Requests are deleted 24 months after they are closed."),
      ).toHaveLength(1);
      cleanup();
      vi.restoreAllMocks();
    }
  });

  describe("the request sheet", () => {
    it("an adult's request reads its person and purpose and shows its fields", async () => {
      const row = makeRow({ deliveryMethod: "PICKUP" });
      const api = installApi({
        [LIST]: () => json(200, listBody([row])),
        [READ]: () =>
          json(200, {
            id: row.id,
            documentType: "x",
            person: "Pat Parishioner",
            purpose: "Wedding",
          }),
      });
      renderCertifications();
      fireEvent.click(await screen.findByRole("button", { name: row.referenceNo }));
      const sheet = await screen.findByRole("dialog", { name: `Request #${row.referenceNo}` });
      await within(sheet).findByText("Pat Parishioner");
      expect(within(sheet).getByText("Wedding")).toBeTruthy();
      expect(within(sheet).getByText("Parish office")).toBeTruthy();
      expect(within(sheet).getByText("Requester Details")).toBeTruthy();
      expect(api.count(READ)).toBe(1);
      expect(api.bodies(READ)[0]).toMatchObject({ id: row.id });
    });

    it("Completed is disabled until a PDF is attached", async () => {
      const row = makeRow();
      installApi({
        [LIST]: () => json(200, listBody([row])),
        [READ]: () => json(200, { id: row.id, documentType: "x", person: "P", purpose: null }),
      });
      renderCertifications();
      fireEvent.click(await screen.findByRole("button", { name: row.referenceNo }));
      const sheet = await screen.findByRole("dialog");
      const option = within(sheet).getByRole("option", {
        name: "Completed (Upload required first)",
      }) as HTMLOptionElement;
      expect(option.disabled).toBe(true);
    });

    it("updates the status with a whole number of days, and refuses a bad one", async () => {
      const row = makeRow();
      const api = installApi({
        [LIST]: () => json(200, listBody([row])),
        [READ]: () => json(200, { id: row.id, documentType: "x", person: "P", purpose: null }),
        [STATUS]: () => json(200, { updated: true }),
      });
      renderCertifications();
      fireEvent.click(await screen.findByRole("button", { name: row.referenceNo }));
      const sheet = await screen.findByRole("dialog");
      fireEvent.change(within(sheet).getByLabelText("Est. Days"), { target: { value: "400" } });
      fireEvent.click(within(sheet).getByRole("button", { name: "Update Status" }));
      await within(sheet).findByText(/whole number from 0 to 365/);
      expect(api.count(STATUS)).toBe(0);
      fireEvent.change(within(sheet).getByLabelText("Est. Days"), { target: { value: "" } });
      fireEvent.click(within(sheet).getByRole("button", { name: "Update Status" }));
      await within(sheet).findByText(/whole number from 0 to 365/);
      fireEvent.change(within(sheet).getByLabelText("Est. Days"), { target: { value: "7" } });
      fireEvent.change(within(sheet).getByLabelText("Status"), { target: { value: "PROCESSING" } });
      fireEvent.click(within(sheet).getByRole("button", { name: "Update Status" }));
      await within(sheet).findByText("Status updated.");
      expect(api.bodies(STATUS)[0]).toMatchObject({
        id: row.id,
        status: "PROCESSING",
        estimatedDays: 7,
      });
    });

    it("says a server refusal in the sheet", async () => {
      const row = makeRow({ hasPdf: true });
      installApi({
        [LIST]: () => json(200, listBody([row])),
        [READ]: () => json(200, { id: row.id, documentType: "x", person: "P", purpose: null }),
        [STATUS]: () => json(409, { code: "needs_pdf" }),
      });
      renderCertifications();
      fireEvent.click(await screen.findByRole("button", { name: row.referenceNo }));
      const sheet = await screen.findByRole("dialog");
      fireEvent.click(within(sheet).getByRole("button", { name: "Update Status" }));
      await within(sheet).findByText(/Upload the certificate before marking/);
    });

    it("opens an adult's certificate in a new tab", async () => {
      const row = makeRow({ hasPdf: true, status: "COMPLETED" });
      const opened = vi.spyOn(window, "open").mockReturnValue(null);
      const api = installApi({
        [LIST]: () => json(200, listBody([row])),
        [READ]: () => json(200, { id: row.id, documentType: "x", person: "P", purpose: null }),
        [OPEN]: () => json(200, { url: "https://files.example.test/a.pdf" }),
      });
      renderCertifications();
      fireEvent.click(await screen.findByRole("button", { name: row.referenceNo }));
      const sheet = await screen.findByRole("dialog");
      expect(within(sheet).getByText("Certificate Issued")).toBeTruthy();
      fireEvent.click(within(sheet).getByRole("button", { name: "Open certificate" }));
      await waitFor(() => {
        expect(opened).toHaveBeenCalledWith(
          "https://files.example.test/a.pdf",
          "_blank",
          "noopener,noreferrer",
        );
      });
      expect(api.count(OPEN)).toBe(1);
    });

    it("uploads a PDF, attaches it and reloads", async () => {
      const row = makeRow();
      let attached = false;
      const api = installApi({
        [LIST]: () => json(200, listBody([row])),
        [READ]: () => json(200, { id: row.id, documentType: "x", person: "P", purpose: null }),
        "/v1/files/uploads": () =>
          json(200, { uploadId: "u1", url: "https://store.example.test/up", fields: {} }),
        "/v1/files/uploads/complete": () =>
          json(200, { fileId: "00000000-0000-4000-8000-0000000000f1" }),
        [ATTACH]: () => {
          attached = true;
          return json(200, { attached: true });
        },
      });
      class FakeXhr {
        upload: { onprogress: unknown } = { onprogress: null };
        status = 204;
        onload: (() => void) | null = null;
        onerror: (() => void) | null = null;
        onabort: (() => void) | null = null;
        open(): void {}
        send(): void {
          this.onload?.();
        }
        abort(): void {}
      }
      vi.stubGlobal("XMLHttpRequest", FakeXhr);
      renderCertifications();
      fireEvent.click(await screen.findByRole("button", { name: row.referenceNo }));
      const sheet = await screen.findByRole("dialog");
      const input = within(sheet).getByLabelText("Certificate PDF");
      const file = new File(["%PDF-1.7"], "cert.pdf", { type: "application/pdf" });
      fireEvent.change(input, { target: { files: [file] } });
      fireEvent.click(within(sheet).getByRole("button", { name: "Upload & Mark Completed" }));
      await within(sheet).findByText("Certificate uploaded and the request marked Completed.");
      expect(attached).toBe(true);
      expect(api.bodies("/v1/files/uploads")[0]).toMatchObject({ purpose: "certificate_pdf" });
      await waitFor(() => {
        expect(api.count(LIST)).toBe(2);
      });
    });

    it("says when the PDF is already attached to another request", async () => {
      const row = makeRow();
      installApi({
        [LIST]: () => json(200, listBody([row])),
        [READ]: () => json(200, { id: row.id, documentType: "x", person: "P", purpose: null }),
        "/v1/files/uploads": () =>
          json(200, { uploadId: "u1", url: "https://store.example.test/up", fields: {} }),
        "/v1/files/uploads/complete": () =>
          json(200, { fileId: "00000000-0000-4000-8000-0000000000f1" }),
        [ATTACH]: () => json(409, { code: "file_in_use" }),
      });
      class FakeXhr {
        upload: { onprogress: unknown } = { onprogress: null };
        status = 204;
        onload: (() => void) | null = null;
        onerror: (() => void) | null = null;
        onabort: (() => void) | null = null;
        open(): void {}
        send(): void {
          this.onload?.();
        }
        abort(): void {}
      }
      vi.stubGlobal("XMLHttpRequest", FakeXhr);
      renderCertifications();
      fireEvent.click(await screen.findByRole("button", { name: row.referenceNo }));
      const sheet = await screen.findByRole("dialog");
      const file = new File(["%PDF-1.7"], "cert.pdf", { type: "application/pdf" });
      fireEvent.change(within(sheet).getByLabelText("Certificate PDF"), {
        target: { files: [file] },
      });
      fireEvent.click(within(sheet).getByRole("button", { name: "Upload & Mark Completed" }));
      await within(sheet).findByText(
        "This PDF is already attached to another request. Upload the file again for this request.",
      );
      const result = await axe.run(sheet, { rules: { "color-contrast": { enabled: false } } });
      expect(result.violations).toEqual([]);
    });

    it("refuses a file that is not a PDF or is over 10 MB before any request", async () => {
      const row = makeRow();
      const api = installApi({
        [LIST]: () => json(200, listBody([row])),
        [READ]: () => json(200, { id: row.id, documentType: "x", person: "P", purpose: null }),
      });
      renderCertifications();
      fireEvent.click(await screen.findByRole("button", { name: row.referenceNo }));
      const sheet = await screen.findByRole("dialog");
      const input = within(sheet).getByLabelText("Certificate PDF");
      fireEvent.change(input, {
        target: { files: [new File(["x"], "a.txt", { type: "text/plain" })] },
      });
      fireEvent.click(within(sheet).getByRole("button", { name: "Upload & Mark Completed" }));
      await within(sheet).findByText("Only PDF files can be uploaded");
      const big = new File(["x"], "a.pdf", { type: "application/pdf" });
      Object.defineProperty(big, "size", { value: 11 * 1_048_576 });
      fireEvent.change(input, { target: { files: [big] } });
      fireEvent.click(within(sheet).getByRole("button", { name: "Upload & Mark Completed" }));
      await within(sheet).findByText("The file is larger than 10 MB");
      expect(api.count("/v1/files/uploads")).toBe(0);
    });
  });

  describe("a child's request", () => {
    it("a manager who is not a Community Admin sees no View control and nothing is opened", async () => {
      const child = makeChildRow({ hasPdf: true });
      const api = installApi({ [LIST]: () => json(200, listBody([child])) });
      const view = renderCertifications(manager);
      fireEvent.click(await screen.findByRole("button", { name: child.referenceNo }));
      const sheet = await screen.findByRole("dialog");
      expect(within(sheet).getByText(/only a Community Admin can view them/)).toBeTruthy();
      expect(within(sheet).queryByRole("button", { name: /^View / })).toBeNull();
      expect(within(sheet).queryByRole("button", { name: "Open certificate" })).toBeNull();
      expect(api.count(READ)).toBe(0);
      expect(api.count(CHILD_VIEW)).toBe(0);
      expect(view.container.textContent).not.toContain(CHILD_PERSON);
      fireEvent.click(within(sheet).getByRole("button", { name: "Close" }));
      await settle();
      fireEvent.click(
        within(rowOf(child.referenceNo)).getByRole("button", {
          name: `Actions for ${child.referenceNo}`,
        }),
      );
      expect(screen.queryByRole("menuitem", { name: "View / Download" })).toBeNull();
    });

    it("a Community Admin opens a field with a fresh check, one field at a time", async () => {
      const child = makeChildRow();
      let confirmed = false;
      const api = installApi({
        [LIST]: () => json(200, listBody([child])),
        [CHILD_VIEW]: () =>
          confirmed ? json(200, { value: CHILD_PERSON }) : json(403, { code: "fresh_required" }),
        [SECOND_FACTOR]: () => json(200, { totp: { id: "t" }, passkeys: [] }),
        [FRESH]: () => {
          confirmed = true;
          return new Response(null, { status: 204 });
        },
      });
      renderCertifications(admin);
      fireEvent.click(await screen.findByRole("button", { name: child.referenceNo }));
      const sheet = await screen.findByRole("dialog");
      expect(within(sheet).getAllByText("Hidden")).toHaveLength(3);
      fireEvent.click(within(sheet).getByRole("button", { name: "View For" }));
      await screen.findByRole("heading", { name: "Confirm it's you" });
      fireEvent.change(await screen.findByLabelText("Authenticator code"), {
        target: { value: "123456" },
      });
      fireEvent.click(screen.getByRole("button", { name: "Confirm" }));
      await within(sheet).findByText(CHILD_PERSON);
      expect(api.bodies(CHILD_VIEW).map((b) => b.field)).toEqual(["person", "person"]);
      expect(api.count(READ)).toBe(0);
      fireEvent.click(within(sheet).getByRole("button", { name: "Hide For" }));
      expect(within(sheet).queryByText(CHILD_PERSON)).toBeNull();
    });
  });

  describe("delete", () => {
    it("asks first, names the request, and removes it", async () => {
      const row = makeRow();
      const api = installApi({
        [LIST]: () => json(200, listBody([row])),
        [DELETE]: () => json(200, { deleted: true }),
      });
      renderCertifications();
      await screen.findByText(row.referenceNo);
      fireEvent.click(screen.getByRole("button", { name: `Actions for ${row.referenceNo}` }));
      fireEvent.click(await screen.findByRole("menuitem", { name: "Delete Request" }));
      await screen.findByText(`Delete request #${row.referenceNo}? This cannot be undone.`);
      expect(api.count(DELETE)).toBe(0);
      fireEvent.click(screen.getByRole("button", { name: "Delete" }));
      await screen.findByText("Request deleted.");
      expect(api.bodies(DELETE)[0]).toMatchObject({ id: row.id });
      expect(api.count(LIST)).toBe(2);
    });
  });

  it("has no accessibility violations (list and sheet)", async () => {
    const row = makeRow({ hasPdf: true, status: "COMPLETED" });
    installApi({
      [LIST]: () => json(200, listBody([row, makeChildRow()])),
      [READ]: () => json(200, { id: row.id, documentType: "x", person: "P", purpose: "Why" }),
    });
    const view = renderCertifications(admin);
    await screen.findByText(row.referenceNo);
    let result = await axe.run(view.container, { rules: { "color-contrast": { enabled: false } } });
    expect(result.violations).toEqual([]);
    fireEvent.click(screen.getByRole("button", { name: row.referenceNo }));
    const sheet = await screen.findByRole("dialog");
    await within(sheet).findByText("P");
    result = await axe.run(sheet, { rules: { "color-contrast": { enabled: false } } });
    expect(result.violations).toEqual([]);
  });
});
