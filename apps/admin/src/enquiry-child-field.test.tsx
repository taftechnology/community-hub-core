import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import axe from "axe-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { EnquiryRow } from "./enquiries-api";
import {
  accessFor,
  CHILD_OPEN,
  CHILD_VIEW,
  cleanup,
  communityAdmin,
  detailOf,
  FRESH,
  GET,
  type Handler,
  installApi,
  json,
  LIST,
  listBody,
  makeChildRow,
  reader,
  renderEnquiries,
  SECOND_FACTOR,
  SUMMARY,
  summaryBody,
} from "./test-support/enquiries-harness";

const NAME_KEY = "00000000-0000-4000-8000-0000000000c1";
const AGE_KEY = "00000000-0000-4000-8000-0000000000c2";
const VALUE = "Sentinel Child Alpha";

async function settle(): Promise<void> {
  await act(async () => {});
  await act(async () => {});
}

function install(child: EnquiryRow, view: Handler, extra: Record<string, Handler> = {}) {
  return installApi({
    [LIST]: () => json(200, listBody([child])),
    [SUMMARY]: () => json(200, summaryBody()),
    [GET]: () =>
      json(
        200,
        detailOf(child, {
          view: {
            kind: "child",
            fields: [
              { key: NAME_KEY, type: "name", label: "Child's name" },
              { key: AGE_KEY, type: "text", label: "School year" },
            ],
          },
        }),
      ),
    [CHILD_VIEW]: view,
    [SECOND_FACTOR]: () => json(200, { totp: { id: "t" }, passkeys: [] }),
    [FRESH]: () => new Response(null, { status: 204 }),
    ...extra,
  });
}

async function openChild(child: EnquiryRow, access = communityAdmin) {
  const view = renderEnquiries(access);
  await screen.findByText(child.reference);
  fireEvent.click(screen.getByRole("button", { name: child.reference }));
  await screen.findByRole("button", { name: "Back to enquiries" });
  return view;
}

async function confirmWithCode(): Promise<void> {
  await screen.findByRole("heading", { name: "Confirm it's you" });
  fireEvent.change(await screen.findByLabelText("Authenticator code"), {
    target: { value: "123456" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Confirm" }));
}

describe("A child's field in an enquiry", () => {
  beforeEach(() => {
    sessionStorage.clear();
  });
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    delete document.documentElement.dataset.theme;
  });

  describe("who sees the View control (pin 89)", () => {
    it("a Community Admin sees one View control for each question", async () => {
      const child = makeChildRow();
      install(child, () => json(200, { value: VALUE }));
      await openChild(child);
      await screen.findByText("Child's name");
      expect(screen.getByRole("button", { name: "View Child's name" })).toBeTruthy();
      expect(screen.getByRole("button", { name: "View School year" })).toBeTruthy();
    });

    it("pin 89: a person who holds enquiries.view alone sees no View control and no label", async () => {
      const child = makeChildRow();
      const api = install(child, () => json(200, { value: VALUE }));
      await openChild(child, reader);
      await screen.findByText(/held securely/);
      expect(screen.queryByRole("button", { name: /^View / })).toBeNull();
      expect(screen.queryByText("Child's name")).toBeNull();
      expect(api.count(CHILD_VIEW)).toBe(0);
    });

    it("pin 89: an organisation admin who is not a Community Admin here sees no View control", async () => {
      const child = makeChildRow();
      const orgAdmin = {
        ...accessFor({ view: true, export: true }),
        roles: { communityAdmin: false, orgOwner: true, orgAdmin: true },
      };
      install(child, () => json(200, { value: VALUE }));
      await openChild(child, orgAdmin);
      await screen.findByText(/held securely/);
      expect(screen.queryByRole("button", { name: /^View / })).toBeNull();
    });
  });

  describe("each View asks for a fresh check (pin 89)", () => {
    it("asks for the fresh check, shows one value after it, and asks again for the next field", async () => {
      const child = makeChildRow();
      let needFresh = true;
      const api = install(child, (body) => {
        if (needFresh) {
          needFresh = false;
          return json(403, { code: "fresh_required" });
        }
        needFresh = true;
        return json(200, {
          value: body.fieldKey === NAME_KEY ? { first: "Sentinel", last: "Child" } : "Year 5",
        });
      });
      await openChild(child);
      fireEvent.click(await screen.findByRole("button", { name: "View Child's name" }));
      await confirmWithCode();
      await screen.findByText("Sentinel Child");
      expect(api.count(CHILD_VIEW)).toBe(2);
      expect(api.bodies(CHILD_VIEW)[1]).toEqual({
        communitySlug: "parish-test",
        submissionId: child.id,
        fieldKey: NAME_KEY,
      });
      expect(screen.getByRole("button", { name: "Hide Child's name" })).toBeTruthy();

      // The next field asks again, and showing it hides the first.
      fireEvent.click(screen.getByRole("button", { name: "View School year" }));
      await confirmWithCode();
      await screen.findByText("Year 5");
      expect(screen.queryByText("Sentinel Child")).toBeNull();
      expect(api.count(FRESH)).toBe(2);
    });

    it("a wrong code is said and the value stays hidden; Cancel closes the panel and returns focus", async () => {
      const child = makeChildRow();
      install(child, () => json(403, { code: "fresh_required" }), {
        [FRESH]: () => json(401, {}),
      });
      await openChild(child);
      const button = await screen.findByRole("button", { name: "View Child's name" });
      fireEvent.click(button);
      await confirmWithCode();
      await screen.findByRole("alert");
      expect(screen.queryByText(VALUE)).toBeNull();
      fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
      await settle();
      expect(screen.queryByRole("heading", { name: "Confirm it's you" })).toBeNull();
      expect(document.activeElement).toBe(button);
    });

    it("a recovery session is told to sign in again", async () => {
      const child = makeChildRow();
      install(child, () => json(403, { code: "recovery_session" }));
      await openChild(child);
      fireEvent.click(await screen.findByRole("button", { name: "View Child's name" }));
      await screen.findByText(/Sign in again with your authenticator app or passkey/);
    });

    it("a field that is gone says Not found", async () => {
      const child = makeChildRow();
      install(child, () => json(404, {}));
      await openChild(child);
      fireEvent.click(await screen.findByRole("button", { name: "View Child's name" }));
      await screen.findByText("Not found");
    });

    it("a Community Admin who lost the role is told they are not allowed", async () => {
      const child = makeChildRow();
      install(child, () => json(403, {}));
      await openChild(child);
      fireEvent.click(await screen.findByRole("button", { name: "View Child's name" }));
      await screen.findByText("Not allowed");
    });

    it("a question with no answer reads Not recorded", async () => {
      const child = makeChildRow();
      install(child, () => json(200, { value: null }));
      await openChild(child);
      fireEvent.click(await screen.findByRole("button", { name: "View Child's name" }));
      await screen.findByText("Not recorded");
    });
  });

  describe("the value is never kept", () => {
    it("Hide removes it, and the next View is a new request", async () => {
      const child = makeChildRow();
      const api = install(child, () => json(200, { value: VALUE }));
      await openChild(child);
      fireEvent.click(await screen.findByRole("button", { name: "View Child's name" }));
      await screen.findByText(VALUE);
      fireEvent.click(screen.getByRole("button", { name: "Hide Child's name" }));
      expect(screen.queryByText(VALUE)).toBeNull();
      fireEvent.click(screen.getByRole("button", { name: "View Child's name" }));
      await screen.findByText(VALUE);
      expect(api.count(CHILD_VIEW)).toBe(2);
    });

    it("pin 89: leaving the enquiry clears it, and coming back asks the service again", async () => {
      const child = makeChildRow();
      const api = install(child, () => json(200, { value: VALUE }));
      const { container } = await openChild(child);
      fireEvent.click(await screen.findByRole("button", { name: "View Child's name" }));
      await screen.findByText(VALUE);
      fireEvent.click(screen.getByRole("button", { name: "Back to enquiries" }));
      await screen.findByText(child.reference);
      expect(container.textContent).not.toContain(VALUE);
      fireEvent.click(screen.getByRole("button", { name: child.reference }));
      await screen.findByText("Child's name");
      expect(container.textContent).not.toContain(VALUE);
      expect(screen.getByRole("button", { name: "View Child's name" })).toBeTruthy();
      expect(api.count(CHILD_VIEW)).toBe(1);
    });

    it("the value is not in the address, the page title, storage or the console", async () => {
      const child = makeChildRow();
      install(child, () => json(200, { value: VALUE }));
      const log = vi.spyOn(console, "log");
      const error = vi.spyOn(console, "error");
      const before = document.title;
      const { router } = await openChild(child);
      fireEvent.click(await screen.findByRole("button", { name: "View Child's name" }));
      await screen.findByText(VALUE);
      expect(router.state.location.pathname).toBe("/enquiries");
      expect(router.state.location.search).toBe("");
      expect(router.state.location.hash).toBe("");
      expect(document.title).toBe(before);
      expect(JSON.stringify({ ...sessionStorage })).not.toContain(VALUE);
      expect(JSON.stringify({ ...localStorage })).not.toContain(VALUE);
      expect(JSON.stringify(log.mock.calls)).not.toContain(VALUE);
      expect(JSON.stringify(error.mock.calls)).not.toContain(VALUE);
    });

    it("the View is sent with no-store and no value is in the list or the detail", async () => {
      const child = makeChildRow();
      install(child, () => json(200, { value: VALUE }));
      const sent: { url: string; cache: RequestCache | undefined }[] = [];
      const original = globalThis.fetch;
      vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) => {
        sent.push({ url: String(input), cache: init?.cache });
        return original(input, init);
      });
      const { container } = await openChild(child);
      await screen.findByText("Child's name");
      expect(container.textContent).not.toContain(VALUE);
      fireEvent.click(screen.getByRole("button", { name: "View Child's name" }));
      await screen.findByText(VALUE);
      const view = sent.filter((call) => call.url.endsWith(CHILD_VIEW));
      expect(view).toHaveLength(1);
      expect(view[0]?.cache).toBe("no-store");
    });
  });

  it("axe finds nothing with the fresh-check panel open, with a value shown, and in the dark theme", async () => {
    const child = makeChildRow();
    let first = true;
    install(child, () => {
      if (first) {
        first = false;
        return json(403, { code: "fresh_required" });
      }
      return json(200, { value: VALUE });
    });
    const { container } = await openChild(child);
    fireEvent.click(await screen.findByRole("button", { name: "View Child's name" }));
    await screen.findByRole("heading", { name: "Confirm it's you" });
    await screen.findByLabelText("Authenticator code");
    expect((await axe.run(container)).violations).toEqual([]);
    fireEvent.change(screen.getByLabelText("Authenticator code"), { target: { value: "123456" } });
    fireEvent.click(screen.getByRole("button", { name: "Confirm" }));
    await screen.findByText(VALUE);
    expect((await axe.run(container)).violations).toEqual([]);
    document.documentElement.dataset.theme = "dark";
    expect((await axe.run(container)).violations).toEqual([]);
    expect(within(container).getByText(VALUE)).toBeTruthy();
  });
});

describe("A child's file in an enquiry (Task 22)", () => {
  beforeEach(() => {
    sessionStorage.clear();
  });
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    delete document.documentElement.dataset.theme;
  });

  const FILE_KEY = "00000000-0000-4000-8000-0000000000c3";
  const FILE_NAME = "Sentinel Scan.pdf";
  const FILE_VALUE = { name: FILE_NAME, type: "application/pdf", size: 20480 };
  const FILE_LINK = "https://files.example.org/signed/sentinel-link-token";

  function fileDetail(child: EnquiryRow) {
    return {
      [GET]: () =>
        json(
          200,
          detailOf(child, {
            view: {
              kind: "child",
              fields: [{ key: FILE_KEY, type: "file", label: "Birth certificate" }],
            },
          }),
        ),
    };
  }

  it("FU-78 a child's file is not requested or named until its View is pressed", async () => {
    const child = makeChildRow();
    const api = install(child, () => json(200, { value: FILE_VALUE }), fileDetail(child));
    const { container } = await openChild(child);
    await screen.findByText("Birth certificate");
    expect(api.count(CHILD_VIEW)).toBe(0);
    expect(container.textContent).not.toContain(FILE_NAME);
    expect(screen.getByText("Hidden")).toBeTruthy();
  });

  it("a child's file shows its name, type and size after the View's fresh check", async () => {
    const child = makeChildRow();
    let views = 0;
    install(
      child,
      () => {
        views += 1;
        return views === 1
          ? json(403, { code: "fresh_required" })
          : json(200, { value: FILE_VALUE });
      },
      fileDetail(child),
    );
    await openChild(child);
    fireEvent.click(await screen.findByRole("button", { name: "View Birth certificate" }));
    await confirmWithCode();
    await screen.findByText(`${FILE_NAME} (PDF, 20 KB)`);
  });

  it("FU-78 a child's file is offered as Download, never Open", async () => {
    const child = makeChildRow();
    install(child, () => json(200, { value: FILE_VALUE }), fileDetail(child));
    await openChild(child);
    fireEvent.click(await screen.findByRole("button", { name: "View Birth certificate" }));
    await screen.findByText(`${FILE_NAME} (PDF, 20 KB)`);
    expect(screen.getByRole("button", { name: "Download Birth certificate" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Open Birth certificate" })).toBeNull();
  });

  it("FU-78 a child's file opens in a new tab with noopener, after a second fresh check", async () => {
    const child = makeChildRow();
    let views = 0;
    let opens = 0;
    const opened = vi.spyOn(window, "open").mockReturnValue(null);
    const api = install(
      child,
      () => {
        views += 1;
        return views === 1
          ? json(403, { code: "fresh_required" })
          : json(200, { value: FILE_VALUE });
      },
      {
        ...fileDetail(child),
        [CHILD_OPEN]: () => {
          opens += 1;
          return opens === 1
            ? json(403, { code: "fresh_required" })
            : json(200, { url: FILE_LINK, disposition: "attachment", expires_in: 60 });
        },
      },
    );
    const { container } = await openChild(child);
    fireEvent.click(await screen.findByRole("button", { name: "View Birth certificate" }));
    await confirmWithCode();
    await screen.findByText(`${FILE_NAME} (PDF, 20 KB)`);

    fireEvent.click(screen.getByRole("button", { name: "Download Birth certificate" }));
    await confirmWithCode();
    await waitFor(() => {
      expect(opened).toHaveBeenCalledWith(FILE_LINK, "_blank", "noopener");
    });
    expect(api.count(CHILD_OPEN)).toBe(2);
    expect(api.bodies(CHILD_OPEN)[1]).toEqual({
      communitySlug: "parish-test",
      submissionId: child.id,
      fieldKey: FILE_KEY,
    });
    expect(container.textContent).not.toContain(FILE_LINK);
  });
});
