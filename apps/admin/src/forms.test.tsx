import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import axe from "axe-core";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { formatInstant } from "./events-api";
import type { FormRow } from "./forms-api";
import { chooseCommunity, communitiesLoaded } from "./test-support/communities-list";
import {
  accessFor,
  cleanup,
  deferred,
  DELETE,
  DUPLICATE,
  type Handler,
  INSTALL,
  installApi,
  json,
  LIST,
  listBody,
  makeForm,
  manager,
  noAccess,
  ORIGINS_GET,
  OTHER_SLUG,
  renderForms,
  SET_STATUS,
  SLUG,
  unentitledManager,
} from "./test-support/forms-harness";

const DETAIL = { id: "00000000-0000-4000-8000-000000000999" };
const OFFLINE_TEXT = "You seem to be offline. Check your connection and try again.";
const STALE_TEXT = "This form was changed by someone else. Reload to see the latest.";

function fourForms(): FormRow[] {
  return [
    makeForm({ title: "Contact Us", slug: "contact", status: "active", submissionCount: 4 }),
    makeForm({ title: "Prayer Request", slug: "prayer", status: "inactive", submissionCount: 0 }),
    makeForm({ title: "Working Draft", slug: "working-draft", status: "draft" }),
    makeForm({ title: "Old Survey", slug: "old-survey", status: "archived", submissionCount: 2 }),
  ];
}

async function settle(): Promise<void> {
  await act(async () => {});
  await act(async () => {});
}

async function loaded(rows: FormRow[] = fourForms(), who = manager) {
  const api = installApi({
    [LIST]: () => json(200, listBody(rows)),
    [ORIGINS_GET]: () => json(200, { origins: [] }),
  });
  const view = renderForms(who);
  await screen.findByText(rows[0]!.title);
  return { api, ...view, rows };
}

const actions = (title: string) => screen.getByRole("button", { name: `Actions for ${title}` });

async function openMenu(title: string): Promise<string[]> {
  fireEvent.click(actions(title));
  return (await screen.findAllByRole("menuitem")).map((item) => item.textContent ?? "");
}

async function chooseItem(title: string, item: string) {
  await openMenu(title);
  fireEvent.click(screen.getByRole("menuitem", { name: item }));
}

function rowOf(title: string): HTMLElement {
  const row = screen.getByText(title).closest("[role=row]");
  if (row === null) {
    throw new Error(`no row for ${title}`);
  }
  return row as HTMLElement;
}

function perCommunity(rows: FormRow[]): Handler {
  const other = [makeForm({ title: "Other Parish Form" })];
  return (body) => json(200, listBody(body.communitySlug === SLUG ? rows : other));
}

describe("Forms list", () => {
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
    it("a person without forms.manage sees no access, no control, and nothing is requested", async () => {
      const api = installApi({});
      renderForms(noAccess);
      await communitiesLoaded();
      await settle();
      expect(screen.getByText("You do not have access to this page.")).toBeTruthy();
      expect(screen.queryByRole("button")).toBeNull();
      expect(api.calls).toHaveLength(0);
    });

    it("pin 86: an enquiries-only person is refused the Forms screen too", async () => {
      const api = installApi({});
      renderForms(accessFor({ view: true }));
      await communitiesLoaded();
      await settle();
      expect(screen.getByText("You do not have access to this page.")).toBeTruthy();
      expect(api.calls).toHaveLength(0);
    });

    it("pin 86: an unentitled community sees the upgrade prompt and no control", async () => {
      const api = installApi({});
      renderForms(unentitledManager);
      await communitiesLoaded();
      await settle();
      expect(
        screen.getByText("Forms is not included in your plan. Upgrade your plan to manage forms."),
      ).toBeTruthy();
      expect(screen.queryByRole("button")).toBeNull();
      expect(screen.queryByRole("switch")).toBeNull();
      expect(api.calls).toHaveLength(0);
    });

    it("pin 86: Delete is not offered on a form with submissions to a person without enquiries.view", async () => {
      await loaded(fourForms(), accessFor({ manage: true }));
      const withSubmissions = await openMenu("Contact Us");
      expect(withSubmissions).not.toContain("Delete");
      fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
      await waitFor(() => expect(screen.queryByRole("menuitem")).toBeNull());
      const empty = await openMenu("Prayer Request");
      expect(empty).toContain("Delete");
    });

    it("pin 86: Create form and Edit appear only when the builder is wired", async () => {
      installApi({ [LIST]: () => json(200, listBody(fourForms())) });
      const onCreate = vi.fn();
      const onEdit = vi.fn();
      renderForms(manager, { onCreate, onEdit });
      await screen.findByText("Contact Us");
      fireEvent.click(screen.getByRole("button", { name: "Create form" }));
      expect(onCreate).toHaveBeenCalledTimes(1);
      await chooseItem("Contact Us", "Edit");
      expect(onEdit).toHaveBeenCalledWith(expect.stringMatching(/^00000000-/));
    });

    it("without the builder wired there is no Create form button and no Edit entry", async () => {
      await loaded();
      expect(screen.queryByRole("button", { name: "Create form" })).toBeNull();
      expect(await openMenu("Contact Us")).not.toContain("Edit");
    });
  });

  describe("the list", () => {
    it("pin 70c: the Forms list never asks for the system form, with or without a filter", async () => {
      const { api } = await loaded(fourForms());
      fireEvent.change(screen.getByLabelText("Status"), { target: { value: "active" } });
      await waitFor(() => expect(api.count(LIST)).toBeGreaterThan(1));
      for (const body of api.bodies(LIST)) {
        expect(body).not.toHaveProperty("includeSystem");
      }
    });

    it("shows the cards over all forms, and a row with its status word, count and updated time", async () => {
      const rows = fourForms();
      const { api } = await loaded(rows);
      expect(api.bodies(LIST)[0]).toEqual({ communitySlug: SLUG });
      for (const [label, value] of [
        ["Total forms", "4"],
        ["Active", "1"],
        ["Inactive and draft", "2"],
        ["Total submissions", "6"],
      ] as const) {
        const card = screen.getAllByText(label)[0]?.closest("div");
        expect(card?.textContent).toContain(value);
      }
      const row = rowOf("Contact Us");
      expect(within(row).getByText("Active", { selector: "span" })).toBeTruthy();
      expect(row.querySelector('[data-label="Submissions"]')?.textContent).toBe("4");
      expect(row.querySelector('[data-label="Updated"]')?.textContent).toBe(
        formatInstant(rows[0]!.updatedAt),
      );
      expect(within(rowOf("Old Survey")).getByText("Archived")).toBeTruthy();
      expect(within(rowOf("Working Draft")).getByText("Draft")).toBeTruthy();
    });

    it("shows a switch only for an active or inactive form, on for active", async () => {
      await loaded();
      const on = screen.getByRole("switch", { name: "Active: Contact Us" }) as HTMLInputElement;
      const off = screen.getByRole("switch", {
        name: "Active: Prayer Request",
      }) as HTMLInputElement;
      expect(on.checked).toBe(true);
      expect(off.checked).toBe(false);
      expect(screen.queryByRole("switch", { name: "Active: Working Draft" })).toBeNull();
      expect(screen.queryByRole("switch", { name: "Active: Old Survey" })).toBeNull();
    });

    it("offers Duplicate, Archive and Delete on a live form, and Restore on an archived one", async () => {
      await loaded();
      expect(await openMenu("Contact Us")).toEqual([
        "Copy form key",
        "Install ready-made forms",
        "Duplicate",
        "Archive",
        "Delete",
      ]);
      fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
      await waitFor(() => expect(screen.queryByRole("menuitem")).toBeNull());
      const archived = await openMenu("Old Survey");
      expect(archived).toContain("Restore");
      expect(archived).not.toContain("Archive");
    });

    it("copies the form key to the clipboard", async () => {
      const writeText = vi.fn(() => Promise.resolve());
      vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });
      await loaded();
      await chooseItem("Contact Us", "Copy form key");
      expect(writeText).toHaveBeenCalledWith("contact");
    });

    it("shows the offline words and Retry when there is no answer", async () => {
      vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
        const url = new URL(
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
        );
        if (url.pathname === LIST) {
          throw new TypeError("offline");
        }
        if (url.pathname === ORIGINS_GET) {
          return json(200, { origins: [] });
        }
        throw new Error(`unexpected ${url.pathname}`);
      });
      renderForms();
      expect(await screen.findByText(OFFLINE_TEXT)).toBeTruthy();
      expect(screen.getByRole("button", { name: "Retry" })).toBeTruthy();
    });

    it("shows a load error and Retry asks again", async () => {
      let calls = 0;
      installApi({
        [LIST]: () => {
          calls += 1;
          return calls === 1 ? json(500) : json(200, listBody(fourForms()));
        },
      });
      renderForms();
      expect(await screen.findByText("Forms could not be loaded")).toBeTruthy();
      fireEvent.click(screen.getByRole("button", { name: "Retry" }));
      expect(await screen.findByText("Contact Us")).toBeTruthy();
    });

    it("the empty list says so and offers Install ready-made forms, which installs and reloads", async () => {
      let installed = false;
      const api = installApi({
        [LIST]: () => json(200, listBody(installed ? fourForms() : [])),
        [INSTALL]: () => {
          installed = true;
          return json(200, { created: ["contact", "prayer-mass-request"] });
        },
      });
      renderForms();
      expect(await screen.findByText("No forms yet")).toBeTruthy();
      fireEvent.click(screen.getByRole("button", { name: "Install ready-made forms" }));
      expect(await screen.findByText("Contact Us")).toBeTruthy();
      expect(api.bodies(INSTALL)).toEqual([{ communitySlug: SLUG }]);
      expect(
        screen.getByText("Ready-made forms installed. They are inactive until you switch them on."),
      ).toBeTruthy();
      expect(screen.queryByRole("button", { name: "Install ready-made forms" })).toBeNull();
    });

    it("the row menu installs the ready-made forms too, and a second install says they are already there", async () => {
      const api = installApi({
        [LIST]: () => json(200, listBody(fourForms())),
        [INSTALL]: () => json(200, { created: [] }),
        [ORIGINS_GET]: () => json(200, { origins: [] }),
      });
      renderForms();
      await screen.findByText("Contact Us");
      await chooseItem("Contact Us", "Install ready-made forms");
      expect(await screen.findByText("The ready-made forms are already installed.")).toBeTruthy();
      expect(api.bodies(INSTALL)).toEqual([{ communitySlug: SLUG }]);
    });

    it("pressing Install twice before the first answer sends one request", async () => {
      const slow = deferred<Response>();
      const api = installApi({
        [LIST]: () => json(200, listBody([])),
        [INSTALL]: () => slow.promise,
        [ORIGINS_GET]: () => json(200, { origins: [] }),
      });
      renderForms();
      await screen.findByText("No forms yet");
      const button = screen.getByRole("button", { name: "Install ready-made forms" });
      fireEvent.click(button);
      fireEvent.click(button);
      expect(api.count(INSTALL)).toBe(1);
      await act(async () => {
        slow.resolve(json(200, { created: [] }));
      });
    });

    it("pin 86: the website addresses panel is on the list for a manager and is read once", async () => {
      const api = installApi({
        [LIST]: () => json(200, listBody(fourForms())),
        [ORIGINS_GET]: () => json(200, { origins: ["https://www.example.org"] }),
      });
      renderForms();
      expect(await screen.findByText("https://www.example.org")).toBeTruthy();
      expect(api.count(ORIGINS_GET)).toBe(1);
    });

    it("pin 86: a person without forms.manage sees no install control and no website addresses", async () => {
      const api = installApi({});
      renderForms(noAccess);
      await settle();
      expect(screen.queryByRole("button", { name: "Install ready-made forms" })).toBeNull();
      expect(screen.queryByRole("heading", { name: "Website addresses" })).toBeNull();
      expect(api.count(INSTALL)).toBe(0);
      expect(api.count(ORIGINS_GET)).toBe(0);
    });

    it("an empty result for a filter says so and Clear filters restores the list", async () => {
      const api = installApi({
        [LIST]: (body) =>
          json(200, body.search === "zzz" ? listBody([], { total: 4 }) : listBody(fourForms())),
      });
      renderForms();
      await screen.findByText("Contact Us");
      fireEvent.change(screen.getByLabelText("Search forms"), { target: { value: "zzz" } });
      fireEvent.click(screen.getByRole("button", { name: "Search" }));
      expect(await screen.findByText("No forms match these filters")).toBeTruthy();
      fireEvent.click(screen.getByRole("button", { name: "Clear filters" }));
      expect(await screen.findByText("Contact Us")).toBeTruthy();
      expect(api.bodies(LIST).at(-1)).toEqual({ communitySlug: SLUG });
    });
  });

  describe("search and filter (pin 88)", () => {
    it("pin 88: the search text goes in the request body and never in the address, the title or a message", async () => {
      const api = installApi({ [LIST]: () => json(200, listBody(fourForms())) });
      const { router } = renderForms();
      await screen.findByText("Contact Us");
      const term = "sentinel-search-term";
      fireEvent.change(screen.getByLabelText("Search forms"), { target: { value: term } });
      expect(router.state.location.search).toBe("");
      fireEvent.click(screen.getByRole("button", { name: "Search" }));
      await waitFor(() =>
        expect(api.bodies(LIST).at(-1)).toEqual({ communitySlug: SLUG, search: term }),
      );
      await settle();
      expect(router.state.location.search).toBe("");
      expect(router.state.location.pathname).toBe("/forms");
      expect(window.location.href).not.toContain(term);
      expect(document.title).not.toContain(term);
      expect(
        screen
          .getAllByRole("status")
          .map((n) => n.textContent)
          .join(" "),
      ).not.toContain(term);
    });

    it("the status filter is sent as the status", async () => {
      const api = installApi({ [LIST]: () => json(200, listBody(fourForms())) });
      renderForms();
      await screen.findByText("Contact Us");
      fireEvent.change(screen.getByLabelText("Status"), { target: { value: "inactive" } });
      await waitFor(() =>
        expect(api.bodies(LIST).at(-1)).toEqual({ communitySlug: SLUG, status: "inactive" }),
      );
    });
  });

  describe("the Active switch", () => {
    function withStatus(rows: FormRow[], handler: Handler = () => json(200, DETAIL)) {
      return installApi({
        [LIST]: () => json(200, listBody(rows)),
        [SET_STATUS]: handler,
      });
    }

    it("switches an active form off through the route with its row version and shows Saved", async () => {
      const rows = fourForms();
      const api = withStatus(rows);
      renderForms();
      await screen.findByText("Contact Us");
      fireEvent.click(screen.getByRole("switch", { name: "Active: Contact Us" }));
      await screen.findByText("Saved");
      expect(api.bodies(SET_STATUS)).toEqual([
        {
          communitySlug: SLUG,
          formId: rows[0]!.id,
          action: "deactivate",
          expectedRowVersion: rows[0]!.rowVersion,
        },
      ]);
      await waitFor(() => expect(api.count(LIST)).toBe(2));
    });

    it("switches an inactive form on", async () => {
      const rows = fourForms();
      const api = withStatus(rows);
      renderForms();
      await screen.findByText("Contact Us");
      fireEvent.click(screen.getByRole("switch", { name: "Active: Prayer Request" }));
      await screen.findByText("Saved");
      expect(api.bodies(SET_STATUS)[0]).toMatchObject({ action: "activate", formId: rows[1]!.id });
    });

    it("a stale answer shows the stale words and reloads, and no Saved appears", async () => {
      const api = withStatus(fourForms(), () => json(409, { error: "stale" }));
      renderForms();
      await screen.findByText("Contact Us");
      fireEvent.click(screen.getByRole("switch", { name: "Active: Contact Us" }));
      expect(await screen.findByText(STALE_TEXT)).toBeTruthy();
      expect(screen.queryByText("Saved")).toBeNull();
      await waitFor(() => expect(api.count(LIST)).toBe(2));
    });

    it("the switch is disabled while its request is open", async () => {
      const gate = deferred<Response>();
      withStatus(fourForms(), () => gate.promise);
      renderForms();
      await screen.findByText("Contact Us");
      const sw = screen.getByRole("switch", { name: "Active: Contact Us" }) as HTMLInputElement;
      fireEvent.click(sw);
      await waitFor(() => expect(sw.disabled).toBe(true));
      await act(async () => {
        gate.resolve(json(200, DETAIL));
      });
      await screen.findByText("Saved");
    });
  });

  describe("Archive, Restore, Duplicate and Delete", () => {
    it("Archive sends the archive action with the row version", async () => {
      const rows = fourForms();
      const api = installApi({
        [LIST]: () => json(200, listBody(rows)),
        [SET_STATUS]: () => json(200, DETAIL),
      });
      renderForms();
      await screen.findByText("Contact Us");
      await chooseItem("Contact Us", "Archive");
      await screen.findByText("Form archived.");
      expect(api.bodies(SET_STATUS)[0]).toMatchObject({
        action: "archive",
        expectedRowVersion: rows[0]!.rowVersion,
      });
    });

    it("Restore sends the restore action", async () => {
      const rows = fourForms();
      const api = installApi({
        [LIST]: () => json(200, listBody(rows)),
        [SET_STATUS]: () => json(200, DETAIL),
      });
      renderForms();
      await screen.findByText("Contact Us");
      await chooseItem("Old Survey", "Restore");
      await screen.findByText("Form restored.");
      expect(api.bodies(SET_STATUS)[0]).toMatchObject({ action: "restore" });
    });

    it("Duplicate asks first, then calls the route and says so", async () => {
      const rows = fourForms();
      const api = installApi({
        [LIST]: () => json(200, listBody(rows)),
        [DUPLICATE]: () => json(200, { id: rows[0]!.id }),
      });
      renderForms();
      await screen.findByText("Contact Us");
      await chooseItem("Contact Us", "Duplicate");
      const dialog = await screen.findByRole("dialog");
      expect(api.count(DUPLICATE)).toBe(0);
      fireEvent.click(within(dialog).getByRole("button", { name: "Duplicate" }));
      await screen.findByText("Form duplicated.");
      expect(api.bodies(DUPLICATE)).toEqual([{ communitySlug: SLUG, formId: rows[0]!.id }]);
    });

    it("pin 86: the delete dialog names the number of submissions that go with the form", async () => {
      const rows = fourForms();
      const api = installApi({
        [LIST]: () => json(200, listBody(rows)),
        [DELETE]: () => json(200, { submissionsDeleted: 4 }),
      });
      renderForms();
      await screen.findByText("Contact Us");
      await chooseItem("Contact Us", "Delete");
      const dialog = await screen.findByRole("dialog");
      expect(dialog.textContent).toContain("4 submissions");
      fireEvent.click(within(dialog).getByRole("button", { name: "Delete" }));
      await screen.findByText("Form deleted.");
      expect(api.bodies(DELETE)).toEqual([{ communitySlug: SLUG, formId: rows[0]!.id }]);
    });

    it("the delete dialog says when there are no submissions and uses the singular for one", async () => {
      const rows = [
        makeForm({ title: "Empty Form", submissionCount: 0 }),
        makeForm({ title: "Single Form", submissionCount: 1 }),
      ];
      installApi({ [LIST]: () => json(200, listBody(rows)) });
      renderForms();
      await screen.findByText("Empty Form");
      await chooseItem("Empty Form", "Delete");
      expect((await screen.findByRole("dialog")).textContent).toContain("no submissions");
      fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      await chooseItem("Single Form", "Delete");
      expect((await screen.findByRole("dialog")).textContent).toContain("1 submission ");
    });

    it("Cancel on the delete dialog sends nothing", async () => {
      const api = installApi({ [LIST]: () => json(200, listBody(fourForms())) });
      renderForms();
      await screen.findByText("Contact Us");
      await chooseItem("Contact Us", "Delete");
      fireEvent.click(await screen.findByRole("button", { name: "Cancel" }));
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      expect(api.count(DELETE)).toBe(0);
    });

    it("a failed delete keeps the dialog open with the words", async () => {
      installApi({
        [LIST]: () => json(200, listBody(fourForms())),
        [DELETE]: () => json(403),
      });
      renderForms();
      await screen.findByText("Contact Us");
      await chooseItem("Contact Us", "Delete");
      const dialog = await screen.findByRole("dialog");
      fireEvent.click(within(dialog).getByRole("button", { name: "Delete" }));
      expect(
        await within(dialog).findByText("You do not have permission to do that."),
      ).toBeTruthy();
    });
  });

  describe("stale responses", () => {
    it("a list answer that was overtaken by a community change is dropped", async () => {
      const gate = deferred<Response>();
      let first = true;
      installApi({
        [LIST]: (body) => {
          if (first && body.communitySlug === SLUG) {
            first = false;
            return gate.promise;
          }
          return perCommunity(fourForms())(body);
        },
      });
      renderForms();
      await communitiesLoaded();
      chooseCommunity(OTHER_SLUG);
      await screen.findByText("Other Parish Form");
      await act(async () => {
        gate.resolve(json(200, listBody(fourForms())));
      });
      await settle();
      expect(screen.queryByText("Contact Us")).toBeNull();
      expect(screen.getByText("Other Parish Form")).toBeTruthy();
    });

    it("a switch answer that was overtaken by a community change shows nothing", async () => {
      const gate = deferred<Response>();
      installApi({
        [LIST]: perCommunity(fourForms()),
        [SET_STATUS]: () => gate.promise,
      });
      renderForms();
      await screen.findByText("Contact Us");
      fireEvent.click(screen.getByRole("switch", { name: "Active: Contact Us" }));
      chooseCommunity(OTHER_SLUG);
      await screen.findByText("Other Parish Form");
      await act(async () => {
        gate.resolve(json(200, DETAIL));
      });
      await settle();
      expect(screen.queryByText("Saved")).toBeNull();
    });
  });

  describe("rendering", () => {
    it("sends one list request in the first render", async () => {
      const { api } = await loaded();
      await settle();
      expect(api.count(LIST)).toBe(1);
    });

    it("pin 86: axe finds nothing on the list, with the row menu open and in the dark theme", async () => {
      const { container } = await loaded();
      const closed = await axe.run(container);
      expect(closed.violations).toEqual([]);
      fireEvent.click(actions("Contact Us"));
      await screen.findAllByRole("menuitem");
      const pageRules = { rules: { region: { enabled: false } } };
      const open = await axe.run(document.body, pageRules);
      expect(open.violations).toEqual([]);
      document.documentElement.dataset.theme = "dark";
      const dark = await axe.run(document.body, pageRules);
      expect(dark.violations).toEqual([]);
    }, 20_000);

    it("pin 86: axe finds nothing on the empty list, the upgrade prompt and the no-access page", async () => {
      installApi({ [LIST]: () => json(200, listBody([])) });
      const { container } = renderForms();
      await screen.findByText("No forms yet");
      expect((await axe.run(container)).violations).toEqual([]);
      cleanup();
      installApi({});
      const unentitled = renderForms(unentitledManager);
      await communitiesLoaded();
      expect((await axe.run(unentitled.container)).violations).toEqual([]);
      cleanup();
      installApi({});
      const denied = renderForms(noAccess);
      await communitiesLoaded();
      expect((await axe.run(denied.container)).violations).toEqual([]);
    });

    it.each(["Duplicate", "Delete"])(
      "pin 86: axe finds nothing on the %s confirmation",
      async (item) => {
        await loaded();
        await chooseItem("Contact Us", item);
        const dialog = await screen.findByRole("dialog");
        const result = await axe.run(dialog, { rules: { region: { enabled: false } } });
        expect(result.violations).toEqual([]);
      },
    );

    it("every row menu button has its own accessible name", async () => {
      await loaded();
      expect(screen.getAllByRole("button", { name: /^Actions for \S/ })).toHaveLength(4);
    });

    it("pin 88: has no analytics SDK, no raw HTML and no address-bar state in its source", () => {
      for (const file of ["forms.tsx", "forms-api.ts"]) {
        const text = fs.readFileSync(path.resolve(__dirname, file), "utf-8");
        expect(text).not.toMatch(
          /analytics|gtag|segment|posthog|mixpanel|useSearchParams|useParams|navigate\(|location\.(search|hash)/i,
        );
        expect(text).not.toContain("dangerouslySetInnerHTML");
      }
    });
  });
});
