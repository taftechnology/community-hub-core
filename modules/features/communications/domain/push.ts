// A push notification's words and what Apple and Google are sent (spec
// docs/specs/2026-12-24-push-and-inbox.md, "What it says"). Only these fields ever leave: the
// community's name and app address, and the item's title, type and id. Never its text or anything
// about a person. No database here.
import type { AnnouncementItemType } from "./announcement.js";

export const PUSH_TITLE_MAX = 200;
// The Android channel the app creates.
export const PUSH_ANDROID_CHANNEL = "community";

export interface PushMessage {
  heading: string;
  text: string;
  data: { site_url: string; type: AnnouncementItemType; id: string };
}

export function pushTitle(type: AnnouncementItemType): string {
  return `New ${type}`;
}

export function pushMessage(input: {
  communityName: string;
  siteUrl: string;
  type: AnnouncementItemType;
  id: string;
  title: string;
}): PushMessage {
  // By character, so no half of one is left behind.
  const title = Array.from(input.title).slice(0, PUSH_TITLE_MAX).join("");
  return {
    heading: input.communityName,
    text: `${pushTitle(input.type)}: ${title}`,
    data: { site_url: input.siteUrl, type: input.type, id: input.id },
  };
}

// The body of a request to Apple. The token goes in the request's address.
export function applePayload({ heading, text, data }: PushMessage) {
  return {
    aps: { alert: { title: heading, body: text }, sound: "default" },
    site_url: data.site_url,
    type: data.type,
    id: data.id,
  };
}

// The "message" of a request to Google, without the token, which the adapter adds.
export function googlePayload({ heading, text, data }: PushMessage) {
  return {
    notification: { title: heading, body: text },
    data: { site_url: data.site_url, type: data.type, id: data.id },
    android: { notification: { channel_id: PUSH_ANDROID_CHANNEL } },
  };
}
