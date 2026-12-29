import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { takeReturnPath } from "./return-path";
import { SHELL_PATHS } from "./routes";
import { router, Shell } from "./shell";

// The link in the staff email about a new order, opened by someone who is signed out.

const ID = "00000000-0000-4000-8000-000000000012";

beforeEach(async () => {
  sessionStorage.clear();
  await router.navigate("/");
});
afterEach(() => {
  cleanup();
  sessionStorage.clear();
  vi.restoreAllMocks();
});

describe("the link to an order", () => {
  it("is a page of the admin", () => {
    expect(SHELL_PATHS).toContain("/shop/orders");
    expect(SHELL_PATHS).toContain("/shop/orders/:id");
  });

  it("asks for sign-in and comes back to the order", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(() => {
      throw new Error("fetch called");
    });
    await router.navigate(`/shop/orders/${ID}`);
    render(<Shell />);
    expect(await screen.findByRole("heading", { name: "Sign in", level: 1 })).toBeTruthy();
    expect(takeReturnPath()).toBe(`/shop/orders/${ID}`);
  });
});
