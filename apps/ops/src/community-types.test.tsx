import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import axe from "axe-core";
import { afterEach, describe, expect, it } from "vitest";

import {
  COMMUNITY_TYPES_ADD_DESCRIPTION,
  COMMUNITY_TYPES_ADD_HEADING,
  COMMUNITY_TYPES_ADD_LABEL,
  COMMUNITY_TYPES_ADDED_MESSAGE,
  COMMUNITY_TYPES_COLUMN_COUNT,
  COMMUNITY_TYPES_COLUMN_KEY,
  COMMUNITY_TYPES_COLUMN_LABEL,
  COMMUNITY_TYPES_COLUMN_PACK,
  COMMUNITY_TYPES_HEADING,
  COMMUNITY_TYPES_INTRO_MESSAGE,
  COMMUNITY_TYPES_KEY_INVALID_MESSAGE,
  COMMUNITY_TYPES_KEY_LABEL,
  COMMUNITY_TYPES_KEY_TAKEN_MESSAGE,
  COMMUNITY_TYPES_LABEL_INVALID_MESSAGE,
  COMMUNITY_TYPES_LABEL_LABEL,
  COMMUNITY_TYPES_LOAD_ERROR_MESSAGE,
  COMMUNITY_TYPES_PACK_LABEL,
  NO_COMMUNITY_TYPES_MESSAGE,
  TRY_AGAIN_BUTTON_LABEL,
} from "./messages.js";
import { renderAt, stubDeps, type StubRoutes } from "./test-support.js";

const LIST = "/v1/ops/community-types/list";
const CREATE = "/v1/ops/community-types/create";

const adminMe = { status: 200, body: { roles: ["platform_admin"] } };
const supportMe = { status: 200, body: { roles: ["platform_support"] } };
const types = [
  {
    key: "church",
    label: "Parish / church",
    defaultVerticalPack: "faith-church",
    communityCount: 3,
  },
  { key: "school", label: "School", defaultVerticalPack: "faith-church", communityCount: 0 },
];

function routes(
  list: StubRoutes[string],
  me: StubRoutes[string] = adminMe,
  create: StubRoutes[string] = { status: 201 },
): StubRoutes {
  return {
    "GET /v1/ops/me": me,
    [`POST ${LIST}`]: list,
    [`POST ${CREATE}`]: create,
  };
}

async function open(deps: ReturnType<typeof stubDeps>) {
  const view = renderAt("#/community-types", deps);
  await screen.findByRole("heading", { level: 1, name: COMMUNITY_TYPES_HEADING });
  return view;
}

describe("Community types screen", () => {
  afterEach(() => {
    history.replaceState(null, "", "#/");
  });

  it("is reachable from the navigation for any signed-in operator", async () => {
    const deps = stubDeps({
      ...routes({ status: 200, body: types }, supportMe),
      "GET /v1/ops/directory": { status: 200, body: { organisations: [], truncated: false } },
    });
    renderAt("#/", deps);
    const link = await screen.findByRole("link", { name: COMMUNITY_TYPES_HEADING });
    expect(link.getAttribute("href")).toBe("#/community-types");
    fireEvent.click(link);
    await screen.findByRole("heading", { level: 1, name: COMMUNITY_TYPES_HEADING });
  });

  it("lists key, label, default pack and the number of communities", async () => {
    await open(stubDeps(routes({ status: 200, body: types })));
    const table = await screen.findByRole("table");
    for (const name of [
      COMMUNITY_TYPES_COLUMN_KEY,
      COMMUNITY_TYPES_COLUMN_LABEL,
      COMMUNITY_TYPES_COLUMN_PACK,
      COMMUNITY_TYPES_COLUMN_COUNT,
    ]) {
      expect(within(table).getByRole("columnheader", { name })).not.toBeNull();
    }
    const rows = within(table).getAllByRole("row");
    expect(rows).toHaveLength(3);
    expect(within(rows[1]!).getByText("church")).not.toBeNull();
    expect(within(rows[1]!).getByText("Parish / church")).not.toBeNull();
    expect(within(rows[1]!).getByText("faith-church")).not.toBeNull();
    expect(within(rows[1]!).getByText("3")).not.toBeNull();
    expect(within(rows[2]!).getByText("0")).not.toBeNull();
  });

  it("puts the list in a panel and Add a type in a panel beside it", async () => {
    await open(stubDeps(routes({ status: 200, body: types })));
    const table = await screen.findByRole("table");
    const add = await screen.findByRole("heading", { level: 2, name: COMMUNITY_TYPES_ADD_HEADING });
    const listPanel = table.closest("[data-slot=panel]");
    const addPanel = add.closest("[data-slot=panel]");
    expect(listPanel).not.toBeNull();
    expect(addPanel).not.toBeNull();
    expect(addPanel).not.toBe(listPanel);
    expect(listPanel?.parentElement).toBe(addPanel?.parentElement);
    expect(
      within(addPanel as HTMLElement).getByLabelText(COMMUNITY_TYPES_KEY_LABEL),
    ).not.toBeNull();
  });

  it("titles the list with its count and describes Add a type", async () => {
    await open(stubDeps(routes({ status: 200, body: types })));
    await screen.findByRole("table");
    expect(
      screen.getByRole("heading", { level: 2, name: `Types (${types.length})` }),
    ).not.toBeNull();
    expect(screen.getByText(COMMUNITY_TYPES_INTRO_MESSAGE)).not.toBeNull();
    const add = screen.getByRole("heading", { level: 2, name: COMMUNITY_TYPES_ADD_HEADING });
    expect(add.closest("[data-slot=panel-head]")?.textContent).toContain(
      COMMUNITY_TYPES_ADD_DESCRIPTION,
    );
    const button = screen.getByRole("button", { name: COMMUNITY_TYPES_ADD_LABEL });
    expect(button.querySelector("svg")).not.toBeNull();
  });

  it("shows loading, the empty message, and an error with Try again", async () => {
    let release!: (res: Response) => void;
    const pending = new Promise<Response>((resolve) => {
      release = resolve;
    });
    const loading = renderAt("#/community-types", stubDeps(routes(() => pending)));
    await screen.findByRole("status");
    loading.unmount();
    release(new Response("[]", { status: 200 }));

    const empty = await open(stubDeps(routes({ status: 200, body: [] })));
    expect(await screen.findByText(NO_COMMUNITY_TYPES_MESSAGE)).not.toBeNull();
    expect(screen.queryByRole("table")).toBeNull();
    empty.unmount();

    await open(stubDeps(routes([{ status: 500 }, { status: 200, body: types }])));
    expect((await screen.findByRole("alert")).textContent).toBe(COMMUNITY_TYPES_LOAD_ERROR_MESSAGE);
    fireEvent.click(screen.getByRole("button", { name: TRY_AGAIN_BUTTON_LABEL }));
    await screen.findByRole("table");
  });

  it("gives a platform_support operator the list and no add form", async () => {
    await open(stubDeps(routes({ status: 200, body: types }, supportMe)));
    await screen.findByRole("table");
    expect(screen.queryByLabelText(COMMUNITY_TYPES_KEY_LABEL)).toBeNull();
    expect(screen.queryByRole("button", { name: COMMUNITY_TYPES_ADD_LABEL })).toBeNull();
  });

  it("adds a type, shows it added and reads the list again", async () => {
    const deps = stubDeps(
      routes([
        { status: 200, body: types },
        {
          status: 200,
          body: [
            ...types,
            {
              key: "school-two",
              label: "School two",
              defaultVerticalPack: "faith-church",
              communityCount: 0,
            },
          ],
        },
      ]),
    );
    await open(deps);
    await screen.findByRole("table");
    fireEvent.change(screen.getByLabelText(COMMUNITY_TYPES_KEY_LABEL), {
      target: { value: "school-two" },
    });
    fireEvent.change(screen.getByLabelText(COMMUNITY_TYPES_LABEL_LABEL), {
      target: { value: "School two" },
    });
    fireEvent.click(screen.getByRole("button", { name: COMMUNITY_TYPES_ADD_LABEL }));
    await screen.findByText(COMMUNITY_TYPES_ADDED_MESSAGE);
    expect(deps.calls.find((c) => c.path === CREATE)!.body).toEqual({
      key: "school-two",
      label: "School two",
      defaultVerticalPack: "faith-church",
    });
    await screen.findByText("school-two");
    expect((screen.getByLabelText(COMMUNITY_TYPES_KEY_LABEL) as HTMLInputElement).value).toBe("");
  });

  it("refuses a bad key or label beside the field, without calling the API", async () => {
    const deps = stubDeps(routes({ status: 200, body: types }));
    await open(deps);
    await screen.findByRole("table");
    fireEvent.change(screen.getByLabelText(COMMUNITY_TYPES_KEY_LABEL), {
      target: { value: "Bad Key" },
    });
    fireEvent.click(screen.getByRole("button", { name: COMMUNITY_TYPES_ADD_LABEL }));
    const error = await screen.findByText(COMMUNITY_TYPES_KEY_INVALID_MESSAGE);
    const field = screen.getByLabelText(COMMUNITY_TYPES_KEY_LABEL);
    expect(field.getAttribute("aria-describedby")).toContain(error.id);
    expect(document.activeElement).toBe(field);

    fireEvent.change(field, { target: { value: "good-key" } });
    fireEvent.click(screen.getByRole("button", { name: COMMUNITY_TYPES_ADD_LABEL }));
    await screen.findByText(COMMUNITY_TYPES_LABEL_INVALID_MESSAGE);
    expect(deps.calls.some((c) => c.path === CREATE)).toBe(false);
  });

  it("shows a taken key beside the key field and moves focus there", async () => {
    const deps = stubDeps(
      routes({ status: 200, body: types }, adminMe, { status: 409, body: { error: "key_taken" } }),
    );
    await open(deps);
    await screen.findByRole("table");
    fireEvent.change(screen.getByLabelText(COMMUNITY_TYPES_KEY_LABEL), {
      target: { value: "church" },
    });
    fireEvent.change(screen.getByLabelText(COMMUNITY_TYPES_LABEL_LABEL), {
      target: { value: "Church" },
    });
    fireEvent.click(screen.getByRole("button", { name: COMMUNITY_TYPES_ADD_LABEL }));
    const error = await screen.findByText(COMMUNITY_TYPES_KEY_TAKEN_MESSAGE);
    const field = screen.getByLabelText(COMMUNITY_TYPES_KEY_LABEL);
    expect(field.getAttribute("aria-describedby")).toContain(error.id);
    await waitFor(() => expect(document.activeElement).toBe(field));
    expect(screen.getByLabelText(COMMUNITY_TYPES_PACK_LABEL)).not.toBeNull();
  });

  it("passes axe on the list, the form, a message and an error", async () => {
    const options = { rules: { "color-contrast": { enabled: false } } };
    const deps = stubDeps(
      routes({ status: 200, body: types }, adminMe, [
        { status: 201 },
        { status: 409, body: { error: "key_taken" } },
      ]),
    );
    const { container } = await open(deps);
    await screen.findByRole("table");
    let results = await axe.run(container, options);
    expect(results.violations).toEqual([]);

    fireEvent.change(screen.getByLabelText(COMMUNITY_TYPES_KEY_LABEL), {
      target: { value: "school-two" },
    });
    fireEvent.change(screen.getByLabelText(COMMUNITY_TYPES_LABEL_LABEL), {
      target: { value: "Two" },
    });
    fireEvent.click(screen.getByRole("button", { name: COMMUNITY_TYPES_ADD_LABEL }));
    await screen.findByText(COMMUNITY_TYPES_ADDED_MESSAGE);
    results = await axe.run(container, options);
    expect(results.violations).toEqual([]);

    fireEvent.change(screen.getByLabelText(COMMUNITY_TYPES_KEY_LABEL), {
      target: { value: "church" },
    });
    fireEvent.change(screen.getByLabelText(COMMUNITY_TYPES_LABEL_LABEL), {
      target: { value: "Church" },
    });
    fireEvent.click(screen.getByRole("button", { name: COMMUNITY_TYPES_ADD_LABEL }));
    await screen.findByText(COMMUNITY_TYPES_KEY_TAKEN_MESSAGE);
    results = await axe.run(container, options);
    expect(results.violations).toEqual([]);
  });
});
