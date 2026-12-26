import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import axe from "axe-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { EnquiryDetail, EnquiryRow } from "./enquiries-api";
import {
  accessFor,
  cleanup,
  communityAdmin,
  ATTACHMENT_OPEN,
  DELETE,
  detailOf,
  GET,
  installApi,
  json,
  LIST,
  listBody,
  makeChildRow,
  makeRow,
  reader,
  renderEnquiries,
  SUMMARY,
  summaryBody,
  type Handler,
} from "./test-support/enquiries-harness";

async function settle(): Promise<void> {
  await act(async () => {});
  await act(async () => {});
}

function install(rows: readonly EnquiryRow[], detail: (row: EnquiryRow) => EnquiryDetail) {
  return installApi({
    [LIST]: () => json(200, listBody(rows)),
    [SUMMARY]: () => json(200, summaryBody()),
    [GET]: (body) => json(200, detail(rows.find((r) => r.id === body.submissionId) as EnquiryRow)),
    [DELETE]: () => json(200, { deleted: true }),
  });
}

async function openRow(row: EnquiryRow) {
  await screen.findByText(row.reference);
  fireEvent.click(screen.getByRole("button", { name: row.reference }));
  await screen.findByRole("button", { name: "Back to enquiries" });
}

it("the print sheet's stylesheet is imported by the screen that uses it", () => {
  const source = readFileSync(resolve(import.meta.dirname, "enquiry-view.tsx"), "utf8");
  expect(source).toContain('import "@community-hub/ui/print-sheet.css";');
});

describe("Enquiry detail", () => {
  beforeEach(() => {
    sessionStorage.clear();
  });
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    delete document.documentElement.dataset.theme;
  });

  it("shows the details and the answers in the order of the version", async () => {
    const row = makeRow();
    const api = install([row], (r) => detailOf(r));
    renderEnquiries();
    await openRow(row);
    await screen.findByText("Your name");
    expect(api.bodies(GET)[0]?.submissionId).toBe(row.id);
    const details = screen
      .getByRole("heading", { name: "Details" })
      .closest("section") as HTMLElement;
    expect(within(details).getByText(row.reference)).toBeTruthy();
    expect(within(details).getByText("Contact Us")).toBeTruthy();
    expect(within(details).getByText("Version 2")).toBeTruthy();
    const answers = screen
      .getByRole("heading", { name: "Answers" })
      .closest("section") as HTMLElement;
    expect(within(answers).getByRole("heading", { name: "About you" })).toBeTruthy();
    expect(within(answers).getByText("Sentinel Alpha")).toBeTruthy();
    expect(within(answers).getByText("No answer provided")).toBeTruthy();
  });

  it("shows a checkbox as a list, a repeater as rows and a consent as Yes or No", async () => {
    const row = makeRow();
    install([row], (r) =>
      detailOf(r, {
        view: {
          kind: "adult",
          items: [
            {
              kind: "answer",
              key: "c1",
              type: "checkbox",
              label: "Days",
              state: "answered",
              text: "Monday; Friday",
              value: ["mon", "fri"],
            },
            {
              kind: "answer",
              key: "r1",
              type: "repeater",
              label: "Attendees",
              state: "answered",
              text: "Sam, 4",
              value: [{ a: "Sam", b: 4 }],
            },
            {
              kind: "answer",
              key: "k1",
              type: "consent",
              label: "You agree",
              state: "answered",
              text: "Yes",
              value: true,
            },
            {
              kind: "group",
              key: "g1",
              label: "Contact",
              items: [
                {
                  kind: "answer",
                  key: "e1",
                  type: "email",
                  label: "Email",
                  state: "answered",
                  text: "sentinel.one@example.org",
                  value: "sentinel.one@example.org",
                },
              ],
            },
          ],
        },
      }),
    );
    renderEnquiries();
    await openRow(row);
    await screen.findByText("Days");
    expect(screen.getByText("Monday")).toBeTruthy();
    expect(screen.getByText("Friday")).toBeTruthy();
    expect(screen.getByText("Sam, 4")).toBeTruthy();
    expect(screen.getByText("Yes")).toBeTruthy();
    expect(screen.getByRole("group", { name: "Contact" })).toBeTruthy();
    expect(screen.getByText("sentinel.one@example.org")).toBeTruthy();
  });

  it("pin 60: a restricted answer reads Restricted and its value is nowhere on the page", async () => {
    const row = makeRow();
    install([row], (r) =>
      detailOf(r, {
        view: {
          kind: "adult",
          items: [
            { kind: "answer", key: "x", type: "text", label: "Medical note", state: "restricted" },
          ],
        },
      }),
    );
    const { container } = renderEnquiries(reader);
    await openRow(row);
    await screen.findByText("Medical note");
    expect(screen.getByText("Restricted")).toBeTruthy();
    expect(container.textContent).not.toContain("peanut");
  });

  it("shows a restricted answer's text to the person the service sent it to", async () => {
    const row = makeRow();
    install([row], (r) =>
      detailOf(r, {
        view: {
          kind: "adult",
          items: [
            {
              kind: "answer",
              key: "x",
              type: "text",
              label: "Medical note",
              state: "answered",
              text: "Sentinel allergy note",
              value: "Sentinel allergy note",
            },
          ],
        },
      }),
    );
    renderEnquiries(accessFor({ view: true, restricted: true }));
    await openRow(row);
    await screen.findByText("Sentinel allergy note");
  });

  it("shows that there is a linked contact only when the service says so", async () => {
    const row = makeRow();
    install([row], (r) => detailOf(r, { personId: "00000000-0000-4000-8000-0000000000aa" }));
    const { container } = renderEnquiries(accessFor({ view: true, peopleView: true }));
    await openRow(row);
    await screen.findByText("Linked contact");
    expect(container.textContent).not.toContain("00000000-0000-4000-8000-0000000000aa");
  });

  describe("print (pin 60)", () => {
    it("prints the adult detail through a PrintSheet with the community name and a Printed line, and the sheet holds no controls", async () => {
      const row = makeRow();
      install([row], (r) => detailOf(r));
      const print = vi.fn();
      vi.stubGlobal("print", print);
      const { container } = renderEnquiries();
      await openRow(row);
      await screen.findByText("Your name");
      fireEvent.click(screen.getByRole("button", { name: "Print" }));
      expect(print).toHaveBeenCalledTimes(1);
      const sheet = container.querySelector('[data-slot="print-sheet"]');
      expect(sheet).not.toBeNull();
      expect(sheet?.textContent).toContain("Printed");
      expect(sheet?.textContent).toContain("parish-test");
      expect(sheet?.textContent).toContain("Sentinel Alpha");
      expect(sheet?.querySelector("button")).toBeNull();
    });

    it("the Print entry of the row menu opens the enquiry and prints it once it has loaded", async () => {
      const row = makeRow();
      install([row], (r) => detailOf(r));
      const print = vi.fn();
      vi.stubGlobal("print", print);
      renderEnquiries();
      await screen.findByText(row.reference);
      fireEvent.click(screen.getByRole("button", { name: `Actions for ${row.reference}` }));
      fireEvent.click(await screen.findByRole("menuitem", { name: "Print" }));
      await screen.findByText("Your name");
      await waitFor(() => {
        expect(print).toHaveBeenCalledTimes(1);
      });
    });

    it("a child's submission has no Print button and no field text for a person who is not a Community Admin", async () => {
      const child = makeChildRow();
      install([child], (r) => detailOf(r));
      const { container } = renderEnquiries(reader);
      await openRow(child);
      await screen.findByText(
        "Child's submission. The details are held securely and can be opened only by a Community Admin.",
      );
      expect(screen.queryByRole("button", { name: "Print" })).toBeNull();
      expect(screen.queryByRole("button", { name: /^View / })).toBeNull();
      expect(container.querySelector('[data-slot="print-sheet"]')).toBeNull();
    });

    it("a child's submission has no Print button even for a Community Admin", async () => {
      const child = makeChildRow();
      install([child], (r) =>
        detailOf(r, {
          view: { kind: "child", fields: [{ key: "f1", type: "text", label: "Child's name" }] },
        }),
      );
      const { container } = renderEnquiries(communityAdmin);
      await openRow(child);
      await screen.findByText("Child's name");
      expect(screen.queryByRole("button", { name: "Print" })).toBeNull();
      expect(container.querySelector('[data-slot="print-sheet"]')).toBeNull();
    });
  });

  it("goes back to the list with the back button and reads it again", async () => {
    const row = makeRow();
    const api = install([row], (r) => detailOf(r));
    renderEnquiries();
    await openRow(row);
    fireEvent.click(screen.getByRole("button", { name: "Back to enquiries" }));
    await screen.findByText("Showing 1 of 1 enquiries");
    expect(api.count(LIST)).toBeGreaterThanOrEqual(2);
  });

  it("deletes from the detail after a confirmation and returns to the list", async () => {
    const row = makeRow();
    let gone = false;
    const api = installApi({
      [LIST]: () => json(200, listBody(gone ? [] : [row])),
      [SUMMARY]: () => json(200, summaryBody()),
      [GET]: () => json(200, detailOf(row)),
      [DELETE]: () => {
        gone = true;
        return json(200, { deleted: true });
      },
    });
    renderEnquiries();
    await openRow(row);
    await screen.findByText("Your name");
    fireEvent.click(screen.getByRole("button", { name: "Delete" }));
    await screen.findByText("Delete this enquiry? This cannot be undone.");
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Delete" }));
    await screen.findByText("No enquiries yet.");
    expect(api.count(DELETE)).toBe(1);
  });

  it("a failed delete says so in the dialog and stays on the enquiry", async () => {
    const row = makeRow();
    installApi({
      [LIST]: () => json(200, listBody([row])),
      [SUMMARY]: () => json(200, summaryBody()),
      [GET]: () => json(200, detailOf(row)),
      [DELETE]: () => json(500, {}),
    });
    renderEnquiries();
    await openRow(row);
    await screen.findByText("Your name");
    fireEvent.click(screen.getByRole("button", { name: "Delete" }));
    fireEvent.click(
      within(await screen.findByRole("dialog")).getByRole("button", { name: "Delete" }),
    );
    await screen.findByText("The enquiry could not be deleted. Try again.");
    expect(screen.getByRole("button", { name: "Back to enquiries", hidden: true })).toBeTruthy();
  });

  it("an enquiry that is gone says so, and the back button still works", async () => {
    const row = makeRow();
    installApi({
      [LIST]: () => json(200, listBody([row])),
      [SUMMARY]: () => json(200, summaryBody()),
      [GET]: () => json(404, {}),
    });
    renderEnquiries();
    await screen.findByText(row.reference);
    fireEvent.click(screen.getByRole("button", { name: row.reference }));
    await screen.findByText("This enquiry no longer exists.");
    fireEvent.click(screen.getByRole("button", { name: "Back to enquiries" }));
    await screen.findByText(row.reference);
  });

  it("pin 88: opening an enquiry puts nothing in the address or the page title", async () => {
    const row = makeRow();
    install([row], (r) => detailOf(r));
    const before = document.title;
    const { router } = renderEnquiries();
    await openRow(row);
    await screen.findByText("Your name");
    expect(router.state.location.pathname).toBe("/enquiries");
    expect(router.state.location.search).toBe("");
    expect(router.state.location.hash).toBe("");
    expect(document.title).toBe(before);
  });

  it("axe finds nothing on an adult's detail, a child's detail and the delete dialog, light and dark", async () => {
    const adult = makeRow();
    const child = makeChildRow();
    install([adult, child], (r) =>
      r.isMinor
        ? detailOf(r, {
            view: { kind: "child", fields: [{ key: "f1", type: "text", label: "Child's name" }] },
          })
        : detailOf(r),
    );
    const { container } = renderEnquiries(communityAdmin);
    await openRow(adult);
    await screen.findByText("Your name");
    expect((await axe.run(container)).violations).toEqual([]);
    document.documentElement.dataset.theme = "dark";
    expect((await axe.run(container)).violations).toEqual([]);
    delete document.documentElement.dataset.theme;
    fireEvent.click(screen.getByRole("button", { name: "Delete" }));
    await screen.findByRole("dialog");
    expect(
      (await axe.run(document.body, { rules: { region: { enabled: false } } })).violations,
    ).toEqual([]);
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await settle();
    fireEvent.click(screen.getByRole("button", { name: "Back to enquiries" }));
    await openRow(child);
    await screen.findByText("Child's name");
    expect((await axe.run(container)).violations).toEqual([]);
  });
});

describe("Enquiry detail: not asked, and a file's placeholder (Task 22)", () => {
  beforeEach(() => {
    sessionStorage.clear();
  });
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("a field hidden under the answers by a rule reads Not asked, not No answer provided", async () => {
    const row = makeRow();
    install([row], (r) =>
      detailOf(r, {
        view: {
          kind: "adult",
          items: [{ kind: "answer", key: "x", type: "text", label: "Reason", state: "not_asked" }],
        },
      }),
    );
    renderEnquiries(reader);
    await openRow(row);
    await screen.findByText("Reason");
    expect(screen.getByText("Not asked")).toBeTruthy();
    expect(screen.queryByText("No answer provided")).toBeNull();
  });

  it("the print view carries a file's placeholder, never a link or an address", async () => {
    const row = makeRow();
    install([row], (r) =>
      detailOf(r, {
        view: {
          kind: "adult",
          items: [
            {
              kind: "answer",
              key: "f",
              type: "file",
              label: "Passport scan",
              state: "answered",
              text: "Attachment (open in Community Hub)",
            },
          ],
        },
      }),
    );
    const { container } = renderEnquiries(reader);
    await openRow(row);
    await screen.findByText("Passport scan");
    expect(container.textContent).toContain("Attachment (open in Community Hub)");
    expect(container.textContent).not.toMatch(/https?:\/\//);
  });
});

describe("Enquiry detail: an adult's file (A25, Task 22)", () => {
  beforeEach(() => {
    sessionStorage.clear();
  });
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  const FILE_KEY = "00000000-0000-4000-8000-0000000000f7";
  const FILE_LINK = "https://files.example.org/signed/sentinel-adult-link";
  const FORBIDDEN = "You do not have permission to do that.";
  const FILE_FAILED_TEXT = "The file could not be opened. Try again.";
  const BLOCKED = "Your browser blocked the new tab. Allow pop-ups for this site and try again.";

  /** The new tab a click opens: its opener, where it is sent, and whether it was closed. */
  function tabStub() {
    return { opener: window as Window | null, location: { href: "" }, close: vi.fn() };
  }

  function openTab(tab: ReturnType<typeof tabStub> | null) {
    return vi.spyOn(window, "open").mockReturnValue(tab as unknown as Window | null);
  }

  /** A link the test answers when it chooses, so the wait between click and answer is held open. */
  function pendingLink() {
    let respond: (response: Response) => void = () => {};
    const response = new Promise<Response>((resolve) => {
      respond = resolve;
    });
    return { response, respond };
  }

  function scan(type: string, state: "answered" | "restricted" = "answered") {
    return state === "restricted"
      ? {
          kind: "answer" as const,
          key: FILE_KEY,
          type: "file" as const,
          label: "Passport scan",
          state,
        }
      : {
          kind: "answer" as const,
          key: FILE_KEY,
          type: "file" as const,
          label: "Passport scan",
          state,
          text: "Attachment (open in Community Hub)",
          file: { name: "Sentinel Scan.pdf", type, size: 20480 },
        };
  }

  function installFile(row: EnquiryRow, items: unknown[], extra: Record<string, Handler> = {}) {
    return installApi({
      [LIST]: () => json(200, listBody([row])),
      [SUMMARY]: () => json(200, summaryBody()),
      [GET]: () => json(200, detailOf(row, { view: { kind: "adult", items: items as never[] } })),
      ...extra,
    });
  }

  it("FU-a25 shows the file's name, type and size, with Open for an inline type", async () => {
    const row = makeRow();
    installFile(row, [scan("application/pdf")]);
    const { container } = renderEnquiries(reader);
    await openRow(row);
    expect(await screen.findByText("Sentinel Scan.pdf (PDF, 20 KB)")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Open Passport scan" })).toBeTruthy();
    expect((await axe.run(container)).violations).toEqual([]);
  });

  it("FU-a25 a file type a browser does not show inline is offered as Download", async () => {
    const row = makeRow();
    installFile(row, [scan("application/msword")]);
    renderEnquiries(reader);
    await openRow(row);
    await screen.findByText("Sentinel Scan.pdf (Word document, 20 KB)");
    expect(screen.queryByRole("button", { name: "Download Passport scan" })).not.toBeNull();
    expect(screen.queryByRole("button", { name: "Open Passport scan" })).toBeNull();
  });

  it("FU-a25 Open opens the tab in the click with its opener cleared, sends the link there, and never shows it", async () => {
    const row = makeRow();
    const tab = tabStub();
    const opened = openTab(tab);
    const pending = pendingLink();
    const api = installFile(row, [scan("image/png")], {
      [ATTACHMENT_OPEN]: () => pending.response,
    });
    const { container } = renderEnquiries(reader);
    await openRow(row);
    fireEvent.click(await screen.findByRole("button", { name: "Open Passport scan" }));
    // Synchronous: the tab exists before the link is asked for, so no pop-up blocker sees a delay.
    expect(opened).toHaveBeenCalledTimes(1);
    expect(opened).toHaveBeenCalledWith("", "_blank");
    expect(tab.opener).toBeNull();
    await act(async () => {
      pending.respond(json(200, { url: FILE_LINK, disposition: "inline", expires_in: 300 }));
    });
    await waitFor(() => {
      expect(tab.location.href).toBe(FILE_LINK);
    });
    expect(tab.close).not.toHaveBeenCalled();
    expect(api.bodies(ATTACHMENT_OPEN)[0]).toEqual({
      communitySlug: "parish-test",
      submissionId: row.id,
      fieldKey: FILE_KEY,
    });
    expect(container.textContent).not.toContain(FILE_LINK);
  });

  it("FU-a25 when the browser blocks the new tab, says so and asks for no link", async () => {
    const row = makeRow();
    vi.spyOn(window, "open").mockReturnValue(null);
    const api = installFile(row, [scan("image/png")]);
    renderEnquiries(reader);
    await openRow(row);
    fireEvent.click(await screen.findByRole("button", { name: "Open Passport scan" }));
    await waitFor(() => {
      expect(screen.queryByText(BLOCKED)).not.toBeNull();
    });
    expect(api.count(ATTACHMENT_OPEN)).toBe(0);
  });

  it.each([
    ["a 403", () => json(403, {}), FORBIDDEN],
    ["a 404", () => json(404, {}), "This enquiry no longer exists."],
    ["a 500", () => json(500, {}), FILE_FAILED_TEXT],
    ["an answer with no link", () => json(200, {}), FILE_FAILED_TEXT],
  ])(
    "FU-a25 %s on the link closes the new tab and shows the message, never the link",
    async (_label, answer, message) => {
      const row = makeRow();
      const tab = tabStub();
      openTab(tab);
      installFile(row, [scan("image/png")], { [ATTACHMENT_OPEN]: answer });
      const { container } = renderEnquiries(reader);
      await openRow(row);
      fireEvent.click(await screen.findByRole("button", { name: "Open Passport scan" }));
      await waitFor(() => {
        expect(tab.close).toHaveBeenCalledTimes(1);
      });
      await waitFor(() => {
        expect(screen.queryByText(message)).not.toBeNull();
      });
      expect(tab.location.href).toBe("");
      expect(container.textContent).not.toContain(FILE_LINK);
    },
  );

  it("FU-a25 the Open button keeps the focus while the link is asked for", async () => {
    const row = makeRow();
    openTab(tabStub());
    const pending = pendingLink();
    installFile(row, [scan("image/png")], { [ATTACHMENT_OPEN]: () => pending.response });
    renderEnquiries(reader);
    await openRow(row);
    const open = await screen.findByRole("button", { name: "Open Passport scan" });
    open.focus();
    fireEvent.click(open);
    // Busy shows as aria-disabled and the button stays in the tab order: a native disabled button
    // drops the focus to the page body.
    await waitFor(() => {
      expect(open.getAttribute("aria-disabled")).toBe("true");
    });
    expect(open.hasAttribute("disabled")).toBe(false);
    expect(document.activeElement).toBe(open);
    await act(async () => {
      pending.respond(json(200, { url: FILE_LINK, disposition: "inline", expires_in: 300 }));
    });
  });

  it("FU-a25 leaving the enquiry while Open waits for the link closes the new tab and navigates nothing", async () => {
    const row = makeRow();
    const tab = tabStub();
    openTab(tab);
    const pending = pendingLink();
    installFile(row, [scan("image/png")], { [ATTACHMENT_OPEN]: () => pending.response });
    renderEnquiries(reader);
    await openRow(row);
    fireEvent.click(await screen.findByRole("button", { name: "Open Passport scan" }));
    fireEvent.click(screen.getByRole("button", { name: "Back to enquiries" }));
    await screen.findByText(row.reference);
    await act(async () => {
      pending.respond(json(200, { url: FILE_LINK, disposition: "inline", expires_in: 300 }));
    });
    await waitFor(() => {
      expect(tab.close).toHaveBeenCalledTimes(1);
    });
    expect(tab.location.href).toBe("");
  });

  it("FU-78 a restricted file gives no Open or Download button and no name, without people.restricted.read", async () => {
    const row = makeRow();
    installFile(row, [scan("application/pdf", "restricted")]);
    const { container } = renderEnquiries(reader);
    await openRow(row);
    await screen.findByText("Restricted");
    expect(screen.queryByRole("button", { name: /^(Open|Download) / })).toBeNull();
    expect(container.textContent).not.toContain("Sentinel Scan.pdf");
  });

  it("FU-78 the print view prints the placeholder, and the file's name and button are hidden in print", async () => {
    const row = makeRow();
    installFile(row, [scan("application/pdf")]);
    const { container } = renderEnquiries(reader);
    await openRow(row);
    await screen.findByRole("button", { name: "Open Passport scan" });
    const printed = [...container.querySelectorAll(".print\\:block")].map((el) => el.textContent);
    expect(printed).toContain("Attachment (open in Community Hub)");
    expect(printed.join(" ")).not.toContain("Sentinel Scan.pdf");
    const hidden = [...container.querySelectorAll(".print\\:hidden")].map((el) => el.textContent);
    expect(hidden.join(" ")).toContain("Sentinel Scan.pdf (PDF, 20 KB)");
  });
});
