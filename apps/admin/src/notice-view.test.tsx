import "./test-support/prosemirror-dom";

import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import axe from "axe-core";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { NoticeView } from "./notice-view";
import type { NoticeDetail } from "./notices-api";
import { chooseCommunity } from "./test-support/communities-list";
import {
  APPROVE,
  both,
  browserZone,
  cleanup,
  deferred,
  DELETE,
  detailOf,
  DUPLICATE,
  type Handler,
  installApi,
  json,
  LIST,
  listBody,
  makeNotice,
  OTHER_SLUG,
  PIN,
  REJECT,
  renderNotices,
  SLUG,
  UNPIN,
  VIEW,
} from "./test-support/notices-harness";

const GET = "/v1/engagement/notices/get";

const STALE_TEXT = "This notice was changed by someone else. Reload to see the latest.";
const DELETE_TEXT =
  /^Are you sure you want to delete this notice\? It is hidden now and can be restored until \d{1,2} \w+ \d{4}\. Then it is deleted for good\.$/;

const APPROVED_AT = "2026-01-05T06:00:00.000Z";
const CREATED_AT = "2026-01-02T06:00:00.000Z";

interface Who {
  manage?: boolean;
  approve?: boolean;
}

const MANAGE: Who = { manage: true };
const APPROVE_ONLY: Who = { approve: true };
const BOTH: Who = { manage: true, approve: true };

/** "5 Jan 2026" for an instant, in the zone the screen uses. Built from a fixed instant. */
function dateIn(iso: string): string {
  return new Intl.DateTimeFormat("en-AU", {
    day: "numeric",
    month: "short",
    year: "numeric",
    timeZone: browserZone(),
  }).format(new Date(iso));
}

function notice(over: Partial<NoticeDetail> = {}): NoticeDetail {
  const { html, link, approvedAt, rejectReason, ...rest } = over;
  const row = makeNotice({
    title: "Fete Update",
    category: "event",
    priority: "high",
    status: "live",
    approvalStatus: "approved",
    pinned: false,
    publishDate: "2026-01-05",
    expiryDate: "2026-03-14",
    views: 12,
    createdAt: CREATED_AT,
    ...rest,
  });
  return {
    ...detailOf(row, {
      html: html ?? "<p>The fete moves to the hall.</p>",
      link: link === undefined ? null : link,
    }),
    approvedAt:
      approvedAt === undefined
        ? row.approvalStatus === "approved"
          ? APPROVED_AT
          : null
        : approvedAt,
    rejectReason: rejectReason === undefined ? null : rejectReason,
  };
}

function pending(over: Partial<NoticeDetail> = {}): NoticeDetail {
  return notice({ approvalStatus: "pending", status: "pending", ...over });
}

function rejected(over: Partial<NoticeDetail> = {}): NoticeDetail {
  return notice({ approvalStatus: "rejected", status: "rejected", ...over });
}

function renderView(
  shown: NoticeDetail,
  who: Who,
  over: Partial<Parameters<typeof NoticeView>[0]> = {},
): Parameters<typeof NoticeView>[0] {
  const props: Parameters<typeof NoticeView>[0] = {
    communitySlug: SLUG,
    notice: shown,
    canManage: who.manage === true,
    canApprove: who.approve === true,
    onBack: vi.fn(),
    onEdit: vi.fn(),
    onOpen: vi.fn(),
    onDeleted: vi.fn(),
    ...over,
  };
  render(<NoticeView {...props} />);
  return props;
}

async function settle(): Promise<void> {
  await act(async () => {});
  await act(async () => {});
}

function dd(term: string): string {
  const dt = screen.getByText(term, { selector: "dt" });
  return dt.nextElementSibling?.textContent ?? "";
}

function button(name: string): HTMLButtonElement {
  return screen.getByRole("button", { name }) as HTMLButtonElement;
}

function has(name: string): boolean {
  return screen.queryByRole("button", { name }) !== null;
}

describe("Notice detail page", () => {
  beforeEach(() => {
    sessionStorage.clear();
    sessionStorage.setItem("community-hub.access-token", "test-token");
  });
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  describe("what it shows", () => {
    it("pin 99: shows every field, including Views", () => {
      renderView(
        notice({
          link: "https://example.org/fete",
          pinned: true,
          views: 12,
          author: "Ada Example",
        }),
        BOTH,
      );
      expect(screen.getByRole("heading", { name: "Fete Update" })).toBeTruthy();
      expect(dd("Status")).toBe("Live");
      expect(dd("Category")).toBe("Event");
      expect(dd("Priority")).toBe("High");
      expect(dd("Publish date")).toBe("5 Jan 2026");
      expect(dd("Expiry date")).toBe("14 Mar 2026");
      expect(dd("Pinned")).toBe("Yes");
      expect(dd("Active")).toBe("Yes");
      expect(dd("Views")).toBe("12");
      expect(dd("Author")).toBe("Ada Example");
      expect(dd("Created")).toContain(dateIn(CREATED_AT));
      expect(dd("Approved")).toContain(dateIn(APPROVED_AT));
      expect(screen.getByText("The fete moves to the hall.")).toBeTruthy();
    });

    it("shows No expiry, Not pinned and an inactive notice", () => {
      renderView(
        notice({ expiryDate: null, pinned: false, isActive: false, status: "inactive" }),
        BOTH,
      );
      expect(dd("Expiry date")).toBe("No expiry");
      expect(dd("Pinned")).toBe("No");
      expect(dd("Active")).toBe("No");
      expect(dd("Status")).toBe("Inactive");
    });

    it("shows Not approved for a notice that has not been approved", () => {
      renderView(pending(), BOTH);
      expect(dd("Approved")).toBe("Not approved");
      expect(dd("Status")).toBe("Pending");
    });

    it("pin 89: the link opens in a new tab and keeps rel noopener noreferrer", () => {
      renderView(notice({ link: "https://example.org/fete" }), BOTH);
      const link = screen.getByRole("link", { name: "Related link" });
      expect(link.getAttribute("href")).toBe("https://example.org/fete");
      expect(link.getAttribute("target")).toBe("_blank");
      expect(link.getAttribute("rel")).toBe("noopener noreferrer");
    });

    it("shows no link when the notice has none, and never makes one from an address that is not https", () => {
      renderView(notice({ link: null }), BOTH);
      expect(screen.queryByRole("link")).toBeNull();
      cleanup();
      renderView(notice({ link: "javascript:alert(1)" }), BOTH);
      expect(screen.queryByRole("link")).toBeNull();
      expect(document.querySelector("a[href^='javascript']")).toBeNull();
    });

    it("pin 89: a hostile description renders no live element and no event attribute", () => {
      delete (window as unknown as { hacked?: number }).hacked;
      const { container } = render(
        <NoticeView
          communitySlug={SLUG}
          notice={notice({
            html:
              '<p>Hello</p><img src=x onerror="window.hacked=1"><script>window.hacked = 2</script>' +
              '<a href="javascript:alert(1)" onclick="window.hacked=3">click me</a>' +
              '<iframe src="https://example.org/"></iframe>' +
              '<p style="color:red" onmouseover="window.hacked=4">styled</p>',
          })}
          canManage
          canApprove
          onBack={vi.fn()}
          onEdit={vi.fn()}
          onOpen={vi.fn()}
          onDeleted={vi.fn()}
        />,
      );
      const body = container.querySelector("[data-slot=notice-description]");
      expect(body).not.toBeNull();
      expect(body!.querySelector("img, script, iframe, a, object, embed, svg, style")).toBeNull();
      for (const element of Array.from(body!.querySelectorAll("*"))) {
        for (const attribute of Array.from(element.attributes)) {
          expect(attribute.name.startsWith("on")).toBe(false);
          expect(attribute.name).not.toBe("style");
          expect(attribute.name).not.toBe("href");
          expect(attribute.name).not.toBe("src");
        }
      }
      expect(within(body as HTMLElement).getByText("Hello")).toBeTruthy();
      expect(within(body as HTMLElement).getByText("click me")).toBeTruthy();
      expect(within(body as HTMLElement).getByText("styled")).toBeTruthy();
      expect(screen.queryByText(/window\.hacked/)).toBeNull();
      expect((window as unknown as { hacked?: number }).hacked).toBeUndefined();
    });

    it("the allowed formatting is drawn as elements, with headings under the Description heading", () => {
      renderView(
        notice({
          html:
            "<h1>One</h1><h2>Two</h2><p><strong>bold</strong> and <em>italic</em><br>next</p>" +
            "<ul><li>a</li><li>b</li></ul><ol><li>c</li></ol>",
        }),
        BOTH,
      );
      const body = document.querySelector("[data-slot=notice-description]") as HTMLElement;
      expect(body.querySelectorAll("strong")).toHaveLength(1);
      expect(body.querySelectorAll("em")).toHaveLength(1);
      expect(body.querySelectorAll("br")).toHaveLength(1);
      expect(body.querySelectorAll("ul > li")).toHaveLength(2);
      expect(body.querySelectorAll("ol > li")).toHaveLength(1);
      expect(within(body).getByRole("heading", { name: "One", level: 4 })).toBeTruthy();
      expect(within(body).getByRole("heading", { name: "Two", level: 4 })).toBeTruthy();
      expect(body.querySelector("h1, h2")).toBeNull();
    });

    it("pin 77: Back to notices calls onBack", () => {
      const props = renderView(notice(), BOTH);
      fireEvent.click(button("Back to notices"));
      expect(props.onBack).toHaveBeenCalledTimes(1);
    });

    it("shows the message it was opened with in a status region", () => {
      renderView(notice(), BOTH, { message: "Notice duplicated" });
      expect(screen.getByText("Notice duplicated").closest("[role=status]")).not.toBeNull();
    });
  });

  describe("the approval panel", () => {
    it("Pending, for an approver: the waiting text with Approve notice and Reject notice", () => {
      renderView(pending(), APPROVE_ONLY);
      expect(screen.getByText("This notice is waiting for approval.")).toBeTruthy();
      expect(has("Approve notice")).toBe(true);
      expect(has("Reject notice")).toBe(true);
    });

    it("Pending, for a person who can only manage: text only, no approval buttons", () => {
      renderView(pending(), MANAGE);
      expect(
        screen.getByText("This notice is waiting for approval. It does not show publicly yet."),
      ).toBeTruthy();
      expect(screen.queryByText("Approve notice")).toBeNull();
      expect(screen.queryByText("Reject notice")).toBeNull();
    });

    it("Approved: shows the date, and Reject notice for an approver only", () => {
      renderView(notice(), APPROVE_ONLY);
      expect(screen.getByText(`Approved on ${dateIn(APPROVED_AT)}`)).toBeTruthy();
      expect(has("Reject notice")).toBe(true);
      expect(has("Approve notice")).toBe(false);
      cleanup();
      renderView(notice(), MANAGE);
      expect(screen.getByText(`Approved on ${dateIn(APPROVED_AT)}`)).toBeTruthy();
      expect(screen.queryByText("Reject notice")).toBeNull();
      expect(screen.queryByText("Approve notice")).toBeNull();
    });

    it("pin 86: Rejected, for a person who can only manage: the reason and Edit and resubmit", () => {
      const props = renderView(rejected({ rejectReason: "Not for the website" }), MANAGE);
      expect(screen.getByText("This notice was rejected")).toBeTruthy();
      expect(screen.getByText("Not for the website")).toBeTruthy();
      expect(has("Edit and resubmit")).toBe(true);
      expect(screen.queryByText("Approve notice")).toBeNull();
      expect(screen.queryByText("Reject notice")).toBeNull();
      fireEvent.click(button("Edit and resubmit"));
      expect(props.onEdit).toHaveBeenCalledTimes(1);
      expect(props.onEdit).toHaveBeenCalledWith(props.notice.id);
    });

    it("pin 86: Rejected with no reason says No reason was given", () => {
      renderView(rejected({ rejectReason: null }), MANAGE);
      expect(screen.getByText("No reason was given")).toBeTruthy();
    });

    it("Rejected, for an approver: the reason and Approve notice, and no Edit and resubmit", () => {
      renderView(rejected({ rejectReason: "Not for the website" }), APPROVE_ONLY);
      expect(screen.getByText("Not for the website")).toBeTruthy();
      expect(has("Approve notice")).toBe(true);
      expect(has("Edit and resubmit")).toBe(false);
      expect(has("Reject notice")).toBe(false);
    });

    it("Rejected, for a person who holds both: the reason, Edit and resubmit and Approve notice", () => {
      renderView(rejected({ rejectReason: "Not for the website" }), BOTH);
      expect(screen.getByText("Not for the website")).toBeTruthy();
      expect(has("Edit and resubmit")).toBe(true);
      expect(has("Approve notice")).toBe(true);
    });

    it("the reason is drawn as text: markup in it creates no element", () => {
      const hostile = "<img src=x onerror=alert(1)>";
      const { container } = render(
        <NoticeView
          communitySlug={SLUG}
          notice={rejected({ rejectReason: hostile })}
          canManage
          canApprove={false}
          onBack={vi.fn()}
          onEdit={vi.fn()}
          onOpen={vi.fn()}
          onDeleted={vi.fn()}
        />,
      );
      expect(screen.getByText(hostile)).toBeTruthy();
      expect(container.querySelector("img")).toBeNull();
    });
  });

  describe("controls by permission", () => {
    it("pin 77: a manage-only person sees Edit, Duplicate and Delete and no Approve, Reject, Pin or Unpin", () => {
      renderView(pending(), MANAGE);
      expect(has("Edit")).toBe(true);
      expect(has("Duplicate")).toBe(true);
      expect(has("Delete")).toBe(true);
      for (const name of ["Approve notice", "Reject notice", "Pin", "Unpin"]) {
        expect(screen.queryByText(name), name).toBeNull();
      }
    });

    it("pin 77: an approve-only person sees Approve, Reject and Pin and no Edit, Duplicate or Delete", () => {
      renderView(pending(), APPROVE_ONLY);
      expect(has("Approve notice")).toBe(true);
      expect(has("Reject notice")).toBe(true);
      expect(has("Pin")).toBe(true);
      for (const name of ["Edit", "Duplicate", "Delete", "Edit and resubmit"]) {
        expect(screen.queryByText(name), name).toBeNull();
      }
    });

    it("pin 77: an approve-only person sees Unpin on a pinned notice, and no Pin", () => {
      renderView(notice({ pinned: true }), APPROVE_ONLY);
      expect(has("Unpin")).toBe(true);
      expect(has("Pin")).toBe(false);
    });

    it("pin 77: a person who holds both sees every control", () => {
      renderView(pending(), BOTH);
      for (const name of [
        "Edit",
        "Duplicate",
        "Delete",
        "Approve notice",
        "Reject notice",
        "Pin",
      ]) {
        expect(has(name), name).toBe(true);
      }
    });

    it("pin 77: a person with neither permission sees no write control at all", () => {
      renderView(notice(), {});
      for (const name of [
        "Edit",
        "Duplicate",
        "Delete",
        "Approve notice",
        "Reject notice",
        "Pin",
        "Unpin",
        "Edit and resubmit",
      ]) {
        expect(screen.queryByText(name), name).toBeNull();
      }
      expect(has("Back to notices")).toBe(true);
    });

    it("Edit asks the page to open the form for this notice", () => {
      const shown = notice();
      const props = renderView(shown, MANAGE);
      fireEvent.click(button("Edit"));
      expect(props.onEdit).toHaveBeenCalledWith(shown.id);
    });
  });

  describe("Approve", () => {
    it("pin 87: sends the version the reviewer saw, once, then reloads with get (never view)", async () => {
      const shown = pending();
      const approved = {
        ...shown,
        approvalStatus: "approved" as const,
        status: "live" as const,
        approvedAt: APPROVED_AT,
      };
      const api = installApi({
        [APPROVE]: () => json(200, approved),
        [GET]: () => json(200, approved),
      });
      renderView(shown, APPROVE_ONLY);
      fireEvent.click(button("Approve notice"));
      const message = await screen.findByText("Notice approved");
      expect(message.closest("[role=status]")).not.toBeNull();
      expect(api.bodies(APPROVE)).toEqual([
        {
          communitySlug: SLUG,
          timeZone: browserZone(),
          id: shown.id,
          expectedUpdatedAt: shown.updatedAt,
        },
      ]);
      await screen.findByText(`Approved on ${dateIn(APPROVED_AT)}`);
      expect(api.bodies(GET)).toEqual([
        { communitySlug: SLUG, timeZone: browserZone(), id: shown.id },
      ]);
      expect(api.count(VIEW)).toBe(0);
      expect(dd("Status")).toBe("Live");
    });

    it("pin 99: a reload after an approval uses get and counts no view", async () => {
      const shown = pending({ views: 5 });
      const api = installApi({
        [APPROVE]: () => json(200, shown),
        [GET]: () => json(200, { ...shown, views: 5 }),
      });
      renderView(shown, APPROVE_ONLY);
      fireEvent.click(button("Approve notice"));
      await waitFor(() => expect(api.count(GET)).toBe(1));
      await settle();
      expect(api.count(VIEW)).toBe(0);
      expect(dd("Views")).toBe("5");
    });

    it("pin 85: a double click on Approve notice sends one request", async () => {
      const gate = deferred<Response>();
      const shown = pending();
      const api = installApi({ [APPROVE]: () => gate.promise, [GET]: () => json(200, shown) });
      renderView(shown, APPROVE_ONLY);
      const approve = button("Approve notice");
      fireEvent.click(approve);
      fireEvent.click(approve);
      expect(approve.disabled).toBe(true);
      await act(async () => {
        gate.resolve(json(200, shown));
      });
      await settle();
      expect(api.count(APPROVE)).toBe(1);
    });

    it("pin 87: a 409 stale shows the message and reloads", async () => {
      const shown = pending();
      const latest = pending({
        title: "Fete Update (edited)",
        updatedAt: "2026-01-04T00:00:59.000Z",
      });
      const api = installApi({
        [APPROVE]: () => json(409, { error: "stale" }),
        [GET]: () => json(200, latest),
      });
      renderView(shown, APPROVE_ONLY);
      fireEvent.click(button("Approve notice"));
      expect(await screen.findByText(STALE_TEXT)).toBeTruthy();
      await screen.findByRole("heading", { name: "Fete Update (edited)" });
      expect(api.count(GET)).toBe(1);
      expect(api.count(APPROVE)).toBe(1);
      expect(screen.queryByText("Notice approved")).toBeNull();
    });

    it.each([
      [403, "You do not have permission to do that."],
      [404, "This notice no longer exists."],
    ])(
      "pin 83: a %i answer, even with the notice as its body, is a failure, never a success",
      async (status, message) => {
        const shown = pending();
        const api = installApi({ [APPROVE]: () => json(status, shown) });
        renderView(shown, APPROVE_ONLY);
        fireEvent.click(button("Approve notice"));
        expect(await screen.findByText(message)).toBeTruthy();
        expect(screen.queryByText("Notice approved")).toBeNull();
        expect(api.count(GET)).toBe(0);
        expect(button("Approve notice").disabled).toBe(false);
      },
    );

    it("shows the offline message when there is no answer", async () => {
      vi.spyOn(globalThis, "fetch").mockRejectedValue(new TypeError("offline"));
      renderView(pending(), APPROVE_ONLY);
      fireEvent.click(button("Approve notice"));
      expect(
        await screen.findByText("You seem to be offline. Check your connection and try again."),
      ).toBeTruthy();
      expect(screen.queryByText("Notice approved")).toBeNull();
    });
  });

  describe("Reject", () => {
    it("opens a dialog with an optional reason that counts to 500; Cancel sends nothing and focus returns to the button", async () => {
      const api = installApi({});
      renderView(pending(), APPROVE_ONLY);
      const opener = button("Reject notice");
      opener.focus();
      fireEvent.click(opener);
      const dialog = await screen.findByRole("dialog", { name: "Reject notice" });
      const reason = within(dialog).getByLabelText(
        "Reason (shown to staff)",
      ) as HTMLTextAreaElement;
      expect(reason.getAttribute("maxlength")).toBe("500");
      expect(within(dialog).getByText("0 of 500")).toBeTruthy();
      fireEvent.change(reason, { target: { value: "Not for the website" } });
      expect(within(dialog).getByText("19 of 500")).toBeTruthy();
      fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      await waitFor(() => expect(document.activeElement).toBe(opener));
      expect(api.calls).toEqual([]);
    });

    it("pin 87: confirm sends the version and the reason once, then reloads with get", async () => {
      const shown = pending();
      const after = rejected({ id: shown.id, rejectReason: "Not for the website" });
      const api = installApi({
        [REJECT]: () => json(200, after),
        [GET]: () => json(200, after),
      });
      renderView(shown, APPROVE_ONLY);
      fireEvent.click(button("Reject notice"));
      const dialog = await screen.findByRole("dialog", { name: "Reject notice" });
      fireEvent.change(within(dialog).getByLabelText("Reason (shown to staff)"), {
        target: { value: "  Not for the website  " },
      });
      fireEvent.click(within(dialog).getByRole("button", { name: "Reject notice" }));
      expect(await screen.findByText("Notice rejected")).toBeTruthy();
      expect(api.bodies(REJECT)).toEqual([
        {
          communitySlug: SLUG,
          timeZone: browserZone(),
          id: shown.id,
          expectedUpdatedAt: shown.updatedAt,
          reason: "Not for the website",
        },
      ]);
      await screen.findByText("Not for the website");
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(api.count(GET)).toBe(1);
      expect(api.count(VIEW)).toBe(0);
    });

    it("sends no reason when none was typed", async () => {
      const shown = pending();
      const api = installApi({ [REJECT]: () => json(200, shown), [GET]: () => json(200, shown) });
      renderView(shown, APPROVE_ONLY);
      fireEvent.click(button("Reject notice"));
      const dialog = await screen.findByRole("dialog", { name: "Reject notice" });
      fireEvent.click(within(dialog).getByRole("button", { name: "Reject notice" }));
      await waitFor(() => expect(api.count(REJECT)).toBe(1));
      expect(api.bodies(REJECT)[0]).not.toHaveProperty("reason");
      expect(api.bodies(REJECT)[0]).toMatchObject({ expectedUpdatedAt: shown.updatedAt });
    });

    it("pin 85: a double click on the Reject confirm button sends one request", async () => {
      const gate = deferred<Response>();
      const shown = pending();
      const api = installApi({ [REJECT]: () => gate.promise, [GET]: () => json(200, shown) });
      renderView(shown, APPROVE_ONLY);
      fireEvent.click(button("Reject notice"));
      const dialog = await screen.findByRole("dialog", { name: "Reject notice" });
      const confirm = within(dialog).getByRole("button", { name: "Reject notice" });
      fireEvent.click(confirm);
      fireEvent.click(confirm);
      await act(async () => {
        gate.resolve(json(200, shown));
      });
      await settle();
      expect(api.count(REJECT)).toBe(1);
    });

    it("pin 87: a 409 stale closes the dialog, shows the message and reloads", async () => {
      const shown = pending();
      const latest = pending({ title: "Fete Update (edited)" });
      const api = installApi({
        [REJECT]: () => json(409, { error: "stale" }),
        [GET]: () => json(200, latest),
      });
      renderView(shown, APPROVE_ONLY);
      fireEvent.click(button("Reject notice"));
      const dialog = await screen.findByRole("dialog", { name: "Reject notice" });
      fireEvent.click(within(dialog).getByRole("button", { name: "Reject notice" }));
      expect(await screen.findByText(STALE_TEXT)).toBeTruthy();
      await screen.findByRole("heading", { name: "Fete Update (edited)" });
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(api.count(GET)).toBe(1);
    });

    it("pin 83: another refusal keeps the dialog open with its message", async () => {
      const shown = pending();
      installApi({ [REJECT]: () => json(500, shown) });
      renderView(shown, APPROVE_ONLY);
      fireEvent.click(button("Reject notice"));
      const dialog = await screen.findByRole("dialog", { name: "Reject notice" });
      fireEvent.click(within(dialog).getByRole("button", { name: "Reject notice" }));
      expect(
        await within(dialog).findByText("The notice could not be rejected. Try again."),
      ).toBeTruthy();
      expect(screen.getByRole("dialog")).toBeTruthy();
      expect(screen.queryByText("Notice rejected")).toBeNull();
    });
  });

  describe("Pin, Unpin, Duplicate and Delete", () => {
    it("Pin sends one request, shows Notice pinned and reloads with get; the button then reads Unpin", async () => {
      const shown = notice({ pinned: false });
      const after = { ...shown, pinned: true };
      const api = installApi({ [PIN]: () => json(200, after), [GET]: () => json(200, after) });
      renderView(shown, APPROVE_ONLY);
      fireEvent.click(button("Pin"));
      expect(await screen.findByText("Notice pinned")).toBeTruthy();
      await screen.findByRole("button", { name: "Unpin" });
      expect(api.bodies(PIN)).toEqual([
        { communitySlug: SLUG, timeZone: browserZone(), id: shown.id },
      ]);
      expect(api.count(GET)).toBe(1);
      expect(api.count(VIEW)).toBe(0);
      expect(dd("Pinned")).toBe("Yes");
    });

    it("Unpin sends one request, shows Notice unpinned and the button reads Pin again", async () => {
      const shown = notice({ pinned: true });
      const after = { ...shown, pinned: false };
      const api = installApi({ [UNPIN]: () => json(200, after), [GET]: () => json(200, after) });
      renderView(shown, APPROVE_ONLY);
      fireEvent.click(button("Unpin"));
      expect(await screen.findByText("Notice unpinned")).toBeTruthy();
      await screen.findByRole("button", { name: "Pin" });
      expect(api.count(UNPIN)).toBe(1);
      expect(api.count(PIN)).toBe(0);
    });

    it("pin 85: a double click on Pin sends one request", async () => {
      const gate = deferred<Response>();
      const shown = notice();
      const api = installApi({ [PIN]: () => gate.promise, [GET]: () => json(200, shown) });
      renderView(shown, APPROVE_ONLY);
      const pin = button("Pin");
      fireEvent.click(pin);
      fireEvent.click(pin);
      await act(async () => {
        gate.resolve(json(200, shown));
      });
      await settle();
      expect(api.count(PIN)).toBe(1);
    });

    it("Duplicate sends one request and opens the new notice, shown as Inactive", async () => {
      const shown = notice();
      const copy = notice({
        title: "Fete Update (Copy)",
        isActive: false,
        status: "inactive",
        id: "00000000-0000-4000-8000-0000000000aa",
      });
      const api = installApi({ [DUPLICATE]: () => json(200, copy) });
      const props = renderView(shown, MANAGE);
      fireEvent.click(button("Duplicate"));
      await waitFor(() => expect(props.onOpen).toHaveBeenCalledTimes(1));
      expect(props.onOpen).toHaveBeenCalledWith(copy);
      expect(api.bodies(DUPLICATE)).toEqual([
        { communitySlug: SLUG, timeZone: browserZone(), id: shown.id },
      ]);
      expect(api.count(VIEW)).toBe(0);
    });

    it("pin 85: a double click on Duplicate sends one request", async () => {
      const gate = deferred<Response>();
      const shown = notice();
      const api = installApi({ [DUPLICATE]: () => gate.promise });
      const props = renderView(shown, MANAGE);
      const duplicate = button("Duplicate");
      fireEvent.click(duplicate);
      fireEvent.click(duplicate);
      await act(async () => {
        gate.resolve(json(200, shown));
      });
      await settle();
      expect(api.count(DUPLICATE)).toBe(1);
      expect(props.onOpen).toHaveBeenCalledTimes(1);
    });

    it("Delete asks with the Laravel wording; Cancel sends nothing and focus returns to Delete", async () => {
      const api = installApi({});
      renderView(notice(), MANAGE);
      const opener = button("Delete");
      opener.focus();
      fireEvent.click(opener);
      const dialog = await screen.findByRole("dialog");
      expect(within(dialog).getByText(DELETE_TEXT)).toBeTruthy();
      fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      await waitFor(() => expect(document.activeElement).toBe(opener));
      expect(api.calls).toEqual([]);
    });

    it("pin 85: confirming Delete sends one request with the id even when clicked twice, then calls onDeleted", async () => {
      const gate = deferred<Response>();
      const shown = notice();
      const api = installApi({ [DELETE]: () => gate.promise });
      const props = renderView(shown, MANAGE);
      fireEvent.click(button("Delete"));
      const dialog = await screen.findByRole("dialog");
      const confirm = within(dialog).getByRole("button", { name: "Delete" });
      fireEvent.click(confirm);
      fireEvent.click(confirm);
      await act(async () => {
        gate.resolve(json(200, { deleted: 1 }));
      });
      await settle();
      expect(api.bodies(DELETE)).toEqual([{ communitySlug: SLUG, ids: [shown.id] }]);
      expect(props.onDeleted).toHaveBeenCalledTimes(1);
    });

    it("pin 83: a refused delete keeps the dialog open with a message", async () => {
      const shown = notice();
      installApi({ [DELETE]: () => json(404, { deleted: 1 }) });
      const props = renderView(shown, MANAGE);
      fireEvent.click(button("Delete"));
      const dialog = await screen.findByRole("dialog");
      fireEvent.click(within(dialog).getByRole("button", { name: "Delete" }));
      expect(await within(dialog).findByText("This notice no longer exists.")).toBeTruthy();
      expect(props.onDeleted).not.toHaveBeenCalled();
      expect(screen.getByRole("dialog")).toBeTruthy();
    });
  });

  describe("stale responses", () => {
    function older(title: string) {
      const response = json(200, pending({ title }));
      const read = vi.spyOn(response, "json");
      return { response, read };
    }

    it("pin 80: a reload answered after a newer reload is dropped, and its body is never read (after the await)", async () => {
      const first = older("Old Answer");
      const gate = deferred<Response>();
      const shown = notice({ pinned: false });
      let reloads = 0;
      const api = installApi({
        [PIN]: () => json(200, shown),
        [GET]: () => {
          reloads += 1;
          return reloads === 1 ? gate.promise : json(200, notice({ title: "New Answer" }));
        },
      });
      renderView(shown, APPROVE_ONLY);
      fireEvent.click(button("Pin"));
      await waitFor(() => expect(api.count(GET)).toBe(1));
      // The first reload is still open. A second write finishes and its reload answers first.
      fireEvent.click(button("Pin"));
      await screen.findByRole("heading", { name: "New Answer" });
      await act(async () => {
        gate.resolve(first.response);
      });
      await settle();
      expect(screen.queryByRole("heading", { name: "Old Answer" })).toBeNull();
      expect(screen.getByRole("heading", { name: "New Answer" })).toBeTruthy();
      expect(first.read).not.toHaveBeenCalled();
      expect(api.count(GET)).toBe(2);
    });

    it("pin 80: a reload whose body is read after a newer reload started is dropped (after json)", async () => {
      const body = deferred<unknown>();
      const slow = json(200, pending({ title: "Old Answer" }));
      vi.spyOn(slow, "json").mockImplementation(() => body.promise);
      const shown = notice({ pinned: false });
      let reloads = 0;
      const api = installApi({
        [PIN]: () => json(200, shown),
        [GET]: () => {
          reloads += 1;
          return reloads === 1 ? slow : json(200, notice({ title: "New Answer" }));
        },
      });
      renderView(shown, APPROVE_ONLY);
      fireEvent.click(button("Pin"));
      await waitFor(() => expect(api.count(GET)).toBe(1));
      await settle();
      fireEvent.click(button("Pin"));
      await screen.findByRole("heading", { name: "New Answer" });
      await act(async () => {
        body.resolve(pending({ title: "Old Answer" }));
      });
      await settle();
      expect(screen.queryByRole("heading", { name: "Old Answer" })).toBeNull();
      expect(screen.getByRole("heading", { name: "New Answer" })).toBeTruthy();
    });
  });

  describe("on the Notice Board page", () => {
    async function openView(shown: NoticeDetail, who = both, extra: Record<string, Handler> = {}) {
      const api = installApi({
        [LIST]: () => json(200, listBody([shown])),
        [VIEW]: () => json(200, shown),
        ...extra,
      });
      const view = renderNotices(who);
      await screen.findByText(shown.title);
      fireEvent.click(screen.getByRole("button", { name: `Actions for ${shown.title}` }));
      fireEvent.click(await screen.findByRole("menuitem", { name: "View" }));
      await screen.findByRole("button", { name: "Back to notices" });
      return { api, ...view };
    }

    it("Edit on the page opens the form for this notice; the notice is loaded with get", async () => {
      const shown = notice();
      const { api } = await openView(shown, both, { [GET]: () => json(200, shown) });
      fireEvent.click(button("Edit"));
      await waitFor(() =>
        expect((screen.getByLabelText("Title") as HTMLInputElement).value).toBe("Fete Update"),
      );
      expect(api.count(VIEW)).toBe(1);
      expect(api.count(GET)).toBe(1);
    });

    it("Duplicate opens the new notice, shown as Inactive, and counts no view", async () => {
      const shown = notice();
      const copy = notice({
        title: "Fete Update (Copy)",
        isActive: false,
        status: "inactive",
        id: "00000000-0000-4000-8000-0000000000bb",
      });
      const { api } = await openView(shown, both, { [DUPLICATE]: () => json(200, copy) });
      fireEvent.click(button("Duplicate"));
      expect(await screen.findByRole("heading", { name: "Fete Update (Copy)" })).toBeTruthy();
      expect(dd("Status")).toBe("Inactive");
      expect(screen.getByText("Notice duplicated").closest("[role=status]")).not.toBeNull();
      expect(api.count(VIEW)).toBe(1);
      expect(api.count(DUPLICATE)).toBe(1);
    });

    it("Delete confirms, returns to the list with Notice deleted and reloads it", async () => {
      const shown = notice();
      const { api } = await openView(shown, both, { [DELETE]: () => json(200, { deleted: 1 }) });
      fireEvent.click(button("Delete"));
      const dialog = await screen.findByRole("dialog");
      fireEvent.click(within(dialog).getByRole("button", { name: "Delete" }));
      expect(await screen.findByText("Notice deleted")).toBeTruthy();
      expect(screen.queryByRole("button", { name: "Back to notices" })).toBeNull();
      expect(api.count(DELETE)).toBe(1);
      expect(api.count(LIST)).toBe(2);
    });

    it("pin 81: an approval that finishes after a community change shows nothing and reloads nothing", async () => {
      const shown = pending();
      const gate = deferred<Response>();
      const answer = json(200, shown);
      const read = vi.spyOn(answer, "json");
      const api = installApi({
        [LIST]: (body) =>
          body.communitySlug === SLUG
            ? json(200, listBody([shown]))
            : json(200, listBody([makeNotice({ title: "Other Parish Notice" })])),
        [VIEW]: () => json(200, shown),
        [APPROVE]: () => gate.promise,
        [GET]: () => json(200, shown),
      });
      renderNotices(both);
      await screen.findByText(shown.title);
      fireEvent.click(screen.getByRole("button", { name: `Actions for ${shown.title}` }));
      fireEvent.click(await screen.findByRole("menuitem", { name: "View" }));
      await screen.findByRole("button", { name: "Back to notices" });
      fireEvent.click(button("Approve notice"));
      await waitFor(() => expect(api.count(APPROVE)).toBe(1));
      chooseCommunity(OTHER_SLUG);
      await screen.findByText("Other Parish Notice");
      await act(async () => {
        gate.resolve(answer);
      });
      await settle();
      expect(read).not.toHaveBeenCalled();
      expect(screen.queryByText("Notice approved")).toBeNull();
      expect(api.count(GET)).toBe(0);
      expect(api.count(LIST)).toBe(2);
    });

    it("pin 81: an approval whose body is read after a community change shows nothing and reloads nothing", async () => {
      const shown = pending();
      const body = deferred<unknown>();
      const answer = json(200, shown);
      vi.spyOn(answer, "json").mockImplementation(() => body.promise);
      const api = installApi({
        [LIST]: (b) =>
          b.communitySlug === SLUG
            ? json(200, listBody([shown]))
            : json(200, listBody([makeNotice({ title: "Other Parish Notice" })])),
        [VIEW]: () => json(200, shown),
        [APPROVE]: () => answer,
        [GET]: () => json(200, shown),
      });
      renderNotices(both);
      await screen.findByText(shown.title);
      fireEvent.click(screen.getByRole("button", { name: `Actions for ${shown.title}` }));
      fireEvent.click(await screen.findByRole("menuitem", { name: "View" }));
      await screen.findByRole("button", { name: "Back to notices" });
      fireEvent.click(button("Approve notice"));
      await waitFor(() => expect(api.count(APPROVE)).toBe(1));
      await settle();
      chooseCommunity(OTHER_SLUG);
      await screen.findByText("Other Parish Notice");
      await act(async () => {
        body.resolve(shown);
      });
      await settle();
      expect(screen.queryByText("Notice approved")).toBeNull();
      expect(api.count(GET)).toBe(0);
      expect(api.count(LIST)).toBe(2);
    });

    it("pin 81: a delete that finishes after a community change closes nothing and shows nothing", async () => {
      const shown = notice();
      const gate = deferred<Response>();
      const api = installApi({
        [LIST]: (body) =>
          body.communitySlug === SLUG
            ? json(200, listBody([shown]))
            : json(200, listBody([makeNotice({ title: "Other Parish Notice" })])),
        [VIEW]: () => json(200, shown),
        [DELETE]: () => gate.promise,
      });
      renderNotices(both);
      await screen.findByText(shown.title);
      fireEvent.click(screen.getByRole("button", { name: `Actions for ${shown.title}` }));
      fireEvent.click(await screen.findByRole("menuitem", { name: "View" }));
      await screen.findByRole("button", { name: "Back to notices" });
      fireEvent.click(button("Delete"));
      const dialog = await screen.findByRole("dialog");
      fireEvent.click(within(dialog).getByRole("button", { name: "Delete" }));
      await waitFor(() => expect(api.count(DELETE)).toBe(1));
      chooseCommunity(OTHER_SLUG);
      await screen.findByText("Other Parish Notice");
      await act(async () => {
        gate.resolve(json(200, { deleted: 1 }));
      });
      await settle();
      expect(screen.queryByText("Notice deleted")).toBeNull();
      expect(screen.getByText("Other Parish Notice")).toBeTruthy();
      expect(api.count(LIST)).toBe(2);
    });

    it("pin 81: a duplicate that finishes after a community change opens nothing", async () => {
      const shown = notice();
      const gate = deferred<Response>();
      const api = installApi({
        [LIST]: (body) =>
          body.communitySlug === SLUG
            ? json(200, listBody([shown]))
            : json(200, listBody([makeNotice({ title: "Other Parish Notice" })])),
        [VIEW]: () => json(200, shown),
        [DUPLICATE]: () => gate.promise,
      });
      renderNotices(both);
      await screen.findByText(shown.title);
      fireEvent.click(screen.getByRole("button", { name: `Actions for ${shown.title}` }));
      fireEvent.click(await screen.findByRole("menuitem", { name: "View" }));
      await screen.findByRole("button", { name: "Back to notices" });
      fireEvent.click(button("Duplicate"));
      await waitFor(() => expect(api.count(DUPLICATE)).toBe(1));
      chooseCommunity(OTHER_SLUG);
      await screen.findByText("Other Parish Notice");
      await act(async () => {
        gate.resolve(json(200, notice({ title: "Fete Update (Copy)", status: "inactive" })));
      });
      await settle();
      expect(screen.queryByRole("heading", { name: "Fete Update (Copy)" })).toBeNull();
      expect(screen.queryByText("Notice duplicated")).toBeNull();
      expect(screen.getByText("Other Parish Notice")).toBeTruthy();
    });

    it("pin 92: axe finds nothing on the detail page, the reject dialog and the delete dialog", async () => {
      const shown = pending({ link: "https://example.org/fete", rejectReason: null });
      const { container } = await openView(shown);
      const page = await axe.run(container);
      expect(page.violations).toEqual([]);
      const pageRules = { rules: { region: { enabled: false } } };

      fireEvent.click(button("Reject notice"));
      await screen.findByRole("dialog", { name: "Reject notice" });
      const reject = await axe.run(document.body, pageRules);
      expect(reject.violations).toEqual([]);
      fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Cancel" }));
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

      fireEvent.click(button("Delete"));
      await screen.findByRole("dialog");
      const remove = await axe.run(document.body, pageRules);
      expect(remove.violations).toEqual([]);
      fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Cancel" }));
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

      document.documentElement.dataset.theme = "dark";
      const dark = await axe.run(document.body, pageRules);
      expect(dark.violations).toEqual([]);
      delete document.documentElement.dataset.theme;
    });

    it("pin 92: axe finds nothing on a rejected notice and an approved one", async () => {
      const { container } = await openView(rejected({ rejectReason: "Not for the website" }));
      expect((await axe.run(container)).violations).toEqual([]);
      cleanup();
      vi.restoreAllMocks();
      const second = await openView(notice({ pinned: true }));
      expect((await axe.run(second.container)).violations).toEqual([]);
    });

    it("has no analytics SDK, no id in the address and no raw markup in its source", () => {
      const text = fs.readFileSync(path.resolve(__dirname, "notice-view.tsx"), "utf-8");
      expect(text).not.toMatch(
        /analytics|gtag|segment|posthog|mixpanel|useSearchParams|useParams|navigate\(/i,
      );
      expect(text).not.toContain("dangerouslySetInnerHTML");
      expect(text).not.toContain("innerHTML");
    });
  });
});
