import { newId } from "@community-hub/db";
import { describe, expect, it } from "vitest";

import { applePayload, googlePayload, PUSH_TITLE_MAX, pushMessage, pushTitle } from "./push.js";

const id = newId();
const input = {
  communityName: "Synthetic Parish",
  siteUrl: "https://synthetic.example.test",
  type: "notice" as const,
  id,
  title: "Working bee",
};

describe("a notification", () => {
  it("says what is new, under the community's name", () => {
    expect(pushMessage(input)).toEqual({
      heading: "Synthetic Parish",
      text: "New notice: Working bee",
      data: { site_url: input.siteUrl, type: "notice", id },
    });
    expect(pushTitle("bulletin")).toBe("New bulletin");
    expect(pushTitle("event")).toBe("New event");
  });

  it("has exactly its named keys for each platform, whatever else it is given", () => {
    const message = pushMessage({ ...input, ...{ body: "Secret text", email: "x@example.test" } });
    expect(JSON.stringify(message)).not.toMatch(/Secret text|x@example/);
    expect(Object.keys(message.data)).toEqual(["site_url", "type", "id"]);
    expect(applePayload(message)).toEqual({
      aps: {
        alert: { title: "Synthetic Parish", body: "New notice: Working bee" },
        sound: "default",
      },
      site_url: input.siteUrl,
      type: "notice",
      id,
    });
    expect(googlePayload(message)).toEqual({
      notification: { title: "Synthetic Parish", body: "New notice: Working bee" },
      data: { site_url: input.siteUrl, type: "notice", id },
      android: { notification: { channel_id: "community" } },
    });
  });

  it("cuts the title at 200 characters and stays under 4,096 bytes", () => {
    expect(PUSH_TITLE_MAX).toBe(200);
    // Four bytes each, so half a character must never be left behind.
    const message = pushMessage({
      ...input,
      communityName: "\u{1F600}".repeat(200),
      siteUrl: `https://${"a".repeat(240)}.example.test`,
      type: "bulletin",
      title: "\u{1F600}".repeat(500),
    });
    expect(message.text).toBe(`New bulletin: ${"\u{1F600}".repeat(200)}`);
    for (const payload of [applePayload(message), googlePayload(message)]) {
      expect(Buffer.byteLength(JSON.stringify(payload))).toBeLessThan(4096);
    }
    // Control characters are the longest once written as JSON.
    const escaped = pushMessage({ ...input, title: "\u0001".repeat(500) });
    expect(Buffer.byteLength(JSON.stringify(applePayload(escaped)))).toBeLessThan(4096);
    expect(Buffer.byteLength(JSON.stringify(googlePayload(escaped)))).toBeLessThan(4096);
  });
});
