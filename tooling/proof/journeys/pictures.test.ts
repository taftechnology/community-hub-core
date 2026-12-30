import type { Page } from "@playwright/test";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/inbox.js", () => ({ readMessage: async () => "123456" }));
vi.mock("../src/capture.js", () => ({
  captureTotpStart: async (
    _page: unknown,
    _store: unknown,
    _email: string,
    act: () => Promise<void>,
  ) => act(),
}));

import { stagingTarget, type SendRequest, type SendResponse } from "../src/target.js";
import { fakeContext } from "./lib/fake-context.js";
import { INVITATION_CODE, fakePage, type FakeOptions } from "./lib/fake-page.js";
import { refusedWithoutConfirmation } from "./lib/pictures.js";
import { pictureFile } from "./lib/synthetic.js";
import { EVENT_CREATE_PATH, LIFE_EVENT_CREATE_PATH, pictures } from "./pictures.js";

const EVENT = "Proof event pictures abcdefgh";
const LIFE = "Proof life event abcdefgh";
const IMAGE_URL = "https://files.example.test/p/00000000-0000-4000-8000-000000000000.jpg";
const EVENT_ID = "00000000-0000-4000-8000-000000000003";

const BANNER_CARD = 'role(group,"Banner",exact) > role(img)';
const STORED_BANNER = 'role(img,"Event banner",exact)';
const STORED_SECOND = 'role(list,"Gallery",exact) > role(img,"Gallery picture 2",exact)';
const STORED_PHOTO = `role(img,"Photo 1 of 1, ${LIFE}",exact)`;
const PUBLISH = 'click role(button,"Publish event",exact)';
const SAVE_LIFE = 'click role(button,"Save life event",exact)';
const UNPUBLISH = 'click role(button,"Move to drafts",exact)';
const DELETE_FROM_LIST = 'click role(menuitem,"Delete",exact)';
const DELETE_LIFE = `click role(button,"Delete ${LIFE} for Family",exact)`;

interface Setup {
  /** What the public copy answers at each read. Default: there, then refused. */
  copy?: (read: number) => number;
  /** What the event save sent without the confirmation answers. */
  eventSave?: number;
  lifeSave?: number;
  image?: unknown;
  photosWithoutSignIn?: SendResponse;
  options?: FakeOptions;
}

function setup(given: Setup = {}) {
  const fake = fakePage({
    ...given.options,
    pageEvaluation: given.options?.pageEvaluation ?? (() => 640),
    answers: {
      [EVENT_CREATE_PATH]: { status: given.eventSave ?? 422 },
      [LIFE_EVENT_CREATE_PATH]: [
        { status: given.lifeSave ?? 422 },
        { status: 201, body: { eventId: EVENT_ID, version: 1 } },
      ],
    },
  });
  const sent: SendRequest[] = [];
  const lines: string[] = [];
  let reads = 0;
  const copy = given.copy ?? ((read: number) => (read === 1 ? 200 : 403));
  const ctx = fakeContext({
    journey: pictures,
    target: {
      ...stagingTarget,
      send: async (request): Promise<SendResponse> => {
        sent.push(request);
        if (request.url.endsWith("/v1/people/life-events/photos")) {
          return given.photosWithoutSignIn ?? { status: 401, text: "" };
        }
        const image = "image" in given ? given.image : IMAGE_URL;
        return { status: 200, text: JSON.stringify({ data: [{ title: EVENT, image }] }) };
      },
      publicBytes: async () => {
        fake.log.push("publicBytes");
        reads += 1;
        return { status: copy(reads), bytes: new Uint8Array([0xff, 0xd8]) };
      },
    },
    out: {
      log: (line: string) => void lines.push(line),
    } as unknown as ReturnType<typeof fakeContext>["out"],
  });
  ctx.store.setSecret(ctx.email, "inviteCode", INVITATION_CODE);
  ctx.store.setSecret(ctx.email, "totpSecret", "FAKESECRET");
  return { ...fake, ctx, sent, lines };
}

/** Each entry is found after the one before it. */
function inOrder(log: readonly string[], entries: readonly string[]): void {
  let from = 0;
  for (const entry of entries) {
    const at = log.indexOf(entry, from);
    expect(at, `${entry} after position ${String(from)}`).toBeGreaterThanOrEqual(0);
    from = at + 1;
  }
}

afterEach(() => {
  vi.useRealTimers();
});

describe("pictures", () => {
  it("is a Community Admin journey that needs the plan and allows only the two 422s", () => {
    expect(pictures).toMatchObject({
      name: "pictures",
      order: 12,
      needs: "billing-checkout",
      identity: "pictures",
      role: "community_admin",
      emailCodeBudget: 1,
    });
    const paths = ["/v1/engagement/events/create", "/v1/people/life-events/create"];
    expect(pictures.allow).toEqual({
      console: paths.map((path) => ({ path, status: 422 })),
      requests: paths.map((path) => ({ path, status: 422, method: "POST" })),
    });
  });

  it("uploads through the form, is refused without the box, then unpublishes and tidies", async () => {
    const { page, log, ctx, sent, lines } = setup();
    await pictures.run(page, ctx);

    inOrder(log, [
      'setInputFiles label("Banner file",exact)',
      `evaluate ${BANNER_CARD}`,
      'setInputFiles label("Gallery files",exact)',
      PUBLISH,
      'waitFor text("Confirm that no child can be seen in the pictures, or remove them.",exact) > first',
      'check label("I confirm that no child can be seen in these pictures.",exact)',
      `route **${EVENT_CREATE_PATH}`,
      PUBLISH,
      `unroute **${EVENT_CREATE_PATH}`,
      'check label("I confirm that no child can be seen in these pictures.",exact)',
      PUBLISH,
      "publicBytes",
      `evaluate ${STORED_BANNER}`,
      `evaluate ${STORED_SECOND}`,
      UNPUBLISH,
      "publicBytes",
      'click role(alertdialog) > or > role(button,"Delete",exact)',
      'setInputFiles label("Photo files",exact)',
      SAVE_LIFE,
      `route **${LIFE_EVENT_CREATE_PATH}`,
      SAVE_LIFE,
      `unroute **${LIFE_EVENT_CREATE_PATH}`,
      SAVE_LIFE,
      `evaluate ${STORED_PHOTO}`,
      DELETE_LIFE,
    ]);
    expect(log).not.toContain(DELETE_FROM_LIST);
    expect(lines).toEqual(["pictures: the unpublished picture was refused after 0 s"]);

    const photos = sent.find((request) => request.url.endsWith("/v1/people/life-events/photos"));
    expect(photos?.method).toBe("POST");
    expect(photos?.headers.authorization).toBeUndefined();
    expect(JSON.parse(photos?.body ?? "")).toEqual({
      communitySlug: ctx.communitySlug,
      eventId: EVENT_ID,
    });
  });

  it.each(["Publish event", "Save life event"])(
    'fails when "%s" without the box is sent to the service',
    async (save) => {
      const path = save === "Publish event" ? EVENT_CREATE_PATH : LIFE_EVENT_CREATE_PATH;
      const { page, ctx } = setup({
        options: { requestsOnClick: { [`role(button,"${save}",exact)`]: [path] } },
      });
      await expect(pictures.run(page, ctx)).rejects.toThrow("was sent to the service");
    },
  );

  it.each<[string, Setup]>([
    ["the event", { eventSave: 201 }],
    ["the life event", { lifeSave: 201 }],
  ])("fails when the service keeps %s without the confirmation", async (_name, given) => {
    const { page, ctx } = setup(given);
    await expect(pictures.run(page, ctx)).rejects.toThrow('without the "no children" box answered');
  });

  it.each([
    ["the chosen banner", BANNER_CARD],
    ["the stored banner", STORED_BANNER],
    ["stored gallery picture 2", STORED_SECOND],
    ["the stored photo", STORED_PHOTO],
  ])("fails when the browser can't decode %s", async (what, target) => {
    const { page, ctx } = setup({
      options: { evaluations: { [target]: { width: 0, src: "" } } },
    });
    await expect(pictures.run(page, ctx)).rejects.toThrow(`${what} is on the page`);
  });

  it("fails when the admin shows its own copy instead of the stored picture", async () => {
    const { page, ctx } = setup({
      options: { evaluations: { [STORED_BANNER]: { width: 640, src: "blob:x" } } },
    });
    await expect(pictures.run(page, ctx)).rejects.toThrow("the browser's own copy");
  });

  it("fails, without the address, when a picture never shows", async () => {
    const { page, ctx, log } = setup({
      options: { rejectWaitFor: (target) => target === STORED_BANNER },
    });
    await expect(pictures.run(page, ctx)).rejects.toThrow("the stored banner is not shown");
    expect(log).toContain(DELETE_FROM_LIST);
  });

  it("fails when the app's event has no picture, and deletes the event", async () => {
    const { page, ctx, log } = setup({ image: null });
    await expect(pictures.run(page, ctx)).rejects.toThrow("with a picture");
    expect(log).toContain(DELETE_FROM_LIST);
  });

  it("fails when the public copy does not open", async () => {
    const { page, ctx, log } = setup({ copy: () => 404 });
    await expect(pictures.run(page, ctx)).rejects.toThrow("the public copy answered 404");
    expect(log).toContain(DELETE_FROM_LIST);
  });

  it("fails when the public copy is not a picture", async () => {
    const { page, ctx } = setup({ options: { pageEvaluation: () => 0 } });
    await expect(pictures.run(page, ctx)).rejects.toThrow("not a picture");
  });

  it("fails when the public copy is still served after unpublishing, and deletes the event", async () => {
    vi.useFakeTimers();
    const { page, ctx, log } = setup({ copy: () => 200 });
    const failed = expect(pictures.run(page, ctx)).rejects.toThrow("still served");
    await vi.advanceTimersByTimeAsync(6 * 60 * 1000);
    await failed;
    expect(log).toContain(DELETE_FROM_LIST);
  });

  it.each<[string, SendResponse, string]>([
    ["answered", { status: 200, text: '{"items":[]}' }, "answered 200"],
    ["refused with a body", { status: 401, text: "{}" }, "carried a body"],
  ])(
    "fails when a life event's photos are %s with no sign-in, and deletes the event",
    async (_name, photosWithoutSignIn, message) => {
      const { page, ctx, log } = setup({ photosWithoutSignIn });
      await expect(pictures.run(page, ctx)).rejects.toThrow(message);
      expect(log).toContain(DELETE_LIFE);
    },
  );
});

describe("the save without the confirmation", () => {
  it("is the admin's own request with only that key taken out", async () => {
    let handler: (route: unknown) => Promise<void> = async () => undefined;
    const sent: string[] = [];
    const page = {
      route: async (_pattern: string, run: typeof handler) => {
        handler = run;
      },
      unroute: async () => undefined,
      waitForResponse: async () => ({ status: () => 422 }),
    } as unknown as Page;
    await refusedWithoutConfirmation(page, EVENT_CREATE_PATH, () =>
      handler({
        request: () => ({ postDataJSON: () => ({ title: "x", noChildrenConfirmed: true }) }),
        continue: async ({ postData }: { postData: string }) => void sent.push(postData),
      }),
    );
    expect(sent).toEqual(['{"title":"x"}']);
  });
});

describe("a picture drawn for a run", () => {
  it("is a PNG that differs by number and by run", () => {
    const first = pictureFile("abcdefgh", 1);
    expect(first.buffer.subarray(1, 4).toString()).toBe("PNG");
    expect(first.name).toBe("proof-abcdefgh-1.png");
    expect(first.buffer.equals(pictureFile("abcdefgh", 2).buffer)).toBe(false);
    expect(first.buffer.equals(pictureFile("zzzzzzzz", 1).buffer)).toBe(false);
    expect(first.buffer.equals(pictureFile("abcdefgh", 1).buffer)).toBe(true);
  });
});
