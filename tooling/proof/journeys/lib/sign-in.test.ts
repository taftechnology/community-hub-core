import { describe, expect, it } from "vitest";

import { fakePage } from "./fake-page.js";
import { openSignIn, signOut } from "./sign-in.js";

const SIGN_IN_LINK = 'role(link,"Sign in to your account",exact)';
const EMAIL_FIELD = 'label("Email",exact)';

describe("openSignIn", () => {
  it("clicks the shell's Sign in link by its accessible name, then waits for the Email field", async () => {
    const { page, log } = fakePage();
    await openSignIn(page);
    expect(log).toEqual([`click ${SIGN_IN_LINK}`, `waitFor ${EMAIL_FIELD}`]);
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
