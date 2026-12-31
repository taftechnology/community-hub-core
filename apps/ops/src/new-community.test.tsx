import { fireEvent, screen, waitFor } from "@testing-library/react";
import axe from "axe-core";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  BAD_REQUEST_MESSAGE,
  COMMUNITY_TYPES_LOAD_ERROR_MESSAGE,
  FORBIDDEN_MESSAGE,
  NEW_COMMUNITY_BILLING_FAILED_NOTE,
  NEW_COMMUNITY_CREATED_EXISTING_MESSAGE,
  NEW_COMMUNITY_CREATED_NEW_MESSAGE,
  NEW_COMMUNITY_EMAIL_INVALID_MESSAGE,
  NEW_COMMUNITY_EMAIL_LABEL,
  NEW_COMMUNITY_EXISTING_BILLING_HINT,
  NEW_COMMUNITY_HEADING,
  NEW_COMMUNITY_INCOMPLETE_MESSAGE,
  NEW_COMMUNITY_LOST_MESSAGE,
  NEW_COMMUNITY_NAME_LABEL,
  NEW_COMMUNITY_NOT_FOUND_MESSAGE,
  NEW_COMMUNITY_ORG_NAME_LABEL,
  NEW_COMMUNITY_ORG_SLUG_LABEL,
  NEW_COMMUNITY_ORGANISATION_LABEL,
  NEW_COMMUNITY_OWNER_UNAVAILABLE_MESSAGE,
  NEW_COMMUNITY_PACK_LABEL,
  NEW_COMMUNITY_SETUP_LINK,
  NEW_COMMUNITY_SEVERAL_LABEL,
  NEW_COMMUNITY_SLUG_INVALID_MESSAGE,
  NEW_COMMUNITY_SLUG_LABEL,
  NEW_COMMUNITY_SLUG_TAKEN_MESSAGE,
  NEW_COMMUNITY_SUBMIT_LABEL,
  NEW_COMMUNITY_TYPE_LABEL,
  NEW_COMMUNITY_TYPE_UNKNOWN_MESSAGE,
  NO_COMMUNITY_TYPES_MESSAGE,
  PASSKEY_FAILED_MESSAGE,
  SESSION_ENDED_MESSAGE,
  SLUG_WARNING,
  TICKET_INVALID_MESSAGE,
  TICKET_LABEL,
  TRY_AGAIN_BUTTON_LABEL,
  UNAVAILABLE_MESSAGE,
} from "./messages.js";
import { renderAt, stubDeps, type StubRoutes } from "./test-support.js";

const OPTIONS_PATH = "/v1/ops/communities/create/options";
const CREATE_PATH = "/v1/ops/communities/create";

const OWNER_EMAIL = "owner@parish.example.test";
const TICKET = "SUP-1234";
const ORG_ID = "00000000-0000-4000-8000-0000000000a1";
const COMMUNITY_ID = "00000000-0000-4000-8000-0000000000b1";

const adminMe = { status: 200, body: { roles: ["platform_admin"] } };
const types = [
  {
    key: "church",
    label: "Parish / church",
    defaultVerticalPack: "faith-church",
    communityCount: 3,
  },
  { key: "school", label: "School", defaultVerticalPack: "faith-church", communityCount: 0 },
];
const directory = {
  organisations: [
    {
      id: ORG_ID,
      slug: "diocese-one",
      name: "Diocese One",
      kind: "explicit",
      region: "au",
      communities: [],
    },
  ],
  truncated: false,
};
const options = { challenge: "dGVzdC1jaGFsbGVuZ2U", rpId: "ops.example.test" };

function routes(create: StubRoutes[string], extra: StubRoutes = {}): StubRoutes {
  return {
    "GET /v1/ops/me": adminMe,
    "GET /v1/ops/directory": { status: 200, body: directory },
    "POST /v1/ops/community-types/list": { status: 200, body: types },
    [`POST ${OPTIONS_PATH}`]: { status: 200, body: options },
    [`POST ${CREATE_PATH}`]: create,
    ...extra,
  };
}

const createdNew = {
  status: 200,
  body: { organisationId: ORG_ID, communityId: COMMUNITY_ID, owner: "marked" },
};

async function openForm(deps: ReturnType<typeof stubDeps>) {
  const view = renderAt("#/communities/new", deps);
  await screen.findByRole("heading", { level: 1, name: NEW_COMMUNITY_HEADING });
  await screen.findByLabelText(NEW_COMMUNITY_TYPE_LABEL);
  return view;
}

function type(label: string, value: string) {
  fireEvent.change(screen.getByLabelText(label), { target: { value } });
}

function fillNew(overrides: { email?: string; ticket?: string } = {}) {
  type(NEW_COMMUNITY_ORG_NAME_LABEL, "Diocese Two");
  type(NEW_COMMUNITY_NAME_LABEL, "St Mary's Parish");
  type(NEW_COMMUNITY_EMAIL_LABEL, overrides.email ?? OWNER_EMAIL);
  type(TICKET_LABEL, overrides.ticket ?? TICKET);
}

function submit() {
  fireEvent.click(screen.getByRole("button", { name: NEW_COMMUNITY_SUBMIT_LABEL }));
}

function createCalls(deps: ReturnType<typeof stubDeps>) {
  return deps.calls.filter((c) => c.path === CREATE_PATH);
}

describe("New community screen: how the client pays", () => {
  afterEach(() => {
    history.replaceState(null, "", "#/");
    vi.restoreAllMocks();
  });

  const question = () => screen.queryByRole("group", { name: "How will this client pay?" });
  const choice = (name: string) => screen.getByRole("radio", { name }) as HTMLInputElement;

  it("asks for a new client, with By card chosen, and starts again at By card", async () => {
    const deps = stubDeps(routes(createdNew));
    await openForm(deps);
    expect(question()).not.toBeNull();
    expect(choice("By card").checked).toBe(true);
    expect(choice("By invoice").checked).toBe(false);
    fillNew();
    fireEvent.click(choice("By invoice"));
    submit();
    await screen.findByText(NEW_COMMUNITY_CREATED_NEW_MESSAGE);
    expect(createCalls(deps)[0]!.body).toMatchObject({ billingMode: "invoiced" });
    fireEvent.click(screen.getByRole("button", { name: NEW_COMMUNITY_HEADING }));
    expect(choice("By card").checked).toBe(true);
  });

  it.each([
    ["By invoice", "self_serve", "card"],
    ["By card", "invoiced", "invoice"],
  ])("says the stored way was kept when %s was sent", async (chosen, stored, word) => {
    const deps = stubDeps(
      routes({ status: 200, body: { ...createdNew.body, billingMode: stored } }),
    );
    await openForm(deps);
    fillNew();
    fireEvent.click(choice(chosen));
    submit();
    await screen.findByText(NEW_COMMUNITY_CREATED_NEW_MESSAGE);
    expect(
      screen.getByText(
        `This client is already set to pay by ${word}, so that wasn't changed. You can change it on the client's page.`,
      ),
    ).toBeTruthy();
  });

  it("says nothing more when the stored way is the one sent", async () => {
    const deps = stubDeps(
      routes({ status: 200, body: { ...createdNew.body, billingMode: "self_serve" } }),
    );
    await openForm(deps);
    fillNew();
    submit();
    await screen.findByText(NEW_COMMUNITY_CREATED_NEW_MESSAGE);
    expect(screen.queryByText(/already set to pay/)).toBeNull();
  });

  it("doesn't ask when the community is added to an existing organisation", async () => {
    await openForm(stubDeps(routes(createdNew)));
    await screen.findByRole("option", { name: "Diocese One (diocese-one)" });
    type(NEW_COMMUNITY_ORGANISATION_LABEL, ORG_ID);
    expect(question()).toBeNull();
  });
});

describe("New community screen", () => {
  afterEach(() => {
    history.replaceState(null, "", "#/");
    vi.restoreAllMocks();
  });

  it("shows the types loading, failed with Try again, and the empty message", async () => {
    let release!: (res: Response) => void;
    const pending = new Promise<Response>((resolve) => {
      release = resolve;
    });
    const loading = stubDeps(
      routes(createdNew, { "POST /v1/ops/community-types/list": () => pending }),
    );
    const first = renderAt("#/communities/new", loading);
    await screen.findByRole("heading", { level: 1, name: NEW_COMMUNITY_HEADING });
    await screen.findByRole("status");
    first.unmount();
    release(new Response("[]", { status: 200 }));

    const failing = stubDeps(
      routes(createdNew, {
        "POST /v1/ops/community-types/list": [{ status: 500 }, { status: 200, body: types }],
      }),
    );
    renderAt("#/communities/new", failing);
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toBe(COMMUNITY_TYPES_LOAD_ERROR_MESSAGE);
    fireEvent.click(screen.getByRole("button", { name: TRY_AGAIN_BUTTON_LABEL }));
    await screen.findByLabelText(NEW_COMMUNITY_TYPE_LABEL);
  });

  it("shows No community types when the list is empty", async () => {
    const deps = stubDeps(
      routes(createdNew, { "POST /v1/ops/community-types/list": { status: 200, body: [] } }),
    );
    renderAt("#/communities/new", deps);
    expect(await screen.findByText(NO_COMMUNITY_TYPES_MESSAGE)).not.toBeNull();
    expect(screen.queryByRole("button", { name: NEW_COMMUNITY_SUBMIT_LABEL })).toBeNull();
  });

  it("defaults to a new organisation and the church type, with its pack read-only", async () => {
    await openForm(stubDeps(routes(createdNew)));
    expect(
      (screen.getByLabelText(NEW_COMMUNITY_ORGANISATION_LABEL) as HTMLSelectElement).value,
    ).toBe("new");
    expect((screen.getByLabelText(NEW_COMMUNITY_TYPE_LABEL) as HTMLSelectElement).value).toBe(
      "church",
    );
    const pack = screen.getByLabelText(NEW_COMMUNITY_PACK_LABEL) as HTMLInputElement;
    expect(pack.value).toBe("faith-church");
    expect(pack.readOnly).toBe(true);
    expect(screen.getByLabelText(NEW_COMMUNITY_SEVERAL_LABEL)).not.toBeNull();
    expect((screen.getByLabelText(NEW_COMMUNITY_EMAIL_LABEL) as HTMLInputElement).type).toBe(
      "email",
    );
  });

  it("suggests slugs from the names, warns they cannot change, and stops suggesting once edited", async () => {
    await openForm(stubDeps(routes(createdNew)));
    type(NEW_COMMUNITY_ORG_NAME_LABEL, "Diocese of Two");
    type(NEW_COMMUNITY_NAME_LABEL, "St Mary's Parish");
    expect((screen.getByLabelText(NEW_COMMUNITY_ORG_SLUG_LABEL) as HTMLInputElement).value).toBe(
      "diocese-of-two",
    );
    expect((screen.getByLabelText(NEW_COMMUNITY_SLUG_LABEL) as HTMLInputElement).value).toBe(
      "st-mary-s-parish",
    );
    expect(screen.getAllByText(SLUG_WARNING).length).toBeGreaterThanOrEqual(1);
    expect(
      screen.getByLabelText(NEW_COMMUNITY_SLUG_LABEL).getAttribute("aria-describedby"),
    ).not.toBeNull();

    type(NEW_COMMUNITY_SLUG_LABEL, "st-mary");
    type(NEW_COMMUNITY_NAME_LABEL, "Another Name");
    expect((screen.getByLabelText(NEW_COMMUNITY_SLUG_LABEL) as HTMLInputElement).value).toBe(
      "st-mary",
    );
  });

  it("refuses to submit without a ticket: no passkey prompt, no request, error beside the field", async () => {
    const deps = stubDeps(routes(createdNew));
    await openForm(deps);
    fillNew({ ticket: "" });
    submit();

    const field = screen.getByLabelText(TICKET_LABEL);
    const error = await screen.findByText(TICKET_INVALID_MESSAGE);
    expect(field.getAttribute("aria-invalid")).toBe("true");
    expect(field.getAttribute("aria-describedby")).toContain(error.id);
    expect(document.activeElement).toBe(field);
    expect(deps.credentials.get).not.toHaveBeenCalled();
    expect(deps.calls.some((c) => c.path === OPTIONS_PATH)).toBe(false);
    expect(createCalls(deps)).toHaveLength(0);
  });

  it("refuses a bad email address and an empty name before any passkey prompt", async () => {
    const deps = stubDeps(routes(createdNew));
    await openForm(deps);
    fillNew({ email: "not-an-address" });
    submit();
    const field = screen.getByLabelText(NEW_COMMUNITY_EMAIL_LABEL);
    const error = await screen.findByText(NEW_COMMUNITY_EMAIL_INVALID_MESSAGE);
    expect(field.getAttribute("aria-describedby")).toContain(error.id);

    type(NEW_COMMUNITY_NAME_LABEL, "");
    submit();
    expect(deps.credentials.get).not.toHaveBeenCalled();
    expect(createCalls(deps)).toHaveLength(0);
  });

  it("creates a new organisation: passkey first, then the exact body, and the result without the address", async () => {
    const deps = stubDeps(routes(createdNew));
    await openForm(deps);
    fillNew();
    fireEvent.click(screen.getByLabelText(NEW_COMMUNITY_SEVERAL_LABEL));
    submit();

    const result = await screen.findByText(NEW_COMMUNITY_CREATED_NEW_MESSAGE);
    expect(deps.credentials.get).toHaveBeenCalledTimes(1);
    const calls = createCalls(deps);
    expect(calls).toHaveLength(1);
    const body = calls[0]!.body as Record<string, unknown>;
    expect(body).toMatchObject({
      organisation: { new: { name: "Diocese Two", slug: "diocese-two", several: true } },
      community: { name: "St Mary's Parish", slug: "st-mary-s-parish", typeKey: "church" },
      ownerEmail: OWNER_EMAIL,
      ticketReference: TICKET,
    });
    expect(Object.keys(body.assertion as object).sort()).toEqual([
      "authenticatorData",
      "clientDataJSON",
      "credentialId",
      "signature",
    ]);

    // The result links to the set-up code screen and the new organisation, and focus lands on it.
    const link = screen.getByRole("link", { name: NEW_COMMUNITY_SETUP_LINK });
    expect(link.getAttribute("href")).toBe("#/second-factor-setup-code");
    await waitFor(() => expect(document.activeElement).toBe(result.closest("[role=status]")));

    // The address is nowhere: not in the page text, not in any field, not in any link, not in a URL.
    expect(document.body.textContent).not.toContain(OWNER_EMAIL);
    expect(document.body.innerHTML).not.toContain(OWNER_EMAIL);
    for (const call of deps.calls) {
      expect(call.url).not.toContain(OWNER_EMAIL);
    }
    expect(history.length).toBeGreaterThan(0);
    expect(location.href).not.toContain(OWNER_EMAIL);
  });

  it("clears every field after a success, so starting again shows an empty form", async () => {
    const deps = stubDeps(routes(createdNew));
    await openForm(deps);
    fillNew();
    submit();
    await screen.findByText(NEW_COMMUNITY_CREATED_NEW_MESSAGE);
    fireEvent.click(screen.getByRole("button", { name: NEW_COMMUNITY_HEADING }));
    expect((screen.getByLabelText(NEW_COMMUNITY_EMAIL_LABEL) as HTMLInputElement).value).toBe("");
    expect((screen.getByLabelText(TICKET_LABEL) as HTMLInputElement).value).toBe("");
    expect((screen.getByLabelText(NEW_COMMUNITY_NAME_LABEL) as HTMLInputElement).value).toBe("");
  });

  it("adds a community to an existing organisation: no owner field, no address sent", async () => {
    const deps = stubDeps(
      routes({
        status: 200,
        body: { organisationId: ORG_ID, communityId: COMMUNITY_ID, owner: "none" },
      }),
    );
    await openForm(deps);
    await screen.findByRole("option", { name: "Diocese One (diocese-one)" });
    expect(screen.queryByText(NEW_COMMUNITY_EXISTING_BILLING_HINT)).toBeNull();
    type(NEW_COMMUNITY_ORGANISATION_LABEL, ORG_ID);
    // The billing sentence is tied to the organisation field.
    const hint = screen.getByText(NEW_COMMUNITY_EXISTING_BILLING_HINT);
    expect(
      screen.getByLabelText(NEW_COMMUNITY_ORGANISATION_LABEL).getAttribute("aria-describedby"),
    ).toContain(hint.id);
    expect(screen.queryByLabelText(NEW_COMMUNITY_EMAIL_LABEL)).toBeNull();
    expect(screen.queryByLabelText(NEW_COMMUNITY_ORG_NAME_LABEL)).toBeNull();
    expect(screen.queryByLabelText(NEW_COMMUNITY_SEVERAL_LABEL)).toBeNull();
    type(NEW_COMMUNITY_NAME_LABEL, "St John");
    type(TICKET_LABEL, TICKET);
    submit();

    await screen.findByText(NEW_COMMUNITY_CREATED_EXISTING_MESSAGE);
    const body = createCalls(deps)[0]!.body as Record<string, unknown>;
    expect(body.organisation).toEqual({ existingId: ORG_ID });
    expect("ownerEmail" in body).toBe(false);
    expect("billingMode" in body).toBe(false);
    expect(screen.queryByRole("link", { name: NEW_COMMUNITY_SETUP_LINK })).toBeNull();
    expect(screen.queryByText(NEW_COMMUNITY_BILLING_FAILED_NOTE)).toBeNull();
  });

  it("says the community was created and billing was not updated", async () => {
    const deps = stubDeps(
      routes({
        status: 200,
        body: {
          organisationId: ORG_ID,
          communityId: COMMUNITY_ID,
          owner: "none",
          billing: "failed",
        },
      }),
    );
    await openForm(deps);
    await screen.findByRole("option", { name: "Diocese One (diocese-one)" });
    type(NEW_COMMUNITY_ORGANISATION_LABEL, ORG_ID);
    type(NEW_COMMUNITY_NAME_LABEL, "St John");
    type(TICKET_LABEL, TICKET);
    submit();

    const note = await screen.findByText(NEW_COMMUNITY_BILLING_FAILED_NOTE);
    // True also when Stripe made the change and only its answer was lost.
    expect(note.textContent).toContain("may not have been updated");
    expect(note.textContent).toContain("if it shows a mismatch");
    expect(note.closest("[role=alert]")?.textContent).toContain(
      NEW_COMMUNITY_CREATED_EXISTING_MESSAGE,
    );
  });

  const errorCases: {
    name: string;
    answer: { status: number; body?: unknown };
    message: string;
    describes?: string;
  }[] = [
    {
      name: "slug_taken",
      answer: { status: 409, body: { error: "slug_taken" } },
      message: NEW_COMMUNITY_SLUG_TAKEN_MESSAGE,
      describes: NEW_COMMUNITY_SLUG_LABEL,
    },
    {
      name: "slug_invalid",
      answer: { status: 400, body: { error: "slug_invalid" } },
      message: NEW_COMMUNITY_SLUG_INVALID_MESSAGE,
      describes: NEW_COMMUNITY_SLUG_LABEL,
    },
    {
      name: "type_unknown",
      answer: { status: 400, body: { error: "type_unknown" } },
      message: NEW_COMMUNITY_TYPE_UNKNOWN_MESSAGE,
      describes: NEW_COMMUNITY_TYPE_LABEL,
    },
    {
      name: "owner_unavailable",
      answer: { status: 409, body: { error: "owner_unavailable" } },
      message: NEW_COMMUNITY_OWNER_UNAVAILABLE_MESSAGE,
      describes: NEW_COMMUNITY_EMAIL_LABEL,
    },
    {
      name: "incomplete",
      answer: { status: 500, body: { error: "incomplete" } },
      message: NEW_COMMUNITY_INCOMPLETE_MESSAGE,
    },
    {
      name: "unavailable",
      answer: { status: 503, body: { error: "unavailable" } },
      message: UNAVAILABLE_MESSAGE,
    },
    { name: "a bare 400", answer: { status: 400 }, message: BAD_REQUEST_MESSAGE },
    {
      name: "a stale passkey",
      answer: { status: 403, body: { error: "fresh_required" } },
      message: PASSKEY_FAILED_MESSAGE,
    },
    { name: "a forbidden role", answer: { status: 403 }, message: FORBIDDEN_MESSAGE },
  ];

  for (const testCase of errorCases) {
    it(`shows ${testCase.name} in the message and keeps the form so the same form can be sent again`, async () => {
      const deps = stubDeps(routes(testCase.answer));
      await openForm(deps);
      fillNew();
      submit();

      const alert = await screen.findByRole("alert");
      expect(alert.textContent).toBe(testCase.message);
      await waitFor(() => expect(document.activeElement).toBe(alert));
      if (testCase.describes) {
        const field = screen.getByLabelText(testCase.describes);
        expect(field.getAttribute("aria-invalid")).toBe("true");
        expect(field.getAttribute("aria-describedby")).toContain(alert.id);
      }
      // Nothing was created from the screen's point of view: the values are still there.
      expect((screen.getByLabelText(NEW_COMMUNITY_NAME_LABEL) as HTMLInputElement).value).toBe(
        "St Mary's Parish",
      );
      expect((screen.getByLabelText(NEW_COMMUNITY_EMAIL_LABEL) as HTMLInputElement).value).toBe(
        OWNER_EMAIL,
      );
      expect(screen.queryByRole("link", { name: NEW_COMMUNITY_SETUP_LINK })).toBeNull();
      // The address is in the field only, never in a message.
      expect(alert.textContent).not.toContain(OWNER_EMAIL);
    });
  }

  it("shows not_found for an organisation that went away", async () => {
    const deps = stubDeps(routes({ status: 404, body: { error: "not_found" } }));
    await openForm(deps);
    await screen.findByRole("option", { name: "Diocese One (diocese-one)" });
    type(NEW_COMMUNITY_ORGANISATION_LABEL, ORG_ID);
    type(NEW_COMMUNITY_NAME_LABEL, "St John");
    type(TICKET_LABEL, TICKET);
    submit();
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toBe(NEW_COMMUNITY_NOT_FOUND_MESSAGE);
  });

  it("says a lost answer is safe to send again, and keeps the form", async () => {
    const deps = stubDeps(
      routes(() => {
        throw new TypeError("network");
      }),
    );
    await openForm(deps);
    fillNew();
    submit();
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toBe(NEW_COMMUNITY_LOST_MESSAGE);
    expect((screen.getByLabelText(NEW_COMMUNITY_NAME_LABEL) as HTMLInputElement).value).toBe(
      "St Mary's Parish",
    );
  });

  it("does not post when the passkey prompt is cancelled", async () => {
    const deps = stubDeps(routes(createdNew));
    deps.credentials.get.mockRejectedValueOnce(new DOMException("cancelled", "NotAllowedError"));
    await openForm(deps);
    fillNew();
    submit();
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toBe(PASSKEY_FAILED_MESSAGE);
    expect(createCalls(deps)).toHaveLength(0);
  });

  it("ends the session when the create answers 401 after a refresh fails", async () => {
    const deps = stubDeps(
      routes({ status: 401 }, { "POST /v1/ops/session/refresh": { status: 401 } }),
    );
    await openForm(deps);
    fillNew();
    submit();
    await screen.findByRole("heading", { level: 1, name: "Sign in" });
    expect((await screen.findByRole("alert")).textContent).toBe(SESSION_ENDED_MESSAGE);
    expect(document.body.textContent).not.toContain(OWNER_EMAIL);
  });

  it("sends a platform_support operator back to the directory: the form is not theirs", async () => {
    const deps = stubDeps(
      routes(createdNew, {
        "GET /v1/ops/me": { status: 200, body: { roles: ["platform_support"] } },
      }),
    );
    renderAt("#/communities/new", deps);
    await screen.findByRole("heading", { level: 1, name: "Directory" });
    expect(screen.queryByLabelText(NEW_COMMUNITY_SLUG_LABEL)).toBeNull();
    expect(deps.calls.some((c) => c.path === OPTIONS_PATH)).toBe(false);
  });

  it("passes axe on the form, with field errors, with a server error and on the result", async () => {
    const options = { rules: { "color-contrast": { enabled: false } } };
    const deps = stubDeps(
      routes([{ status: 409, body: { error: "owner_unavailable" } }, createdNew]),
    );
    const { container } = await openForm(deps);
    let results = await axe.run(container, options);
    expect(results.violations).toEqual([]);

    submit();
    await screen.findByText(TICKET_INVALID_MESSAGE);
    results = await axe.run(container, options);
    expect(results.violations).toEqual([]);

    fillNew();
    submit();
    await screen.findByText(NEW_COMMUNITY_OWNER_UNAVAILABLE_MESSAGE);
    results = await axe.run(container, options);
    expect(results.violations).toEqual([]);

    submit();
    await screen.findByText(NEW_COMMUNITY_CREATED_NEW_MESSAGE);
    results = await axe.run(container, options);
    expect(results.violations).toEqual([]);
  }, 30_000);
});
