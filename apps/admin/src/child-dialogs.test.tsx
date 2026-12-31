import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { StrictMode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  type ChildAction,
  type ChildTarget,
  CHILD_UNDER_18,
  CHILD_VERSION_CONFLICT,
  CHILD_VERSION_CONFLICT_CLOSE,
  ChildActionDialog,
  DeletedChildrenPanel,
  LABEL_REFUSED,
  parseDeletedChildren,
} from "./child-dialogs";
import { formatFamilyDate } from "./family-status";

const SLUG = "test-community";
const OTHER_SLUG = "other-community";
const FAMILY = "00000000-0000-4000-8000-000000000001";
const TARGET_FAMILY = "00000000-0000-4000-8000-000000000002";
const CHILD = "00000000-0000-4000-8000-000000000021";
const TARGET_ADULT = "00000000-0000-4000-8000-000000000011";
const TOKEN = "synthetic.access.token";

const CHILD_TARGET: ChildTarget = {
  householdId: FAMILY,
  personId: CHILD,
  label: "Child 1",
  version: 3,
  guardianLinkCount: 2,
};

const NOTHING_TO_SAVE = "Enter at least one detail to change, or tick Clear, before you save.";
const CLEAR_AND_TYPE = "For each detail, either type a new value or tick Clear, not both.";
const UNABLE_TO_SAVE = "Unable to save. Try again.";
const DELETE_WORDING =
  "This child is hidden now and erased after 30 days. A Community Admin can restore them until then.";

type Call = { path: string; body: Record<string, unknown> };
type Answer = Response | Promise<Response> | "network";
type Route = Answer | ((body: Record<string, unknown>) => Answer);

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function deferred<T>() {
  let resolve: (value: T) => void = () => undefined;
  const promise = new Promise<T>((next) => {
    resolve = next;
  });
  return { promise, resolve };
}

// Answers each path it is given. Any other path answers 404, so a request nobody expected shows up
// as a failure in the test that made it.
function install(routes: Record<string, Route>): {
  calls: Call[];
  callsTo: (path: string) => Call[];
} {
  const calls: Call[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (info, init) => {
    const path = String(info).replace(/^https?:\/\/[^/]+/, "");
    const body: Record<string, unknown> =
      typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : {};
    calls.push({ path, body });
    const route = routes[path];
    if (route === undefined) {
      return new Response(null, { status: 404 });
    }
    const answer = typeof route === "function" ? route(body) : route;
    if (answer === "network") {
      throw new TypeError("network down");
    }
    return answer;
  });
  return { calls, callsTo: (path) => calls.filter((call) => call.path === path) };
}

function edit(): ChildAction {
  return { kind: "edit", child: CHILD_TARGET };
}

function renderAction(
  action: ChildAction,
  props: Partial<{
    slug: string;
    onDone: () => void;
    onClose: () => void;
    onPaymentRequired: () => void;
    onRefused: (words: string) => void;
    households: {
      householdId: string;
      version: number;
      label: string | null;
      adultCount: number;
      status: "active" | "inactive";
    }[];
  }> = {},
) {
  const handlers = {
    onDone: vi.fn(),
    onClose: vi.fn(),
    onPaymentRequired: vi.fn(),
    onRefused: vi.fn(),
  };
  const view = render(
    <ChildActionDialog
      slug={props.slug ?? SLUG}
      action={action}
      households={props.households ?? []}
      paged={false}
      onDone={props.onDone ?? handlers.onDone}
      onClose={props.onClose ?? handlers.onClose}
      onPaymentRequired={props.onPaymentRequired ?? handlers.onPaymentRequired}
      onRefused={props.onRefused ?? handlers.onRefused}
    />,
  );
  return { view, ...handlers };
}

beforeEach(() => {
  sessionStorage.setItem("community-hub.access-token", TOKEN);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  sessionStorage.clear();
});

describe("Edit child dialog", () => {
  it("opens with every field empty and the help text on each", () => {
    renderAction(edit());

    for (const label of [
      "Given name",
      "Family name",
      "Date of birth",
      "Gender",
      "Address",
      "Email",
      "Phone",
    ]) {
      const control = screen.getByLabelText(label);
      expect((control as HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement).value).toBe(
        "",
      );
    }
    expect(screen.getAllByText("Leave empty to keep")).toHaveLength(7);
    expect(screen.getByRole("checkbox", { name: "Clear email" })).toBeTruthy();
    expect(screen.getByRole("checkbox", { name: "Clear phone" })).toBeTruthy();
    expect(screen.getByRole("checkbox", { name: "Clear gender" })).toBeTruthy();
    expect(screen.getByRole("checkbox", { name: "Clear address" })).toBeTruthy();
  });

  it("pin 60: the form refuses an empty save and sends nothing, and shows the conflict message", async () => {
    const { callsTo } = install({
      "/v1/households/members/minor/update": json(409, { code: "version_conflict" }),
    });
    const { onDone } = renderAction(edit());

    fireEvent.click(screen.getByRole("button", { name: "Save child" }));
    expect(await screen.findByText(NOTHING_TO_SAVE)).toBeTruthy();
    expect(callsTo("/v1/households/members/minor/update")).toHaveLength(0);

    fireEvent.change(screen.getByLabelText("Family name"), { target: { value: "Quill" } });
    fireEvent.click(screen.getByRole("button", { name: "Save child" }));
    expect(await screen.findByText(CHILD_VERSION_CONFLICT)).toBeTruthy();
    expect(callsTo("/v1/households/members/minor/update")).toHaveLength(1);
    expect(onDone).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Reload" }));
    expect(onDone).toHaveBeenCalledTimes(1);
  });

  it("sends the typed fields at the version read, with the clear list, and closes on success", async () => {
    const { callsTo } = install({
      "/v1/households/members/minor/update": json(200, { version: 4 }),
    });
    const { onDone } = renderAction(edit());

    fireEvent.change(screen.getByLabelText("Given name"), { target: { value: " Mira " } });
    fireEvent.click(screen.getByRole("checkbox", { name: "Clear email" }));
    fireEvent.click(screen.getByRole("button", { name: "Save child" }));

    await waitFor(() => expect(onDone).toHaveBeenCalledTimes(1));
    const [call] = callsTo("/v1/households/members/minor/update");
    expect(call?.body).toEqual({
      communitySlug: SLUG,
      personId: CHILD,
      version: 3,
      givenName: "Mira",
      clear: ["email"],
    });
  });

  it("never prefills or forces a date of birth, so a child held by year keeps it, and a full date replaces it", async () => {
    const { callsTo } = install({
      "/v1/households/members/minor/update": json(200, { version: 4 }),
    });
    const { onDone } = renderAction(edit());

    const date = screen.getByLabelText("Date of birth") as HTMLInputElement;
    expect(date.value).toBe("");
    expect(date.required).toBe(false);
    fireEvent.change(screen.getByLabelText("Family name"), { target: { value: "Quill" } });
    fireEvent.click(screen.getByRole("button", { name: "Save child" }));
    await waitFor(() => expect(onDone).toHaveBeenCalledTimes(1));
    expect(callsTo("/v1/households/members/minor/update")[0]?.body).not.toHaveProperty(
      "dateOfBirth",
    );

    cleanup();
    const second = renderAction(edit());
    fireEvent.change(screen.getByLabelText("Date of birth"), { target: { value: "2015-06-01" } });
    fireEvent.click(screen.getByRole("button", { name: "Save child" }));
    await waitFor(() => expect(second.onDone).toHaveBeenCalledTimes(1));
    expect(callsTo("/v1/households/members/minor/update")[1]?.body).toMatchObject({
      dateOfBirth: "2015-06-01",
    });
  });

  it("refuses a value and a clear on the same detail in the form", async () => {
    const { callsTo } = install({});
    renderAction(edit());

    fireEvent.change(screen.getByLabelText("Email"), { target: { value: "a@example.test" } });
    fireEvent.click(screen.getByRole("checkbox", { name: "Clear email" }));
    fireEvent.click(screen.getByRole("button", { name: "Save child" }));

    expect(await screen.findByText(CLEAR_AND_TYPE)).toBeTruthy();
    expect(callsTo("/v1/households/members/minor/update")).toHaveLength(0);
  });

  it("shows the under-18 message for a date of birth that is 18 or over, and the label message", async () => {
    install({
      "/v1/households/members/minor/update": json(422, { code: "invalid_date" }),
    });
    renderAction(edit());
    fireEvent.change(screen.getByLabelText("Date of birth"), { target: { value: "1990-01-01" } });
    fireEvent.click(screen.getByRole("button", { name: "Save child" }));
    expect(await screen.findByText(CHILD_UNDER_18)).toBeTruthy();
    cleanup();

    install({
      "/v1/households/members/minor/update": json(422, { code: "label_contains_child_name" }),
    });
    renderAction(edit());
    fireEvent.change(screen.getByLabelText("Given name"), { target: { value: "Mira" } });
    fireEvent.click(screen.getByRole("button", { name: "Save child" }));
    expect(await screen.findByText(LABEL_REFUSED)).toBeTruthy();
  });

  it("a duplicate email or phone answers with the family message and keeps the input", async () => {
    install({
      "/v1/households/members/minor/update": json(409, { code: "duplicate_contact" }),
    });
    renderAction(edit());
    fireEvent.change(screen.getByLabelText("Phone"), { target: { value: "0400 000 000" } });
    fireEvent.click(screen.getByRole("button", { name: "Save child" }));
    expect(
      await screen.findByText("Someone in this family already has this email or phone."),
    ).toBeTruthy();
    expect((screen.getByLabelText("Phone") as HTMLInputElement).value).toBe("0400 000 000");
  });

  it("a network error keeps the input and offers Retry, which sends the save again", async () => {
    const { callsTo } = install({
      "/v1/households/members/minor/update": (() => {
        let calls = 0;
        return () => {
          calls += 1;
          return calls === 1 ? "network" : json(200, { version: 4 });
        };
      })(),
    });
    const { onDone } = renderAction(edit());

    fireEvent.change(screen.getByLabelText("Family name"), { target: { value: "Quill" } });
    fireEvent.click(screen.getByRole("button", { name: "Save child" }));
    expect(await screen.findByText(UNABLE_TO_SAVE)).toBeTruthy();
    expect((screen.getByLabelText("Family name") as HTMLInputElement).value).toBe("Quill");

    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(onDone).toHaveBeenCalledTimes(1));
    expect(callsTo("/v1/households/members/minor/update")).toHaveLength(2);
  });

  it("renders once under StrictMode and sends one save", async () => {
    const { callsTo } = install({
      "/v1/households/members/minor/update": json(200, { version: 4 }),
    });
    const onDone = vi.fn();
    render(
      <StrictMode>
        <ChildActionDialog
          slug={SLUG}
          action={edit()}
          households={[]}
          paged={false}
          onDone={onDone}
          onClose={vi.fn()}
          onPaymentRequired={vi.fn()}
          onRefused={vi.fn()}
        />
      </StrictMode>,
    );
    fireEvent.change(screen.getByLabelText("Given name"), { target: { value: "Mira" } });
    fireEvent.click(screen.getByRole("button", { name: "Save child" }));
    await waitFor(() => expect(onDone).toHaveBeenCalledTimes(1));
    expect(callsTo("/v1/households/members/minor/update")).toHaveLength(1);
  });

  it("pin 52: a late edit answer after a community switch changes nothing", async () => {
    const answer = deferred<Response>();
    install({
      "/v1/households/members/minor/update": () => answer.promise,
    });
    const onDone = vi.fn();
    const view = render(
      <ChildActionDialog
        slug={SLUG}
        action={edit()}
        households={[]}
        paged={false}
        onDone={onDone}
        onClose={vi.fn()}
        onPaymentRequired={vi.fn()}
        onRefused={vi.fn()}
      />,
    );
    fireEvent.change(screen.getByLabelText("Given name"), { target: { value: "Mira" } });
    fireEvent.click(screen.getByRole("button", { name: "Save child" }));

    view.rerender(
      <ChildActionDialog
        slug={OTHER_SLUG}
        action={edit()}
        households={[]}
        paged={false}
        onDone={onDone}
        onClose={vi.fn()}
        onPaymentRequired={vi.fn()}
        onRefused={vi.fn()}
      />,
    );
    answer.resolve(json(200, { version: 4 }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Save child" })).toBeTruthy());
    await act(async () => {});
    expect(onDone).not.toHaveBeenCalled();
  });
});

describe("Move child dialog", () => {
  const move: ChildAction = { kind: "move", child: CHILD_TARGET };
  const households = [
    {
      householdId: FAMILY,
      version: 1,
      label: "Clarke Family",
      adultCount: 1,
      status: "active" as const,
    },
    {
      householdId: TARGET_FAMILY,
      version: 1,
      label: "Harbourne Family",
      adultCount: 1,
      status: "active" as const,
    },
  ];

  function targetRead(): Route {
    return json(200, {
      householdId: TARGET_FAMILY,
      version: 1,
      adults: [{ personId: TARGET_ADULT, givenName: "Bea", familyName: "Harbourne", version: 1 }],
    });
  }

  it("lists the other families, then that family's adults, and names the guardian links the old family loses", async () => {
    const { callsTo } = install({
      "/v1/households/read": targetRead(),
      "/v1/households/members/minor/move": json(200, { version: 4 }),
    });
    const { onDone } = renderAction(move, { households });

    expect(screen.queryByRole("option", { name: "Clarke Family" })).toBeNull();
    fireEvent.change(screen.getByLabelText("Family to move to"), {
      target: { value: TARGET_FAMILY },
    });
    expect(await screen.findByLabelText("Guardian in that family")).toBeTruthy();
    expect(callsTo("/v1/households/read")[0]?.body).toEqual({
      communitySlug: SLUG,
      householdId: TARGET_FAMILY,
    });

    fireEvent.click(screen.getByRole("button", { name: "Review move" }));
    expect(screen.getByText(/This removes 2 guardian links from this family\./)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Confirm move" }));

    await waitFor(() => expect(onDone).toHaveBeenCalledTimes(1));
    expect(callsTo("/v1/households/members/minor/move")[0]?.body).toEqual({
      communitySlug: SLUG,
      personId: CHILD,
      version: 3,
      targetHouseholdId: TARGET_FAMILY,
      guardianId: TARGET_ADULT,
    });
  });

  it("a refused move names the reason: a label with the child's name, or a guardian who is not an adult there", async () => {
    install({
      "/v1/households/read": targetRead(),
      "/v1/households/members/minor/move": json(422, { code: "label_contains_child_name" }),
    });
    renderAction(move, { households });
    fireEvent.change(screen.getByLabelText("Family to move to"), {
      target: { value: TARGET_FAMILY },
    });
    await screen.findByLabelText("Guardian in that family");
    fireEvent.click(screen.getByRole("button", { name: "Review move" }));
    fireEvent.click(screen.getByRole("button", { name: "Confirm move" }));
    expect(
      await screen.findByText(
        "That family's name includes this child's name, so the child can't move there. Choose another family.",
      ),
    ).toBeTruthy();
  });

  it("pin 52: a late family read after a community switch is ignored", async () => {
    const read = deferred<Response>();
    install({ "/v1/households/read": () => read.promise });
    const view = render(
      <ChildActionDialog
        slug={SLUG}
        action={move}
        households={households}
        paged={false}
        onDone={vi.fn()}
        onClose={vi.fn()}
        onPaymentRequired={vi.fn()}
        onRefused={vi.fn()}
      />,
    );
    fireEvent.change(screen.getByLabelText("Family to move to"), {
      target: { value: TARGET_FAMILY },
    });

    view.rerender(
      <ChildActionDialog
        slug={OTHER_SLUG}
        action={move}
        households={households}
        paged={false}
        onDone={vi.fn()}
        onClose={vi.fn()}
        onPaymentRequired={vi.fn()}
        onRefused={vi.fn()}
      />,
    );
    read.resolve(targetRead() as Response);
    await act(async () => {});
    expect(screen.queryByLabelText("Guardian in that family")).toBeNull();
    expect(screen.queryByRole("button", { name: "Review move" })).toBeTruthy();
  });
});

describe("Delete child dialog", () => {
  const remove: ChildAction = { kind: "delete", child: CHILD_TARGET };

  it("names the thirty days and the restore, and deletes at the version read", async () => {
    const { callsTo } = install({
      "/v1/households/members/minor/delete": json(200, {}),
    });
    const { onDone } = renderAction(remove);

    expect(screen.getByText(DELETE_WORDING)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Delete child" }));
    await waitFor(() => expect(onDone).toHaveBeenCalledTimes(1));
    expect(callsTo("/v1/households/members/minor/delete")[0]?.body).toEqual({
      communitySlug: SLUG,
      personId: CHILD,
      version: 3,
    });
  });

  it("a version conflict shows the conflict message", async () => {
    install({
      "/v1/households/members/minor/delete": json(409, { code: "version_conflict" }),
    });
    const { onDone } = renderAction(remove);
    fireEvent.click(screen.getByRole("button", { name: "Delete child" }));
    expect(await screen.findByText(CHILD_VERSION_CONFLICT_CLOSE)).toBeTruthy();
    expect(onDone).not.toHaveBeenCalled();
  });

  it("pin 52: a late delete answer after a community switch calls nothing", async () => {
    const answer = deferred<Response>();
    install({ "/v1/households/members/minor/delete": () => answer.promise });
    const onDone = vi.fn();
    const view = render(
      <ChildActionDialog
        slug={SLUG}
        action={remove}
        households={[]}
        paged={false}
        onDone={onDone}
        onClose={vi.fn()}
        onPaymentRequired={vi.fn()}
        onRefused={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Delete child" }));
    view.rerender(
      <ChildActionDialog
        slug={OTHER_SLUG}
        action={remove}
        households={[]}
        paged={false}
        onDone={onDone}
        onClose={vi.fn()}
        onPaymentRequired={vi.fn()}
        onRefused={vi.fn()}
      />,
    );
    answer.resolve(json(200, {}));
    await act(async () => {});
    expect(onDone).not.toHaveBeenCalled();
  });
});

describe("Deleted children panel", () => {
  const DELETED_AT = "2026-12-01T03:00:00.000Z";
  const PURGE_AFTER = "2027-01-01T03:00:00.000Z";

  it("pin 53: the deleted-child panel shows no name, only the two dates", () => {
    // The answer carries a name and a label; neither may reach the screen.
    const items = parseDeletedChildren([
      {
        personId: CHILD,
        version: 2,
        deletedAt: DELETED_AT,
        purgeAfter: PURGE_AFTER,
        givenName: "Zephyrine",
        label: "Child 1",
      },
    ]);
    render(
      <DeletedChildrenPanel
        slug={SLUG}
        items={items ?? []}
        hideWrites={false}
        onRestored={vi.fn()}
        onPaymentRequired={vi.fn()}
      />,
    );

    const row = screen.getByText(/^Child \(deleted .+, erased on .+\)$/);
    expect(row.textContent).not.toContain("Zephyrine");
    expect(row.textContent).not.toContain("Child 1");
    expect(document.body.textContent).not.toContain("Zephyrine");
    expect(screen.getByRole("button", { name: /^Restore child/ })).toBeTruthy();
  });

  it("Restore child sends the version read, and reloads the family on success", async () => {
    const { callsTo } = install({
      "/v1/households/members/minor/restore": json(200, {}),
    });
    const onRestored = vi.fn();
    render(
      <DeletedChildrenPanel
        slug={SLUG}
        items={[{ personId: CHILD, version: 2, deletedAt: DELETED_AT, purgeAfter: PURGE_AFTER }]}
        hideWrites={false}
        onRestored={onRestored}
        onPaymentRequired={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: /^Restore child/ }));
    await waitFor(() => expect(onRestored).toHaveBeenCalledTimes(1));
    expect(callsTo("/v1/households/members/minor/restore")[0]?.body).toEqual({
      communitySlug: SLUG,
      personId: CHILD,
      version: 2,
    });
  });

  it("pin 52: a late restore answer after a community switch changes nothing", async () => {
    const answer = deferred<Response>();
    install({ "/v1/households/members/minor/restore": () => answer.promise });
    const onRestored = vi.fn();
    const item = { personId: CHILD, version: 2, deletedAt: DELETED_AT, purgeAfter: PURGE_AFTER };
    const view = render(
      <DeletedChildrenPanel
        slug={SLUG}
        items={[item]}
        hideWrites={false}
        onRestored={onRestored}
        onPaymentRequired={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: /^Restore child/ }));
    view.rerender(
      <DeletedChildrenPanel
        slug={OTHER_SLUG}
        items={[item]}
        hideWrites={false}
        onRestored={onRestored}
        onPaymentRequired={vi.fn()}
      />,
    );
    answer.resolve(json(200, {}));
    await act(async () => {});
    expect(onRestored).not.toHaveBeenCalled();
  });
});

const CLOSE_AND_REOPEN =
  "Someone else changed this child. Close this and open the family again to see the latest.";

describe("Deleted children: names that tell them apart (B2)", () => {
  const FIRST = "00000000-0000-4000-8000-000000000041";
  const SECOND = "00000000-0000-4000-8000-000000000042";
  const PURGE_AFTER = "2027-01-01T03:00:00.000Z";
  const SAME_DAY = "2026-12-01T03:00:00.000Z";
  const OTHER_DAY = "2026-12-05T03:00:00.000Z";

  it("pin B2a: two deleted children on one date get names with their position, 1 of 2 and 2 of 2", () => {
    render(
      <DeletedChildrenPanel
        slug={SLUG}
        items={[
          { personId: FIRST, version: 2, deletedAt: SAME_DAY, purgeAfter: PURGE_AFTER },
          { personId: SECOND, version: 2, deletedAt: SAME_DAY, purgeAfter: PURGE_AFTER },
        ]}
        hideWrites={false}
        onRestored={vi.fn()}
        onPaymentRequired={vi.fn()}
      />,
    );
    const day = formatFamilyDate(SAME_DAY);
    expect(
      screen.getByRole("button", { name: `Restore child deleted ${day}, 1 of 2` }),
    ).toBeTruthy();
    expect(
      screen.getByRole("button", { name: `Restore child deleted ${day}, 2 of 2` }),
    ).toBeTruthy();
  });

  it("pin B2b: two deleted children on different dates get names with their own dates", () => {
    render(
      <DeletedChildrenPanel
        slug={SLUG}
        items={[
          { personId: FIRST, version: 2, deletedAt: SAME_DAY, purgeAfter: PURGE_AFTER },
          { personId: SECOND, version: 2, deletedAt: OTHER_DAY, purgeAfter: PURGE_AFTER },
        ]}
        hideWrites={false}
        onRestored={vi.fn()}
        onPaymentRequired={vi.fn()}
      />,
    );
    const names = screen
      .getAllByRole("button")
      .map((button) => button.getAttribute("aria-label") ?? button.textContent)
      .filter((name) => name?.startsWith("Restore child"));
    expect(names).toEqual([
      `Restore child deleted ${formatFamilyDate(SAME_DAY)}`,
      `Restore child deleted ${formatFamilyDate(OTHER_DAY)}`,
    ]);
    expect(new Set(names).size).toBe(2);
  });
});

describe("Child conflict copy (B4)", () => {
  it("pin B4a: a delete conflict shows the close-and-reopen sentence and no Reload control", async () => {
    install({
      "/v1/households/members/minor/delete": json(409, { code: "version_conflict" }),
    });
    renderAction({ kind: "delete", child: CHILD_TARGET });
    fireEvent.click(screen.getByRole("button", { name: "Delete child" }));
    expect(await screen.findByText(CLOSE_AND_REOPEN)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Reload" })).toBeNull();
  });

  it("pin B4b: a restore conflict shows the close-and-reopen sentence and no Reload control", async () => {
    install({
      "/v1/households/members/minor/restore": json(409, { code: "version_conflict" }),
    });
    render(
      <DeletedChildrenPanel
        slug={SLUG}
        items={[
          {
            personId: CHILD,
            version: 2,
            deletedAt: "2026-12-01T03:00:00.000Z",
            purgeAfter: "2027-01-01T03:00:00.000Z",
          },
        ]}
        hideWrites={false}
        onRestored={vi.fn()}
        onPaymentRequired={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: /^Restore child/ }));
    expect(await screen.findByText(CLOSE_AND_REOPEN)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Reload" })).toBeNull();
  });

  it("pin B4c: a move conflict shows the close-and-reopen sentence and no Reload control", async () => {
    install({
      "/v1/households/read": json(200, {
        householdId: TARGET_FAMILY,
        version: 1,
        adults: [{ personId: TARGET_ADULT, givenName: "Bea", familyName: "Harbourne", version: 1 }],
      }),
      "/v1/households/members/minor/move": json(409, { code: "version_conflict" }),
    });
    const households = [
      {
        householdId: FAMILY,
        version: 1,
        label: "Clarke Family",
        adultCount: 1,
        status: "active" as const,
      },
      {
        householdId: TARGET_FAMILY,
        version: 1,
        label: "Harbourne Family",
        adultCount: 1,
        status: "active" as const,
      },
    ];
    renderAction({ kind: "move", child: CHILD_TARGET }, { households });
    fireEvent.change(screen.getByLabelText("Family to move to"), {
      target: { value: TARGET_FAMILY },
    });
    await screen.findByLabelText("Guardian in that family");
    fireEvent.click(screen.getByRole("button", { name: "Review move" }));
    fireEvent.click(screen.getByRole("button", { name: "Confirm move" }));
    expect(await screen.findByText(CLOSE_AND_REOPEN)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Reload" })).toBeNull();
  });
});
