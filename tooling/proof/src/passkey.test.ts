import type { Page } from "@playwright/test";
import { describe, expect, it } from "vitest";

import { addVirtualPasskey } from "./passkey.js";

function fakePage() {
  const calls: { method: string; params?: unknown }[] = [];
  let detached = false;
  const session = {
    send: (method: string, params?: unknown) => {
      calls.push({ method, params });
      return Promise.resolve(
        method === "WebAuthn.addVirtualAuthenticator" ? { authenticatorId: "auth-1" } : {},
      );
    },
    detach: () => {
      detached = true;
      return Promise.resolve();
    },
  };
  const page = {
    context: () => ({ newCDPSession: () => Promise.resolve(session) }),
  } as unknown as Page;
  return { page, calls, isDetached: () => detached };
}

describe("virtual passkey", () => {
  it("adds a ctap2 internal authenticator with resident keys and verified user verification", async () => {
    const { page, calls } = fakePage();
    await addVirtualPasskey(page);
    expect(calls.map((c) => c.method)).toEqual([
      "WebAuthn.enable",
      "WebAuthn.addVirtualAuthenticator",
    ]);
    expect(calls[1]?.params).toEqual({
      options: {
        protocol: "ctap2",
        transport: "internal",
        hasResidentKey: true,
        hasUserVerification: true,
        isUserVerified: true,
        automaticPresenceSimulation: true,
      },
    });
  });

  it("removes the authenticator and detaches", async () => {
    const { page, calls, isDetached } = fakePage();
    const passkey = await addVirtualPasskey(page);
    await passkey.remove();
    const last = calls.slice(-2);
    expect(last.map((c) => c.method)).toEqual([
      "WebAuthn.removeVirtualAuthenticator",
      "WebAuthn.disable",
    ]);
    expect(last[0]?.params).toEqual({ authenticatorId: "auth-1" });
    expect(isDetached()).toBe(true);
  });
});
