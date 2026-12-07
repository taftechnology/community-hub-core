import { describe, expect, it } from "vitest";

import { setCommunity } from "./community.js";
import { fakeContext, FAKE_SLUG } from "./fake-context.js";
import { fakePage } from "./fake-page.js";

const FORM = "css(form) > filter(has) > first";
const FIELD = `${FORM} > label("Community",exact)`;

describe("setCommunity", () => {
  it("types the slug into the Community field and presses Set", async () => {
    const { page, log } = fakePage();
    await setCommunity(page, fakeContext());
    expect(log).toEqual([
      `waitFor ${FIELD}`,
      `fill ${FIELD}`,
      `click ${FORM} > role(button,"Set",exact)`,
    ]);
  });

  it("leaves a picker alone when it already shows the slug, as after an accepted invitation", async () => {
    const { page, log } = fakePage({ values: { [FIELD]: FAKE_SLUG } });
    await setCommunity(page, fakeContext());
    expect(log).toEqual([`waitFor ${FIELD}`]);
  });

  it("sets it again when the picker shows another community", async () => {
    const { page, log } = fakePage({ values: { [FIELD]: "proof-ffffffff" } });
    await setCommunity(page, fakeContext());
    expect(log.map((entry) => entry.split(" ")[0])).toEqual(["waitFor", "fill", "click"]);
  });
});
