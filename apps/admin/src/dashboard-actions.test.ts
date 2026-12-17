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

type GrantKey = keyof PeopleAccess["permissions"] | keyof PeopleAccess["entitlements"];

// The keys each Quick Action needs of its own. The four engagement actions also need
// module.engagement, which they share, so the cases below keep it granted.
const QUICK_ACTIONS: readonly { label: string; own: readonly GrantKey[] }[] = [
  { label: "View all enquiries", own: ["module.forms", "enquiries.view"] },
  { label: "Create event", own: ["events.manage"] },
  { label: "Post notice", own: ["notices.manage"] },
  { label: "Add bulletin", own: ["bulletins.manage"] },
  { label: "Add contact", own: ["people.directory", "people.view", "people.manage"] },
  { label: "Update Mass Times", own: ["service_times.manage"] },
];

function setGrant(access: PeopleAccess, key: GrantKey, value: boolean): void {
  const bag: Record<string, boolean | undefined> =
    key in access.permissions ? access.permissions : access.entitlements;
  bag[key] = value;
}

function grantOnly(keys: readonly GrantKey[]): PeopleAccess {
  const access: PeopleAccess = {
    ...defaultAccess,
    permissions: { ...defaultAccess.permissions },
    entitlements: { ...defaultAccess.entitlements },
  };
  for (const key of keys) {
    setGrant(access, key, true);
  }
  return access;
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

  it("dash pin 37: each Quick Action needs its own permission", () => {
    const allLabels = QUICK_ACTIONS.map((action) => action.label);
    for (const action of QUICK_ACTIONS) {
      // Everything granted except one of this action's keys: that action alone goes. Each key
      // is dropped in turn, so Add contact is checked against each of its three keys.
      for (const key of action.own) {
        const access = everything();
        setGrant(access, key, false);
        expect({ without: key, labels: labelsOf(access, READY) }).toEqual({
          without: key,
          labels: allLabels.filter((label) => label !== action.label),
        });
      }
      // Only this action's keys and the engagement module: only this action shows.
      const alone = grantOnly([...action.own, "module.engagement"]);
      expect({ only: action.label, labels: labelsOf(alone, READY) }).toEqual({
        only: action.label,
        labels: [action.label],
      });
    }
  });
});
