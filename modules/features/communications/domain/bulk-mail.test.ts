import { describe, expect, it } from "vitest";

import { broadcastText } from "./bulk-mail.js";

const unsubscribeUrl = "https://api.example.test/v1/public/unsubscribe?t=abc";

describe("the email text", () => {
  it("is the message, the community, its postal address and the link", () => {
    expect(
      broadcastText({
        body: "First line\nSecond line",
        communityName: "Synthetic Parish",
        postalAddress: "PO Box 1\nSampletown NSW 2000",
        unsubscribeUrl,
      }),
    ).toBe(
      `First line\nSecond line\n\n--\nSynthetic Parish\nPO Box 1\nSampletown NSW 2000\n\nUnsubscribe: ${unsubscribeUrl}\n`,
    );
  });

  it("leaves out a postal address that isn't set", () => {
    expect(
      broadcastText({
        body: "Hello",
        communityName: "Synthetic Parish",
        postalAddress: null,
        unsubscribeUrl,
      }),
    ).toBe(`Hello\n\n--\nSynthetic Parish\n\nUnsubscribe: ${unsubscribeUrl}\n`);
  });
});
