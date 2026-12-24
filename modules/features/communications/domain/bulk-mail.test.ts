import { describe, expect, it } from "vitest";

import { announcementSubject, announcementText, broadcastText } from "./bulk-mail.js";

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

describe("an announcement's subject", () => {
  it("is the community and the title", () => {
    expect(announcementSubject("Synthetic Parish", "Fete on Sunday")).toBe(
      "Synthetic Parish: Fete on Sunday",
    );
  });

  it("is one line with no control characters", () => {
    expect(
      announcementSubject("Synthetic\r\nParish", "Fete\u2028on\tSun\u0000day\u007f\u0085 "),
    ).toBe("Synthetic Parish: Fete on Sunday");
  });

  it("is at most 150 characters, cut between characters", () => {
    const subject = announcementSubject("P", "\u{1F600}".repeat(200));
    expect([...subject]).toHaveLength(150);
    expect(subject).toBe(`P: ${"\u{1F600}".repeat(147)}`);
    expect([...announcementSubject("P", "a".repeat(147))]).toHaveLength(150);
  });
});

describe("an announcement's text", () => {
  const unsubscribeUrl = "https://api.example.test/u?t=synthetic";

  it("ends with why it was sent, the postal address and the link", () => {
    expect(
      announcementText({
        text: "Fete on Sunday\n\nCome along.",
        communityName: "Synthetic Parish",
        postalAddress: "PO Box 1",
        unsubscribeUrl,
      }),
    ).toBe(
      "Fete on Sunday\n\nCome along.\n\n--\nYou received this because you are on Synthetic Parish's email list.\nPO Box 1\n\nUnsubscribe: https://api.example.test/u?t=synthetic\n",
    );
  });

  it("leaves out a postal address the community hasn't saved", () => {
    expect(
      announcementText({
        text: "Body",
        communityName: "Synthetic Parish",
        postalAddress: null,
        unsubscribeUrl,
      }),
    ).toBe(
      "Body\n\n--\nYou received this because you are on Synthetic Parish's email list.\n\nUnsubscribe: https://api.example.test/u?t=synthetic\n",
    );
  });
});
