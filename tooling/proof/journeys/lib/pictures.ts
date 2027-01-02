import type { Locator, Page, Response } from "@playwright/test";

import type { JourneyContext } from "../../src/journey.js";

// What the journeys ask about a picture: did the browser decode it, and does the service itself
// refuse to keep one that nobody confirmed shows no child.

const STEP_MS = 30_000;
const POLL_MS = 5_000;
/**
 * Unpublishing deletes the public copy and clears the files address's cache at once. A browser may
 * keep its own copy for an hour, which these reads do not: each is a fresh request.
 */
const REFUSE_WITHIN_MS = 5 * 60 * 1000;

export interface Shown {
  width: number;
  /** The address the picture is read from. A signed one is a secret: never print it. */
  src: string;
}

/**
 * Waits for the picture, then for the browser to decode it. A picture that is refused by the
 * content policy, the store or its own bytes has no natural size.
 */
export async function shown(picture: Locator, what: string): Promise<Shown> {
  let found: Shown;
  try {
    await picture.waitFor({ timeout: STEP_MS });
    // A lazy picture loads only once it is near the screen.
    await picture.scrollIntoViewIfNeeded({ timeout: STEP_MS });
    found = await picture.evaluate(
      async (element) => {
        const image = element as unknown as {
          decode(): Promise<void>;
          naturalWidth: number;
          src: string;
        };
        try {
          await image.decode();
        } catch {
          return { width: 0, src: "" };
        }
        return { width: image.naturalWidth, src: image.src };
      },
      undefined,
      { timeout: STEP_MS },
    );
  } catch {
    // The error could quote the picture's signed address.
    throw new Error(`${what} is not shown`);
  }
  if (!(found.width > 0)) {
    throw new Error(`${what} is on the page, and the browser could not decode it`);
  }
  return found;
}

/** The picture in the upload card the form calls `name`. */
export function card(page: Page, name: string): Locator {
  return page.getByRole("group", { name, exact: true }).getByRole("img");
}

/** A picture the service holds, not the browser's own copy of the file that was chosen. */
export async function shownFromStore(picture: Locator, what: string): Promise<void> {
  const { src } = await shown(picture, what);
  if (!/^https?:/.test(src)) {
    throw new Error(`${what} is the browser's own copy, not the stored picture`);
  }
}

/** Reads the public copy from the files address with no session, and decodes what came. */
export async function publicCopyDecodes(
  page: Page,
  ctx: JourneyContext,
  url: string,
): Promise<void> {
  const { status, bytes } = await ctx.target.publicBytes(url);
  if (status !== 200) {
    throw new Error(`the public copy answered ${String(status)}`);
  }
  const width = await page.evaluate(async (data) => {
    const raw = Uint8Array.from(atob(data), (char) => char.charCodeAt(0));
    try {
      const image = await createImageBitmap(new Blob([raw], { type: "image/jpeg" }));
      return image.width;
    } catch {
      return 0;
    }
  }, Buffer.from(bytes).toString("base64"));
  if (!(width > 0)) {
    throw new Error("the public copy is not a picture");
  }
}

/** Reads the address until it is refused, and says how long that took. */
export async function waitUntilCopyRefused(ctx: JourneyContext, url: string): Promise<void> {
  const started = Date.now();
  for (;;) {
    const { status } = await ctx.target.publicBytes(url);
    const took = Date.now() - started;
    if (status === 403 || status === 404) {
      ctx.out.log(
        `${ctx.journey.name}: the unpublished picture was refused after ${String(Math.round(took / 1000))} s`,
      );
      return;
    }
    if (took >= REFUSE_WITHIN_MS) {
      throw new Error("the public copy is still served after unpublishing");
    }
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  }
}

/**
 * The screen only withholds the save when the box is empty, so the service is asked too: the
 * admin's own request is sent without the confirmation, and must be refused with 422.
 */
export async function refusedWithoutConfirmation(
  page: Page,
  path: string,
  save: () => Promise<void>,
): Promise<void> {
  const pattern = `**${path}`;
  await page.route(pattern, async (route) => {
    const body = route.request().postDataJSON() as Record<string, unknown>;
    delete body.noChildrenConfirmed;
    await route.continue({ postData: JSON.stringify(body) });
  });
  try {
    const answered = page.waitForResponse(
      (response: Response) =>
        response.url().endsWith(path) && response.request().method() === "POST",
      { timeout: STEP_MS },
    );
    // If the save fails first, that failure is the one to report.
    answered.catch(() => undefined);
    await save();
    const status = (await answered).status();
    if (status !== 422) {
      throw new Error(`a save without the "no children" box answered ${String(status)}`);
    }
  } finally {
    await page.unroute(pattern);
  }
}
