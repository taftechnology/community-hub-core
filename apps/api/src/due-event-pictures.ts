import { canWrite, type CommunityScope } from "./billing-guard.js";
import type { MobileHomePublicDeps } from "./mobile-home-public-routes.js";

export type DuePicturesDeps = Pick<
  MobileHomePublicDeps,
  "checkout" | "now" | "log" | "promoteEventPictures"
>;

/**
 * What a public read of events answers when an event went live and its pictures have no public copy
 * yet (spec 2026-12-25-event-images): the copies are made, only when the community may write, and
 * the read is done `again`. The app and the website share it. A failure leaves the list as read:
 * without the pictures, and due again for the next read.
 */
export async function withDuePictures<T>(
  deps: DuePicturesDeps,
  input: { readonly scope: CommunityScope; readonly timeZone: string; readonly due: boolean },
  listed: T,
  again: () => Promise<T>,
): Promise<T> {
  const { scope, timeZone, due } = input;
  if (!due || deps.promoteEventPictures === undefined) {
    return listed;
  }
  try {
    if (
      (await canWrite(deps, scope)) &&
      (await deps.promoteEventPictures(scope, { timeZone })) > 0
    ) {
      return await again();
    }
  } catch (error) {
    deps.log("events.pictures.promote_failed", {
      errorClass: error instanceof Error ? error.name : "unknown",
    });
  }
  return listed;
}
