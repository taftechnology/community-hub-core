import { clearAccessToken, directoryOrigins, readAccessToken } from "./directory";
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
  type: LifeEventType;
  date: string;
  place: string | null;
  notes: string | null;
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

export async function listLifeEvents(
  communitySlug: string,
  personId: string,
): Promise<Response | "unavailable"> {
  return post("/v1/people/life-events/list", { communitySlug, personId });
}

export async function createLifeEvent(body: {
  communitySlug: string;
  personId: string;
  type: LifeEventType;
  date: string;
  place?: string | null;
  notes?: string | null;
}): Promise<Response | "unavailable"> {
  return post("/v1/people/life-events/create", body);
}

export async function updateLifeEvent(body: {
  communitySlug: string;
  eventId: string;
  version: number;
  type: LifeEventType;
  date: string;
  place?: string | null;
  notes?: string | null;
}): Promise<Response | "unavailable"> {
  return post("/v1/people/life-events/update", body);
}

// The Community Admin's View of one field of one child (ADR 0017). Each View is a POST with the ids
// in the body, never in the address, and is asked for as it is needed: it is not a query, and the
// answer is not kept anywhere but in the component that shows it.
export type PersonViewField = "name" | "dateOfBirth" | "email" | "phone";
export type LifeEventViewField = "type" | "date" | "place" | "notes";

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

// `announce: false` keeps the shell from being told about a 401, for the one caller that decides for
// itself whether the answer still counts (the community list, which drops an answer that a newer
// call has replaced). The token is cleared on a 401 either way.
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
    if (response.status === 401) {
      clearAccessToken();
      if (options.announce !== false) {
        notifySessionEnded();
      }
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
