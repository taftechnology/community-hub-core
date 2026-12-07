import { describe, expect, it } from "vitest";

import { FAKE_ADMIN_URL, fakeContext } from "./fake-context.js";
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
  it("waits for the admin's own load of /sign-in, comes back by the root, and opens the form", async () => {
    const { page, log, setUrl } = fakePage({
      onClick: {
        'role(menuitem,"Sign out",exact)': () => {
          setUrl("https://admin.example.test/sign-in");
        },
      },
    });
    await signOut(page, fakeContext());
    expect(log).toEqual([
      'click role(button,"Account",exact)',
      'click role(menuitem,"Sign out",exact)',
      "waitForURL",
      "goto",
      `click ${SIGN_IN_LINK}`,
      `waitFor ${EMAIL_FIELD}`,
    ]);
  });

  it("opens only the admin root, never the path it left by", async () => {
    const { page, setUrl } = fakePage();
    setUrl("https://admin.example.test/sign-in");
    await signOut(page, fakeContext());
    expect(page.url()).toBe(FAKE_ADMIN_URL);
  });
});
