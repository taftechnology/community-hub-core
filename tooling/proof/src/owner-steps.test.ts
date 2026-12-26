import type { Page } from "@playwright/test";
import { describe, expect, it, vi } from "vitest";

import {
  isStripeConnectUrl,
  openOwnerWindow,
  secondParishAnswers,
  type VisibleBrowser,
} from "./owner-steps.js";
import { stagingTarget, type SendRequest } from "./target.js";

const LINK = "https://connect.stripe.com/setup/e/acct_1/secretToken";
const ADMIN = "https://admin.staging.example.test";

function browser(failGoto = false) {
  const calls: string[] = [];
  const main = { url: () => at };
  let at = "about:blank";
  const listeners: Record<string, (frame?: unknown) => void> = {};
  const listen = (event: string, listener: (frame?: unknown) => void) => {
    listeners[event] = listener;
  };
  const page = {
    on: listen,
    mainFrame: () => main,
    goto: async (url: string) => {
      calls.push("goto");
      if (failGoto) {
        throw new Error(`navigation to ${url} failed`);
      }
      at = url;
    },
  } as unknown as Page;
  const opened: VisibleBrowser = {
    on: listen as never,
    newPage: async () => page,
    close: async () => void calls.push("close"),
  };
  return {
    calls,
    launch: vi.fn(async () => opened),
    move(url: string) {
      at = url;
      listeners.framenavigated?.(main);
    },
    emit: (event: "close" | "disconnected") => listeners[event]?.(),
  };
}

describe("the owner's window", () => {
  it("is opened on Stripe's set-up host only", async () => {
    expect(isStripeConnectUrl(LINK)).toBe(true);
    for (const bad of [
      "http://connect.stripe.com/setup",
      "https://connect.stripe.com.example/setup",
      "https://dashboard.stripe.com/setup",
      "https://user@connect.stripe.com/setup",
      "https://connect.stripe.com:444/setup",
      "https://giving.localhost/setup/x",
      "not an address",
    ]) {
      expect(isStripeConnectUrl(bad), bad).toBe(false);
      const w = browser();
      await expect(openOwnerWindow(bad, ADMIN, w.launch)).rejects.toThrow(
        "giving: the set-up address is not Stripe's",
      );
      expect(w.launch).not.toHaveBeenCalled();
    }
  });

  it("closes once it is back at the admin, and only once", async () => {
    const w = browser();
    const window = await openOwnerWindow(LINK, ADMIN, w.launch);
    w.move("https://connect.stripe.com/next");
    w.move(`${ADMIN}.example/`);
    expect(w.calls).toEqual(["goto"]);
    expect(window.isOpen()).toBe(true);
    w.move(`${ADMIN}/giving/settings`);
    expect(window.isOpen()).toBe(false);
    await window.close();
    expect(w.calls).toEqual(["goto", "close"]);
  });

  it.each(["close", "disconnected"] as const)("is not open after the owner's %s", async (event) => {
    const w = browser();
    const window = await openOwnerWindow(LINK, ADMIN, w.launch);
    w.emit(event);
    expect(window.isOpen()).toBe(false);
    expect(w.calls).toEqual(["goto", "close"]);
  });

  it("closes when the pause ends", async () => {
    const w = browser();
    const window = await openOwnerWindow(LINK, ADMIN, w.launch);
    await window.close();
    expect(window.isOpen()).toBe(false);
    expect(w.calls).toEqual(["goto", "close"]);
  });

  it("never repeats the address when it does not open", async () => {
    const w = browser(true);
    const error = await openOwnerWindow(LINK, ADMIN, w.launch).then(
      () => new Error("opened"),
      (caught: unknown) => caught as Error,
    );
    expect(error.message).toBe("giving: Stripe's set-up page did not open");
    expect(w.calls).toEqual(["goto", "close"]);
  });
});

describe("the second parish's home", () => {
  const answering = (status: number, text: string, seen: SendRequest[] = []) => ({
    ...stagingTarget,
    send: async (request: SendRequest) => {
      seen.push(request);
      return { status, text };
    },
  });

  it("is there when its own settings answer with success", async () => {
    const seen: SendRequest[] = [];
    const target = answering(200, '{"status":"success"}', seen);
    expect(await secondParishAnswers(target, "zone.test", "proof-0a1b2c3d-two")).toBe(true);
    expect(seen[0]?.url).toBe("https://proof-0a1b2c3d-two.zone.test/api/mobile-app/settings");
  });

  it.each([
    [404, "{}"],
    [200, '{"status":"failed"}'],
    [200, "<html>"],
  ])("is not there for %s %s", async (status, text) => {
    expect(await secondParishAnswers(answering(status, text), "zone.test", "s")).toBe(false);
  });
});
