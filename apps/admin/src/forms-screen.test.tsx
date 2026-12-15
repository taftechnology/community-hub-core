import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { BillingStatusContext } from "./billing-status";
import { CommunityProvider } from "./community";
import { FormsScreen } from "./forms-screen";
import { PeopleAccessContext } from "./people-access";
import { communitiesLoaded } from "./test-support/communities-list";
import { installCommunitiesList } from "./test-support/communities-list";
import {
  GET,
  installApi,
  json,
  LIST,
  listBody,
  makeDetail,
  makeForm,
  manager,
  OTHER_SLUG,
  SLUG,
} from "./test-support/forms-harness";

describe("FormsScreen", () => {
  beforeEach(() => {
    sessionStorage.clear();
    sessionStorage.setItem("community-hub.access-token", "test-token");
    sessionStorage.setItem("community-hub.community", SLUG);
  });
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  function mount() {
    const router = createMemoryRouter([{ path: "/forms", element: <FormsScreen /> }], {
      initialEntries: ["/forms"],
    });
    installCommunitiesList([SLUG, OTHER_SLUG]);
    render(
      <PeopleAccessContext.Provider value={{ access: manager }}>
        <CommunityProvider>
          <BillingStatusContext.Provider
            value={{
              status: {
                state: "ok",
                trial_end: null,
                grace_until: null,
                canView: true,
                canManage: true,
              },
              readiness: "ready",
              refresh: vi.fn(),
              returnMessage: null,
            }}
          >
            <RouterProvider router={router} />
          </BillingStatusContext.Provider>
        </CommunityProvider>
      </PeopleAccessContext.Provider>,
    );
  }

  it("Create form opens the builder on a new form, and Back to Forms returns to the list", async () => {
    const row = makeForm({ title: "Contact Us" });
    installApi({ [LIST]: () => json(200, listBody([row])) });
    mount();
    await communitiesLoaded();
    await screen.findByText("Contact Us");
    fireEvent.click(screen.getByRole("button", { name: "Create form" }));
    expect(await screen.findByRole("heading", { name: "New form" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Back to Forms" }));
    expect(await screen.findByText("Contact Us")).toBeTruthy();
  });

  it("Edit in a row menu opens the builder on that form", async () => {
    const row = makeForm({ title: "Contact Us" });
    const api = installApi({
      [LIST]: () => json(200, listBody([row])),
      [GET]: () => json(200, makeDetail({ id: row.id, title: "Contact Us" })),
    });
    mount();
    await communitiesLoaded();
    await screen.findByText("Contact Us");
    fireEvent.click(screen.getByRole("button", { name: "Actions for Contact Us" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Edit" }));
    expect(await screen.findByDisplayValue("Contact Us")).toBeTruthy();
    expect(api.bodies(GET)[0]).toMatchObject({ formId: row.id });
  });
});
