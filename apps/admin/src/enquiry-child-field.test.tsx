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

  it("FU-78 a child's file opens in a new tab with its opener cleared, after a second fresh check", async () => {
    const child = makeChildRow();
    let views = 0;
    let opens = 0;
    const tab = tabStub();
    const opened = openTab(tab);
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
      expect(tab.location.href).toBe(FILE_LINK);
    });
    expect(opened).toHaveBeenCalledWith("", "_blank");
    expect(tab.opener).toBeNull();
    expect(api.count(CHILD_OPEN)).toBe(2);
    expect(api.bodies(CHILD_OPEN)[1]).toEqual({
      communitySlug: "parish-test",
      submissionId: child.id,
      fieldKey: FILE_KEY,
    });
    expect(container.textContent).not.toContain(FILE_LINK);
  });
});

describe("A child's download: the new tab, the messages and the retry (Task 22 fix)", () => {
  beforeEach(() => {
    sessionStorage.clear();
  });
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  const FILE_KEY = "00000000-0000-4000-8000-0000000000c5";
  const FILE_NAME = "Sentinel Scan.pdf";
  const FILE_VALUE = { name: FILE_NAME, type: "application/pdf", size: 20480 };
  const FILE_LINK = "https://files.example.org/signed/sentinel-child-link";
  const BLOCKED = "Your browser blocked the new tab. Allow pop-ups for this site and try again.";
  const RECOVERY =
    "Sign in again with your authenticator app or passkey to view children's details";
  const GONE = "This file is no longer available.";
  const GENERIC = "Something went wrong. Try again.";

  /** A child with one file question, whose View is answered with the file; the download answers as given. */
  async function viewedFile(child: EnquiryRow, download: Handler) {
    const api = install(child, () => json(200, { value: FILE_VALUE }), {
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
      [CHILD_OPEN]: download,
    });
    await openChild(child);
    fireEvent.click(await screen.findByRole("button", { name: "View Birth certificate" }));
    await screen.findByText(`${FILE_NAME} (PDF, 20 KB)`);
    return api;
  }

  function download(): void {
    fireEvent.click(screen.getByRole("button", { name: "Download Birth certificate" }));
  }

  it("the new tab opens in the click with its opener cleared, and the link is sent there", async () => {
    const child = makeChildRow();
    const tab = tabStub();
    const opened = openTab(tab);
    const pending = pendingLink();
    const api = await viewedFile(child, () => pending.response);
    download();
    expect(opened).toHaveBeenCalledTimes(1);
    expect(opened).toHaveBeenCalledWith("", "_blank");
    expect(tab.opener).toBeNull();
    await act(async () => {
      pending.respond(json(200, { url: FILE_LINK, disposition: "attachment", expires_in: 60 }));
    });
    await waitFor(() => {
      expect(tab.location.href).toBe(FILE_LINK);
    });
    expect(tab.close).not.toHaveBeenCalled();
    expect(api.count(CHILD_OPEN)).toBe(1);
  });

  it("when the browser blocks the new tab, says so and asks for no link", async () => {
    const child = makeChildRow();
    openTab(null);
    const api = await viewedFile(child, () => json(200, { url: FILE_LINK }));
    download();
    await waitFor(() => {
      expect(screen.queryByText(BLOCKED)).not.toBeNull();
    });
    expect(api.count(CHILD_OPEN)).toBe(0);
  });

  it.each([
    ["a 404", () => json(404, {}), GONE],
    ["a 500", () => json(500, {}), GENERIC],
    ["a recovery session", () => json(403, { code: "recovery_session" }), RECOVERY],
  ])(
    "a download refused with %s closes the new tab and shows its message, with no link",
    async (_label, answer, message) => {
      const child = makeChildRow();
      const tab = tabStub();
      openTab(tab);
      await viewedFile(child, answer);
      download();
      await waitFor(() => {
        expect(tab.close).toHaveBeenCalledTimes(1);
      });
      await waitFor(() => {
        expect(screen.queryByText(message)).not.toBeNull();
      });
      expect(tab.location.href).toBe("");
    },
  );

  it("a second fresh_required after a passed check says the message and does not ask again", async () => {
    const child = makeChildRow();
    const tab = tabStub();
    openTab(tab);
    const api = await viewedFile(child, () => json(403, { code: "fresh_required" }));
    download();
    await confirmWithCode();
    await waitFor(() => {
      expect(api.count(CHILD_OPEN)).toBe(2);
      expect(screen.queryByRole("heading", { name: "Confirm it's you" })).toBeNull();
      expect(screen.queryByText(GENERIC)).not.toBeNull();
    });
    expect(tab.location.href).toBe("");
  });

  it("leaving the enquiry while a download waits closes the new tab and navigates nothing", async () => {
    const child = makeChildRow();
    const tab = tabStub();
    openTab(tab);
    const pending = pendingLink();
    await viewedFile(child, () => pending.response);
    download();
    fireEvent.click(screen.getByRole("button", { name: "Back to enquiries" }));
    await screen.findByText(child.reference);
    await act(async () => {
      pending.respond(json(200, { url: FILE_LINK, disposition: "attachment", expires_in: 60 }));
    });
    await waitFor(() => {
      expect(tab.close).toHaveBeenCalledTimes(1);
    });
    expect(tab.location.href).toBe("");
  });
});
