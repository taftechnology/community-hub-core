import { describe, expect, it } from "vitest";

import { BulletinsError } from "./bulletins-error.js";
import {
  BULLETIN_DOWNLOAD_FILENAME,
  BULLETIN_HTML_MAX,
  cleanBulletinHtml,
  dateInZone,
  decidePublish,
  decideSwitch,
  duplicateTitle,
  isValidDate,
  isValidTimeZone,
  todayInZone,
  type ExistingPublishState,
} from "./bulletins.js";

const NOW = new Date("2026-06-10T02:00:00.000Z"); // 12:00 in Sydney, 12:00 on 10 June
const SYDNEY = "Australia/Sydney";

const base = { publishAt: null, publishDate: null, timeZone: SYDNEY } as const;

const publishedBefore: ExistingPublishState = {
  status: "published",
  publishAt: null,
  publishedAt: new Date("2026-06-01T00:00:00.000Z"),
  publishDate: "2026-06-01",
};

describe("decidePublish", () => {
  it("keeps a draft with a past date as a draft", () => {
    const d = decidePublish(
      NOW,
      {
        status: "draft",
        publishAt: new Date("2026-06-01T00:00:00.000Z"),
        publishDate: "2026-06-01",
        timeZone: SYDNEY,
      },
      null,
    );
    expect(d).toEqual({
      status: "draft",
      publishAt: null,
      publishedAt: null,
      publishDate: "2026-06-01",
    });
  });

  it("keeps the picked date on a draft, and today when none was picked", () => {
    expect(
      decidePublish(NOW, { ...base, status: "draft", publishDate: "2026-12-25" }, null),
    ).toMatchObject({
      status: "draft",
      publishDate: "2026-12-25",
    });
    expect(decidePublish(NOW, { ...base, status: "draft" }, null).publishDate).toBe("2026-06-10");
    expect(
      decidePublish(NOW, { ...base, status: "draft" }, { ...publishedBefore, status: "draft" })
        .publishDate,
    ).toBe("2026-06-01");
  });

  it("publishes now when there is no date, and the date becomes today in the sent zone", () => {
    const late = new Date("2026-06-10T20:30:00.000Z"); // 11 June, 06:30 in Sydney
    expect(decidePublish(late, { ...base, status: "publish" }, null)).toEqual({
      status: "published",
      publishAt: null,
      publishedAt: late,
      publishDate: "2026-06-11",
    });
    expect(
      decidePublish(late, { ...base, status: "publish", timeZone: "America/Los_Angeles" }, null)
        .publishDate,
    ).toBe("2026-06-10");
  });

  it("publishes now with a past date and keeps the date as picked", () => {
    const d = decidePublish(
      NOW,
      {
        status: "publish",
        publishAt: new Date("2026-06-03T00:00:00.000Z"),
        publishDate: "2026-06-03",
        timeZone: SYDNEY,
      },
      null,
    );
    expect(d).toEqual({
      status: "published",
      publishAt: null,
      publishedAt: NOW,
      publishDate: "2026-06-03",
    });
  });

  it("schedules a future date for publishAt", () => {
    const at = new Date("2026-06-20T22:00:00.000Z");
    const d = decidePublish(
      NOW,
      { status: "publish", publishAt: at, publishDate: "2026-06-21", timeZone: SYDNEY },
      null,
    );
    expect(d).toEqual({
      status: "scheduled",
      publishAt: at,
      publishedAt: null,
      publishDate: "2026-06-21",
    });
  });

  it("derives the date from publishAt in the sent zone when only the instant is sent", () => {
    const at = new Date("2026-06-20T22:00:00.000Z"); // 21 June 08:00 in Sydney
    expect(
      decidePublish(NOW, { ...base, status: "publish", publishAt: at }, null).publishDate,
    ).toBe("2026-06-21");
  });

  it("does not count a published bulletin saved with the same date as a new publish", () => {
    const d = decidePublish(
      NOW,
      {
        status: "publish",
        publishAt: new Date("2026-05-31T14:00:00.000Z"),
        publishDate: "2026-06-01",
        timeZone: SYDNEY,
      },
      publishedBefore,
    );
    expect(d.status).toBe("published");
    expect(d.publishedAt).toEqual(publishedBefore.publishedAt);
    expect(d.publishDate).toBe("2026-06-01");
  });

  it("keeps a published bulletin unchanged when it is saved with no date", () => {
    const d = decidePublish(NOW, { ...base, status: "publish" }, publishedBefore);
    expect(d).toEqual({
      status: "published",
      publishAt: null,
      publishedAt: publishedBefore.publishedAt,
      publishDate: "2026-06-01",
    });
  });

  it("counts a changed date on a published bulletin as a new publish", () => {
    const d = decidePublish(
      NOW,
      {
        status: "publish",
        publishAt: new Date("2026-06-05T00:00:00.000Z"),
        publishDate: "2026-06-05",
        timeZone: SYDNEY,
      },
      publishedBefore,
    );
    expect(d.publishedAt).toEqual(NOW);
    expect(d.publishDate).toBe("2026-06-05");
  });

  it("clears publish_at when a scheduled bulletin becomes published", () => {
    const scheduled: ExistingPublishState = {
      status: "scheduled",
      publishAt: new Date("2026-06-20T00:00:00.000Z"),
      publishedAt: null,
      publishDate: "2026-06-20",
    };
    const d = decidePublish(NOW, { ...base, status: "publish" }, scheduled);
    expect(d.status).toBe("published");
    expect(d.publishAt).toBeNull();
    expect(d.publishedAt).toEqual(NOW);
  });

  it("archives with no publish_at and keeps the date", () => {
    expect(decidePublish(NOW, { ...base, status: "archived" }, publishedBefore)).toEqual({
      status: "archived",
      publishAt: null,
      publishedAt: null,
      publishDate: "2026-06-01",
    });
  });

  it("refuses a date with no instant when publishing, and a bad zone or date", () => {
    expect(() =>
      decidePublish(NOW, { ...base, status: "publish", publishDate: "2026-06-20" }, null),
    ).toThrow(BulletinsError);
    expect(() =>
      decidePublish(NOW, { ...base, status: "draft", timeZone: "Not/AZone" }, null),
    ).toThrow(BulletinsError);
    expect(() =>
      decidePublish(NOW, { ...base, status: "draft", publishDate: "2026-02-30" }, null),
    ).toThrow(BulletinsError);
  });
});

describe("decideSwitch", () => {
  const scheduled: ExistingPublishState = {
    status: "scheduled",
    publishAt: new Date("2026-06-20T00:00:00.000Z"),
    publishedAt: null,
    publishDate: "2026-06-20",
  };

  it("publishes a scheduled bulletin now, clears publish_at and never leaves a future date", () => {
    expect(decideSwitch(NOW, "published", scheduled, SYDNEY)).toEqual({
      status: "published",
      publishAt: null,
      publishedAt: NOW,
      publishDate: "2026-06-10",
    });
  });

  it("keeps a past picked date when publishing a draft", () => {
    expect(
      decideSwitch(
        NOW,
        "published",
        { ...publishedBefore, status: "draft", publishedAt: null },
        SYDNEY,
      ),
    ).toMatchObject({ status: "published", publishedAt: NOW, publishDate: "2026-06-01" });
  });

  it("leaves a published bulletin alone, and drafts a published one", () => {
    expect(decideSwitch(NOW, "published", publishedBefore, SYDNEY).publishedAt).toEqual(
      publishedBefore.publishedAt,
    );
    expect(decideSwitch(NOW, "draft", publishedBefore, SYDNEY)).toEqual({
      status: "draft",
      publishAt: null,
      publishedAt: null,
      publishDate: "2026-06-01",
    });
  });
});

describe("helpers", () => {
  it("duplicateTitle appends (Copy) and stays within 255 characters", () => {
    expect(duplicateTitle("Easter")).toBe("Easter (Copy)");
    const long = "x".repeat(255);
    const copy = duplicateTitle(long);
    expect(copy.length).toBe(255);
    expect(copy.endsWith(" (Copy)")).toBe(true);
  });

  it("the download filename never carries the title", () => {
    expect(BULLETIN_DOWNLOAD_FILENAME).toBe("bulletin.pdf");
  });

  it("validates dates and zones", () => {
    expect(isValidDate("2026-02-28")).toBe(true);
    expect(isValidDate("2026-02-30")).toBe(false);
    expect(isValidDate("26-02-28")).toBe(false);
    expect(isValidTimeZone("Australia/Sydney")).toBe(true);
    expect(isValidTimeZone("Nope")).toBe(false);
    expect(todayInZone(NOW, SYDNEY)).toBe("2026-06-10");
    expect(dateInZone(new Date("2026-06-20T22:00:00.000Z"), SYDNEY)).toBe("2026-06-21");
  });

  it("cleanBulletinHtml sanitises, limits to 100,000 characters and refuses empty text", () => {
    expect(cleanBulletinHtml('<p onclick="x">Hi <b>there</b></p><script>1</script>')).toBe(
      "<p>Hi <strong>there</strong></p>",
    );
    expect(() => cleanBulletinHtml("<p> </p>")).toThrow(BulletinsError);
    expect(() => cleanBulletinHtml(`<p>${"a".repeat(BULLETIN_HTML_MAX)}</p>`)).toThrow(
      BulletinsError,
    );
    expect(cleanBulletinHtml(`<p>${"a".repeat(BULLETIN_HTML_MAX - 7)}</p>`).length).toBe(
      BULLETIN_HTML_MAX,
    );
  });
});
