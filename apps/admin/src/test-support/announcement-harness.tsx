import { act, fireEvent, screen } from "@testing-library/react";
import type { AnnouncementState } from "@community-hub/contracts/announcements";
import axe from "axe-core";
import { expect, vi } from "vitest";

import type { PeopleAccess } from "../people-access";
import { json } from "./notices-harness";

export const COUNT = "/v1/announcements/audience-count";
export const CONTACTS = "/v1/people/list";
export const GROUPS = "/v1/groups/list";
export const ASK = "Email 214 people?";
export const COUNT_FAILED =
  "We couldn't count who would be emailed, so nothing was saved. Try again.";

export const ID_A = "00000000-0000-4000-8000-00000000000a";
export const ID_B = "00000000-0000-4000-8000-00000000000b";

export function accessWith(
  over: {
    email?: boolean;
    view?: boolean;
    support?: boolean;
    send?: boolean;
    approve?: boolean;
    push?: boolean;
  } = {},
): PeopleAccess {
  const {
    email = true,
    view = true,
    support = false,
    send = true,
    approve = true,
    push = false,
  } = over;
  return {
    permissions: {
      "people.view": view,
      "people.manage": false,
      "people.restricted.read": false,
      "people.delete": false,
      "service_times.manage": false,
      "bulletins.manage": true,
      "notices.manage": true,
      "notices.approve": approve,
      "events.manage": true,
      "broadcasts.send": send,
    },
    entitlements: {
      "people.directory": true,
      "people.households": true,
      "module.engagement": true,
      "communications.email": email,
      "communications.push": push,
    },
    userId: null,
    roles: { communityAdmin: false, orgOwner: false, orgAdmin: false },
    suspended: false,
    ...(support ? { supportSession: { communityName: "Test Parish" } } : {}),
  };
}

export function stateOf(over: Partial<AnnouncementState> = {}): AnnouncementState {
  return {
    email: false,
    canChange: true,
    sendingEnabled: true,
    audience: { audience: "everyone" },
    progress: { state: "off" },
    push: {
      on: false,
      canChange: true,
      sendingEnabled: true,
      audience: { audience: "everyone" },
      progress: { state: "off" },
    },
    ...over,
  };
}

export const counted =
  (recipients = 214, unsubscribed = 3, sendingEnabled = true) =>
  () =>
    json(200, { recipients, unsubscribed, sendingEnabled });

export function pushOf(over: Partial<AnnouncementState["push"]> = {}): AnnouncementState["push"] {
  return { ...stateOf().push, ...over };
}

/** The count of either channel: the body says which. */
export const bothCounted =
  (options: { recipients?: number; phones?: number; pushSending?: boolean } = {}) =>
  (body: Record<string, unknown>) =>
    body.channel === "push"
      ? json(200, {
          phones: options.phones ?? 84,
          sendingEnabled: options.pushSending ?? true,
        })
      : json(200, {
          recipients: options.recipients ?? 214,
          unsubscribed: 0,
          sendingEnabled: true,
        });

export const pushSwitch = () =>
  screen.getByRole("switch", { name: "Notify people in the app" }) as HTMLInputElement;

export async function settle(): Promise<void> {
  for (let i = 0; i < 4; i += 1) {
    await act(async () => {
      await vi.dynamicImportSettled();
    });
  }
}

export const emailSwitch = () =>
  screen.getByRole("switch", { name: "Email this to your community" }) as HTMLInputElement;

export async function turnOn(): Promise<void> {
  fireEvent.click(emailSwitch());
  await settle();
}

export async function click(name: string | RegExp): Promise<void> {
  fireEvent.click(screen.getByRole("button", { name }));
  await settle();
}

export async function noViolations(): Promise<void> {
  const results = await axe.run(document.body, {
    rules: { "color-contrast": { enabled: false }, region: { enabled: false } },
  });
  expect(results.violations.map((v) => v.id)).toEqual([]);
}
