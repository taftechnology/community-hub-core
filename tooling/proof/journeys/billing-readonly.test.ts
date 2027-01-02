import { describe, expect, it, vi } from "vitest";

import { billingReadonly, CHOOSE_A_PLAN } from "./billing.js";
import { greeting } from "./lib/community.js";
import { fakeContext, FAKE_SLUG } from "./lib/fake-context.js";
import { fakePage, type FakeOptions } from "./lib/fake-page.js";
import { MENU_MODULES } from "./lib/menu.js";

vi.mock("./lib/invitee.js", () => ({ signInAsOwner: async () => undefined }));
vi.mock("./lib/sign-in.js", () => ({ openSettingsScreen: async () => undefined }));

const PARISH = "St Proof";
const GREETING = `text(${JSON.stringify(greeting(PARISH))},exact)`;
const PANEL = `text(${JSON.stringify(CHOOSE_A_PLAN)},exact)`;
const LINK = 'role(link,"Choose a plan",exact)';
const START = 'role(button,"Start subscription",exact) > first';
const SEND = 'role(button,"Send invitation",exact)';

const entry = (label: string) => `css(nav) > text(${JSON.stringify(label)},exact)`;

/** A menu as a client with no plan has it, but for what `shown` adds. */
function setup(shown: string[] = [], options: FakeOptions = {}, label = PARISH) {
  const counts: Record<string, number> = { [SEND]: 0 };
  for (const name of [...MENU_MODULES, "Module Toggles", "Mobile app"]) {
    counts[entry(name)] = shown.includes(name) ? 1 : 0;
  }
  return fakePage({
    counts,
    answers: {
      "/v1/access/communities/list": { body: { communities: [{ slug: FAKE_SLUG, label }] } },
    },
    ...options,
  });
}

const timesOut = (wanted: string) => ({ rejectWaitFor: (target: string) => target === wanted });

describe("billing-readonly journey", () => {
  it("greets by the parish's name, then follows the panel to where a plan is started", async () => {
    const { page, log } = setup();
    await billingReadonly.run(page, fakeContext());
    const at = (entry: string) => log.indexOf(entry);
    expect(at(`waitFor ${GREETING}`)).toBeGreaterThan(-1);
    expect(at(`click ${LINK}`)).toBeGreaterThan(at(`waitFor ${PANEL}`));
    expect(at(`waitFor ${START}`)).toBeGreaterThan(at(`click ${LINK}`));
  });

  it("greets a parish with no name yet by its short name", async () => {
    const { page, log } = setup([], {}, "");
    await billingReadonly.run(page, fakeContext());
    expect(log).toContain(`waitFor text(${JSON.stringify(greeting(FAKE_SLUG))},exact)`);
  });

  it.each([...MENU_MODULES, "Module Toggles", "Mobile app"])(
    "fails when the menu lists %s with no plan",
    async (name) => {
      const { page } = setup([name]);
      await expect(billingReadonly.run(page, fakeContext())).rejects.toThrow(
        `the menu lists ${name} with no plan`,
      );
    },
  );

  it.each([
    ["the greeting does not name the parish", GREETING],
    ["there is no panel to choose a plan", PANEL],
    ["a plan cannot be started where the panel leads", START],
  ])("fails when %s", async (_what, target) => {
    const { page } = setup([], timesOut(target));
    await expect(billingReadonly.run(page, fakeContext())).rejects.toThrow("timed out");
  });

  it("fails when Users & Roles still offers an invitation", async () => {
    const { page } = setup([], {
      counts: {
        ...Object.fromEntries(
          [...MENU_MODULES, "Module Toggles", "Mobile app"].map((name) => [entry(name), 0]),
        ),
        [SEND]: 1,
      },
    });
    await expect(billingReadonly.run(page, fakeContext())).rejects.toThrow("write control");
  });

  it("changes nothing", async () => {
    const { page, log } = setup();
    await billingReadonly.run(page, fakeContext());
    expect(log.filter((line) => /^(fill|check|select|press) /.test(line))).toEqual([]);
    expect(log.filter((line) => line.startsWith("click "))).toEqual([`click ${LINK}`]);
  });
});
