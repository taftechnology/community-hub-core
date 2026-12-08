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

describe("passkey export and import", () => {
  it("exports the credentials with WebAuthn.getCredentials", async () => {
    const calls: { method: string; params?: unknown }[] = [];
    const credential = {
      credentialId: "Y3JlZA==",
      isResidentCredential: true,
      rpId: "admin.example.invalid",
      privateKey: "a2V5",
      userHandle: "dXNlcg==",
      signCount: 1,
    };
    const session = {
      send: (method: string, params?: unknown) => {
        calls.push({ method, params });
        if (method === "WebAuthn.addVirtualAuthenticator") {
          return Promise.resolve({ authenticatorId: "auth-1" });
        }
        if (method === "WebAuthn.getCredentials") {
          return Promise.resolve({ credentials: [credential] });
        }
        return Promise.resolve({});
      },
      detach: () => Promise.resolve(),
    };
    const page = {
      context: () => ({ newCDPSession: () => Promise.resolve(session) }),
    } as unknown as Page;
    const passkey = await addVirtualPasskey(page);
    expect(await passkey.export()).toEqual([credential]);
    expect(calls.at(-1)).toEqual({
      method: "WebAuthn.getCredentials",
      params: { authenticatorId: "auth-1" },
    });
  });

  it("imports saved credentials with WebAuthn.addCredential", async () => {
    const { page, calls } = fakePage();
    const credential = {
      credentialId: "Y3JlZA==",
      isResidentCredential: true,
      rpId: "admin.example.invalid",
      privateKey: "a2V5",
      userHandle: "dXNlcg==",
      signCount: 1,
    };
    await addVirtualPasskey(page, [credential]);
    expect(calls.map((c) => c.method)).toEqual([
      "WebAuthn.enable",
      "WebAuthn.addVirtualAuthenticator",
      "WebAuthn.addCredential",
    ]);
    expect(calls[2]?.params).toEqual({ authenticatorId: "auth-1", credential });
  });
});
