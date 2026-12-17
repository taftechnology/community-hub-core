import { describe, expect, it } from "vitest";

import { quickActions, type QuickActionBilling } from "./dashboard-actions";
import { defaultAccess, type PeopleAccess } from "./people-access";

const READY: QuickActionBilling = { readiness: "ready", state: "ok" };

function everything(): PeopleAccess {
  return {
    ...defaultAccess,
    permissions: {
      ...defaultAccess.permissions,
      "people.view": true,
      "people.manage": true,
      "events.manage": true,
      "notices.manage": true,
      "bulletins.manage": true,
      "service_times.manage": true,
      "enquiries.view": true,
    },
    entitlements: {
      ...defaultAccess.entitlements,
      "people.directory": true,
      "module.engagement": true,
      "module.forms": true,
    },
  };
}

function labelsOf(access: PeopleAccess, billing: QuickActionBilling, session = false): string[] {
  return quickActions(access, billing, session).map((action) => action.label);
}

describe("quickActions", () => {
  it("returns the six actions in canvas order when everything is granted", () => {
    expect(labelsOf(everything(), READY)).toEqual([
      "View all enquiries",
      "Create event",
      "Post notice",
      "Add bulletin",
      "Add contact",
      "Update Mass Times",
    ]);
  });

  it("routes each action to its screen, and the create actions ask that screen for a new record", () => {
    const actions = quickActions(everything(), READY, false);
    expect(actions.map((action) => [action.to, action.state])).toEqual([
      ["/enquiries", null],
      ["/engagement/events", { create: true }],
      ["/engagement/notices", { create: true }],
      ["/engagement/bulletins", { create: true }],
      ["/contacts", { create: true }],
      ["/engagement/service-times", null],
    ]);
  });

  it("gives nothing for a permission without its module", () => {
    const access = everything();
    access.entitlements["module.engagement"] = false;
    expect(labelsOf(access, READY)).toEqual(["View all enquiries", "Add contact"]);
  });

  it("drops enquiries and Add contact in an admin session, and keeps the engagement actions", () => {
    expect(labelsOf(everything(), READY, true)).toEqual([
      "Create event",
      "Post notice",
      "Add bulletin",
      "Update Mass Times",
    ]);
  });

  it("shows the create actions while billing cannot be read", () => {
    const labels = labelsOf(everything(), { readiness: "unavailable", state: undefined });
    expect(labels).toContain("Create event");
    expect(labels).toContain("Add contact");
  });
});
