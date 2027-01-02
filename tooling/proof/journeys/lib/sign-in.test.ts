import { describe, expect, it } from "vitest";

import { fakePage } from "./fake-page.js";
import { openSignIn, signOut } from "./sign-in.js";

const EMAIL_FIELD = 'label("Email",exact)';

describe("openSignIn", () => {
  it("waits for the sign-in form the admin itself opens, and clicks nothing", async () => {
    const { page, log } = fakePage();
    await openSignIn(page);
    expect(log).toEqual([`waitFor ${EMAIL_FIELD}`]);
  });
});

describe("signOut", () => {
  it("waits for the admin's own load of /sign-in and then for the sign-in form, with no second navigation", async () => {
    const { page, log, setUrl } = fakePage({
      onClick: {
        'role(menuitem,"Sign out",exact)': () => {
          setUrl("https://admin.example.test/sign-in");
        },
      },
    });
    await signOut(page);
    expect(log).toEqual([
      // The screen finishes reading first, so its requests are not refused.
      "waitForLoadState",
      "waitForTimeout 2000",
      'click role(button,"Account",exact)',
      'click role(menuitem,"Sign out",exact)',
      "waitForURL",
      `waitFor ${EMAIL_FIELD}`,
    ]);
    expect(log).not.toContain("goto");
  });

  it("ends on the page the admin loaded, not on one it opened", async () => {
    const { page, setUrl } = fakePage({
      onClick: {
        'role(menuitem,"Sign out",exact)': () => {
          setUrl("https://admin.example.test/sign-in");
        },
      },
    });
    await signOut(page);
    expect(page.url()).toBe("https://admin.example.test/sign-in");
  });
});
