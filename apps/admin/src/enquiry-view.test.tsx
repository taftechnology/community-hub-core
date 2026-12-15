import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import axe from "axe-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { EnquiryDetail, EnquiryRow } from "./enquiries-api";
import {
  accessFor,
  cleanup,
  communityAdmin,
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
