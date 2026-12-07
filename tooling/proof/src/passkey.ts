import type { Page } from "@playwright/test";

export interface VirtualPasskey {
  remove(): Promise<void>;
}

/** A CDP virtual authenticator on a page: ctap2, internal, resident keys, user verification on. */
export async function addVirtualPasskey(page: Page): Promise<VirtualPasskey> {
  const session = await page.context().newCDPSession(page);
  await session.send("WebAuthn.enable");
  const added = (await session.send("WebAuthn.addVirtualAuthenticator", {
    options: {
      protocol: "ctap2",
      transport: "internal",
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      automaticPresenceSimulation: true,
    },
  })) as { authenticatorId: string };
  return {
    async remove() {
      await session.send("WebAuthn.removeVirtualAuthenticator", {
        authenticatorId: added.authenticatorId,
      });
      await session.send("WebAuthn.disable");
      await session.detach();
    },
  };
}
