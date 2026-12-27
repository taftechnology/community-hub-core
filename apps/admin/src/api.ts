import { clearAccessToken, directoryOrigins, readAccessToken } from "./directory";
import { finishSupportSession, isSupportSession, SUPPORT_API_PATHS } from "./support-session";
import { markCommunitySuspended } from "./suspended-communities";

// The shell is told when a data call is answered 401, so it can end the session in one place and
// send the person to sign in. A plain subscribe function, not an event bus: the community provider
// is the only listener.
type SessionEndedListener = () => void;
const sessionEndedListeners = new Set<SessionEndedListener>();

export function onSessionEnded(listener: SessionEndedListener): () => void {
  sessionEndedListeners.add(listener);
  return () => {
    sessionEndedListeners.delete(listener);
  };
}

// The session is over as far as this tab is concerned: the token goes and the shell is told. For the
// code that decides this itself (the Security screen's factor list), and the path `send` uses.
export function endSession(): void {
  // An admin session never goes to staff sign-in: the tab shows that the session ended, and the
  // shell is told by that notice alone.
  if (isSupportSession()) {
    finishSupportSession("ended");
    return;
  }
  clearAccessToken();
  notifySessionEnded();
}

function notifySessionEnded(): void {
  for (const listener of [...sessionEndedListeners]) {
    listener();
  }
}

export type BillingState = "invoiced" | "none" | "ok" | "retrying" | "grace" | "read_only";

export type BillingStatus = {
  state: BillingState;
  planKey?: string | null;
  quantity?: number | null;
  current_period_end?: string | null;
  trial_end: string | null;
  grace_until: string | null;
  canView: boolean;
  canManage: boolean;
  // Special pricing and a scheduled price change, for holders of billing.view. Absent when none.
  specialPricing?: BillingSpecialPricing;
  priceChange?: BillingPriceChange;
};

export type BillingSpecialPricing = {
  invoiceLabel: string;
  kind: "percent_off" | "amount_off" | "custom_price";
  percentOff: number | null;
  amountMinor: number | null;
  // A Sydney calendar date, or null when there is no end.
  endsOn: string | null;
};

export type BillingPriceChange = {
  newPricePerCommunityMinor: number;
  // A Sydney calendar date.
  startsOn: string;
};

export type BillingPlan = {
  key: string;
  trialAvailable: boolean;
};

export type BillingPlansResponse = {
  plans: BillingPlan[];
};

export type BillingUrlResponse = {
  url: string;
};

export type LifeEventType =
  | "baptism"
  | "first_communion"
  | "marriage"
  | "funeral"
  | "birth"
  | "death"
  | "graduation"
  | "anniversary"
  | "other";

export type LifeEvent = {
  eventId: string;
  version: number;
  // Null for an event saved before events had titles.
  title: string | null;
  type: LifeEventType;
  date: string;
  place: string | null;
  notes: string | null;
  // In a family's list: "family", or the id of the adult it is about.
  subject?: string;
  // How many photos the event has, and a short-lived link to the first. The link is null when
  // there is none or none can be made. A child's item is not a LifeEvent: it has neither key.
  photoCount: number;
  firstPhotoUrl: string | null;
  // In the deleted list only.
  deletedAt?: string;
};

export type ListLifeEventsResponse = {
  items: LifeEvent[];
};

export type CreateLifeEventResponse = {
  eventId: string;
  version: number;
};

export type UpdateLifeEventResponse = {
  version: number;
};

// What a save says about an event's photos: left out, `photos` changes nothing.
export type LifeEventPhotoChanges = { photos?: string[]; noChildrenConfirmed?: true };

export type LifeEventPhoto = { fileId: string; url: string | null };

// The photos of one event, in order, each with a short-lived link.
export async function listLifeEventPhotos(
  communitySlug: string,
  eventId: string,
): Promise<Response | "unavailable"> {
  return postNoStore("/v1/people/life-events/photos", { communitySlug, eventId });
}

// A life event is a person's or a family's.
export type LifeEventSubject = { personId: string } | { householdId: string };

export async function listLifeEvents(
  communitySlug: string,
  subject: LifeEventSubject,
  deleted = false,
): Promise<Response | "unavailable"> {
  return post("/v1/people/life-events/list", {
    communitySlug,
    ...subject,
    ...(deleted ? { deleted: true } : {}),
  });
}

export async function createLifeEvent(
  body: LifeEventSubject & {
    communitySlug: string;
    title: string;
    type: LifeEventType;
    date: string;
    place?: string | null;
    notes?: string | null;
  } & LifeEventPhotoChanges,
): Promise<Response | "unavailable"> {
  return post("/v1/people/life-events/create", body);
}

export async function updateLifeEvent(
  body: {
    communitySlug: string;
    eventId: string;
    version: number;
    title: string;
    type: LifeEventType;
    date: string;
    place?: string | null;
    notes?: string | null;
  } & LifeEventPhotoChanges,
): Promise<Response | "unavailable"> {
  return post("/v1/people/life-events/update", body);
}

type LifeEventVersion = { communitySlug: string; eventId: string; version: number };

export async function deleteLifeEvent(body: LifeEventVersion): Promise<Response | "unavailable"> {
  return post("/v1/people/life-events/delete", body);
}

export async function restoreLifeEvent(body: LifeEventVersion): Promise<Response | "unavailable"> {
  return post("/v1/people/life-events/restore", body);
}

// The Community Admin's View of one field of one child (ADR 0017). Each View is a POST with the ids
// in the body, never in the address, and is asked for as it is needed: it is not a query, and the
// answer is not kept anywhere but in the component that shows it.
export type PersonViewField = "name" | "dateOfBirth" | "email" | "phone" | "gender" | "address";
export type LifeEventViewField = "title" | "type" | "date" | "place" | "notes";

export type ChildViewTarget =
  | { personId: string; field: PersonViewField }
  | { personId: string; lifeEventId: string; field: LifeEventViewField };

export async function viewChildField(
  communitySlug: string,
  target: ChildViewTarget,
): Promise<Response | "unavailable"> {
  const path =
    "lifeEventId" in target ? "/v1/people/minors/life-events/view" : "/v1/people/minors/view";
  return postNoStore(path, { communitySlug, ...target });
}

// An organisation owner's or admin's reset of another member's two-factor (staff two-factor
// recovery). The person's id goes in the body only, never in the address, and no answer is cached.
export async function resetSecondFactor(input: {
  communitySlug: string;
  userId: string;
}): Promise<Response | "unavailable"> {
  return postNoStore("/v1/access/second-factor/reset", {
    communitySlug: input.communitySlug,
    userId: input.userId,
  });
}

// Creating and resending an invitation. Each answer carries the invitation code once, so no answer
// is cached.
export async function createInvitation(
  body: Record<string, string>,
): Promise<Response | "unavailable"> {
  return postNoStore("/v1/access/invitations/create", body);
}

export async function resendInvitation(body: {
  communitySlug: string;
  invitationId: string;
}): Promise<Response | "unavailable"> {
  return postNoStore("/v1/access/invitations/resend", body);
}

// An organisation owner's or admin's issue of a set-up code to a member who is waiting for one
// (staff 2FA set-up code). The person's id goes in the body only, never in the address, and no
// answer is cached: the answer carries the code once.
export async function issueSetupCode(input: {
  communitySlug: string;
  userId: string;
}): Promise<Response | "unavailable"> {
  return postNoStore("/v1/access/users/setup-code", {
    communitySlug: input.communitySlug,
    userId: input.userId,
  });
}

// A call to the auth service with the signed-in token, for Settings → Security. Unlike `post`, a 401
// leaves the token where it is: there it can mean "confirm it's you first" and not "signed out", and
// the page tells the two apart by asking the factor list.
export async function authCall(
  method: "GET" | "POST",
  path: string,
  body?: unknown,
): Promise<Response | "unavailable"> {
  const origins = directoryOrigins();
  const token = readAccessToken();
  if (origins === undefined || token === null) {
    return "unavailable";
  }
  const headers: Record<string, string> = { authorization: `Bearer ${token}` };
  const init: RequestInit = { method, headers, cache: "no-store" };
  if (method === "POST") {
    headers["content-type"] = "application/json";
    init.body = JSON.stringify(body ?? {});
  }
  try {
    return await fetch(`${origins.auth}${path}`, init);
  } catch {
    return "unavailable";
  }
}

// End session: the service ends the admin session and records it, then the tab lets go either way.
// A failed call still ends this tab's use of the session, and the ops console can end it from there.
export async function endSupportSession(): Promise<void> {
  const origins = directoryOrigins();
  const token = readAccessToken();
  if (origins !== undefined && token !== null) {
    try {
      await fetch(`${origins.auth}/v1/auth/session/end`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        body: "{}",
        cache: "no-store",
      });
    } catch {
      // See above.
    }
  }
  finishSupportSession("ended");
}

// Claims the one-time code the ops console put in the link, at the auth service. The code goes in
// the body, never in an address.
export async function claimSupportCode(code: string): Promise<Response | "unavailable"> {
  const origins = directoryOrigins();
  if (origins === undefined) {
    return "unavailable";
  }
  try {
    return await fetch(`${origins.auth}/v1/auth/support-session/claim`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code }),
      cache: "no-store",
    });
  } catch {
    return "unavailable";
  }
}

// A write the service refused because the community is suspended: remember which community, so the
// banner shows. The caller still gets the whole answer: only a copy is read here.
async function noteSuspension(response: Response, body: unknown): Promise<void> {
  try {
    const answer: unknown = await response.clone().json();
    const slug =
      typeof body === "object" && body !== null && "communitySlug" in body
        ? (body as { communitySlug: unknown }).communitySlug
        : undefined;
    if (
      typeof answer === "object" &&
      answer !== null &&
      (answer as { error?: unknown }).error === "community_suspended" &&
      typeof slug === "string"
    ) {
      markCommunitySuspended(slug);
    }
  } catch {
    // An answer that is not JSON marks nothing.
  }
}

// `announce: false` leaves a 401 to the caller, for the one caller that decides for itself whether
// the answer still counts (the community list, which drops an answer that a newer call has
// replaced, and ends the session itself when the answer is current): nothing is cleared here.
type SendOptions = { announce?: boolean };

async function send(
  path: string,
  body: unknown,
  extra: RequestInit,
  options: SendOptions = {},
): Promise<Response | "unavailable"> {
  const origins = directoryOrigins();
  const token = readAccessToken();
  if (origins === undefined || token === null) {
    return "unavailable";
  }
  // An admin session sends only the calls the service lists for it. Another call would be answered
  // 401 and read as the end of the session, so it is refused here with the answer the service gives
  // for a refused call.
  if (isSupportSession() && !SUPPORT_API_PATHS.has(path)) {
    return Response.json({ error: "support_session_refused" }, { status: 403 });
  }
  try {
    const response = await fetch(`${origins.api}${path}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(body),
      ...extra,
    });
    // Only while the tab still holds the token this call sent: an answer to a call from an earlier
    // session must not end a newer one.
    if (response.status === 401 && options.announce !== false && readAccessToken() === token) {
      endSession();
    }
    if (response.status === 423) {
      await noteSuspension(response, body);
    }
    return response;
  } catch {
    return "unavailable";
  }
}

export async function post(
  path: string,
  body: unknown,
  options?: SendOptions,
): Promise<Response | "unavailable"> {
  return send(path, body, {}, options);
}

// The same call, told not to use or fill any cache.
export async function postNoStore(path: string, body: unknown): Promise<Response | "unavailable"> {
  return send(path, body, { cache: "no-store" });
}
