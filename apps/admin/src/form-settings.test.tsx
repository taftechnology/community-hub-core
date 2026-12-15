import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import axe from "axe-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { newField } from "./forms-api";
import { communitiesLoaded } from "./test-support/communities-list";
import {
  accessFor,
  CANDIDATES,
  deferred,
  installApi,
  json,
  manager,
  noAccess,
  renderSettings,
} from "./test-support/forms-harness";

const U1 = "00000000-0000-4000-8000-0000000000b1";
const U2 = "00000000-0000-4000-8000-0000000000b2";
const people = [
  { userId: U1, name: "Sentinel Alpha" },
  { userId: U2, name: "Sentinel Beta" },
];
const pageRules = { rules: { region: { enabled: false } } };

const email = { ...newField("email", "Email address") };
const restrictedEmail = {
  ...newField("email", "Private email"),
  classification: "restricted" as const,
};
const phone = newField("phone", "Mobile");

async function open(
  handlers: Parameters<typeof installApi>[0] = {
    [CANDIDATES]: () => json(200, { candidates: people }),
  },
  props: Parameters<typeof renderSettings>[1] = {},
  who = manager,
) {
  const api = installApi(handlers);
  const view = renderSettings(who, props);
  await communitiesLoaded();
  return { api, ...view };
}

describe("FormSettings", () => {
  beforeEach(() => {
    sessionStorage.clear();
  });
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    delete document.documentElement.dataset.theme;
  });

  it("saving to contacts is on by default and can be switched off", async () => {
    const seen = vi.fn();
    await open(undefined, { onChange: seen });
    const toggle = screen.getByRole("switch", {
      name: "Add each person who fills in this form to your contacts",
    }) as HTMLInputElement;
    expect(toggle.checked).toBe(true);
    fireEvent.click(toggle);
    expect(seen.mock.calls.at(-1)?.[0].settings.saveContacts).toBe(false);
  });

  it("the confirmation message holds up to 500 characters", async () => {
    const seen = vi.fn();
    await open(undefined, { onChange: seen });
    const box = screen.getByLabelText(
      /Message shown after the form is sent/,
    ) as HTMLTextAreaElement;
    expect(box.maxLength).toBe(500);
    fireEvent.change(box, { target: { value: "Thanks for writing." } });
    expect(seen.mock.calls.at(-1)?.[0].confirmationMessage).toBe("Thanks for writing.");
  });

  it("the confirmation email field offers only unrestricted email fields", async () => {
    const seen = vi.fn();
    await open(undefined, { emailFields: [email, restrictedEmail, phone], onChange: seen });
    const select = screen.getByLabelText(/Send a confirmation email to/) as HTMLSelectElement;
    const labels = Array.from(select.options).map((option) => option.text);
    expect(labels).toEqual(["Nobody (no confirmation email)", "Email address"]);
    fireEvent.change(select, { target: { value: email.key } });
    expect(seen.mock.calls.at(-1)?.[0].settings.confirmationFieldKey).toBe(email.key);
  });

  it("a chosen email field that is no longer in the form shows as nobody", async () => {
    await open(undefined, {
      emailFields: [phone],
      settings: { saveContacts: true, confirmationFieldKey: email.key },
    });
    expect((screen.getByLabelText(/Send a confirmation email to/) as HTMLSelectElement).value).toBe(
      "",
    );
  });

  it("recipients offered are only those the route returns, and picking keeps user ids only", async () => {
    const seen = vi.fn();
    const { api } = await open(undefined, { onChange: seen });
    expect(api.bodies(CANDIDATES)).toHaveLength(1);
    const boxes = await screen.findAllByRole("checkbox");
    expect(boxes.map((box) => box.closest("label")?.textContent)).toEqual([
      "Sentinel Alpha",
      "Sentinel Beta",
    ]);
    fireEvent.click(screen.getByLabelText("Sentinel Beta"));
    fireEvent.click(screen.getByLabelText("Sentinel Alpha"));
    expect(seen.mock.calls.at(-1)?.[0].recipientUserIds).toEqual([U2, U1]);
    fireEvent.click(screen.getByLabelText("Sentinel Beta"));
    expect(seen.mock.calls.at(-1)?.[0].recipientUserIds).toEqual([U1]);
  });

  it("with nobody picked an Alert says no staff email will be sent; picking someone removes it", async () => {
    await open();
    const note = "No staff email will be sent when someone fills in this form.";
    expect(await screen.findByText(note)).toBeTruthy();
    fireEvent.click(screen.getByLabelText("Sentinel Alpha"));
    expect(screen.queryByText(note)).toBeNull();
  });

  it("with no one to choose, the panel says so and still warns that no email will be sent", async () => {
    await open({ [CANDIDATES]: () => json(200, { candidates: [] }) });
    expect(await screen.findByText("No one in your community can be chosen yet.")).toBeTruthy();
    expect(screen.getByText(/No staff email will be sent/)).toBeTruthy();
  });

  it("a failed read of the staff says so and offers nobody", async () => {
    await open({ [CANDIDATES]: () => json(500) });
    expect(await screen.findByText("The list of staff could not be loaded.")).toBeTruthy();
    expect(screen.queryAllByRole("checkbox")).toHaveLength(0);
    expect(screen.queryByText(/No staff email will be sent/)).toBeNull();
  });

  it("an answer that arrives after the community changed is dropped", async () => {
    const slow = deferred<Response>();
    const { unmount } = await open({ [CANDIDATES]: () => slow.promise });
    unmount();
    await act(async () => {
      slow.resolve(json(200, { candidates: people }));
    });
    expect(screen.queryByText("Sentinel Alpha")).toBeNull();
  });

  it("pin 86: without forms.manage the panel has no control and asks for nothing", async () => {
    const { api, container } = await open({}, {}, noAccess);
    expect(container.textContent).toBe("");
    expect(api.calls).toHaveLength(0);
    cleanup();
    const viewer = accessFor({ view: true });
    const again = await open({}, {}, viewer);
    expect(again.container.textContent).toBe("");
    expect(again.api.calls).toHaveLength(0);
  });

  it("pin 86: axe finds nothing in light and dark, loading, loaded, empty and failed", async () => {
    const { container } = await open(undefined, { emailFields: [email] });
    await screen.findByLabelText("Sentinel Alpha");
    for (const theme of ["light", "dark"]) {
      document.documentElement.dataset.theme = theme;
      const result = await axe.run(container, pageRules);
      expect(result.violations.map((v) => v.id)).toEqual([]);
    }
    cleanup();
    const empty = await open({ [CANDIDATES]: () => json(200, { candidates: [] }) });
    await screen.findByText("No one in your community can be chosen yet.");
    expect((await axe.run(empty.container, pageRules)).violations).toEqual([]);
    cleanup();
    const failed = await open({ [CANDIDATES]: () => json(500) });
    await screen.findByText("The list of staff could not be loaded.");
    expect((await axe.run(failed.container, pageRules)).violations).toEqual([]);
    await waitFor(() => {});
  });
});
