import { act, fireEvent, screen } from "@testing-library/react";
import { onTestFinished, vi } from "vitest";

// A test double for POST /v1/access/communities/list, added in front of whatever `fetch` is
// installed when it is called. Install the test's own fetch mock first, then this: the list call is
// answered here and never reaches that mock, so the mock's call counts and queued answers stay as
// the test wrote them.

export const COMMUNITIES_LIST_PATH = "/v1/access/communities/list";

export type ListedCommunity = { id: string; slug: string; label: string };

// A slug alone stands for a community whose id and label are the slug.
export type CommunityInput = string | ListedCommunity;

export function listedCommunity(input: CommunityInput): ListedCommunity {
  return typeof input === "string" ? { id: input, slug: input, label: input } : input;
}

// A plain object with the `status` and `json()` the admin reads, not a `Response`: its body is read
// without a stream, so it settles in microtasks and also while fake timers are installed.
export function communitiesListResponse(inputs: readonly CommunityInput[]): Response {
  const body = { communities: inputs.map(listedCommunity) };
  return { ok: true, status: 200, json: async () => body } as unknown as Response;
}

export type ListCall = { url: string; init: RequestInit | undefined };

// What the double gives back for one call: a Response, a promise of one, or anything that has the
// `status` and `json()` the screen reads.
export type ListAnswer = Response | Promise<Response>;

export type CommunitiesListMock = {
  // Every call that reached the list route, in order.
  calls: ListCall[];
  // Answers for the next calls, one each, before the default answer (the communities given to
  // `installCommunitiesList`) takes over.
  queue: (() => ListAnswer)[];
  // Waits until every call so far has been answered and React has handled the answers.
  settled: () => Promise<void>;
};

function urlOf(input: Parameters<typeof fetch>[0]): string {
  return typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
}

let latest: CommunitiesListMock | undefined;

// The `fetch` there was before any test installed a double: whatever a test leaves in front of it
// (a spy restored in a different order from the one it was made in) is taken off when the test ends.
const realFetch = globalThis.fetch;

// Waits for the list the test installed last, and for React to handle its answer.
export async function communitiesLoaded(): Promise<void> {
  await latest?.settled();
}

// Chooses a listed community without leaving the screen, through the hidden control that
// `TestShell` renders (see `./test-shell`). The same slug again reloads the screen, as the old
// community field did when its Set button was pressed twice.
export function chooseCommunity(slug: string): void {
  fireEvent.click(screen.getByRole("button", { name: `Choose ${slug}`, hidden: true }));
}

// The communities may be a function, asked for on every call, for a list that changes during a test.
export function installCommunitiesList(
  communities: readonly CommunityInput[] | (() => readonly CommunityInput[]),
): CommunitiesListMock {
  const inner = globalThis.fetch;
  const calls: ListCall[] = [];
  const queue: (() => ListAnswer)[] = [];
  let answered = 0;

  const wrapper = ((input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = urlOf(input);
    if (!url.endsWith(COMMUNITIES_LIST_PATH)) {
      return inner(input, init);
    }
    calls.push({ url, init });
    const next = queue.shift();
    const given =
      next === undefined
        ? communitiesListResponse(typeof communities === "function" ? communities() : communities)
        : next();
    return Promise.resolve(given).finally(() => {
      answered += 1;
    });
  }) as typeof fetch;

  // A test that reaches for the spy through `globalThis.fetch` (to read or replace its
  // implementation) gets the spy under this wrapper: it still answers the list route and passes the
  // rest on, and the spy never counts the list call.
  if (vi.isMockFunction(inner)) {
    Object.assign(wrapper, {
      getMockImplementation: () => inner.getMockImplementation(),
      mockImplementation: (impl: Parameters<typeof inner.mockImplementation>[0]) =>
        inner.mockImplementation(impl),
    });
  }

  vi.stubGlobal("fetch", wrapper);
  onTestFinished(() => {
    globalThis.fetch = realFetch;
  });

  const mock: CommunitiesListMock = {
    calls,
    queue,
    async settled() {
      // Each round lets the microtasks queued so far run, and React handle what they set.
      for (let round = 0; round < 200 && answered < calls.length; round += 1) {
        await act(async () => {});
      }
      if (answered < calls.length) {
        throw new Error("a list call is still waiting for its answer");
      }
      // The answer is read and applied a few microtasks after it is given: enough rounds for that,
      // and not for the calls the screens make once a community is chosen.
      for (let round = 0; round < 3; round += 1) {
        await act(async () => {});
      }
    },
  };
  latest = mock;
  return mock;
}
