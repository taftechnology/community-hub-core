import type { Page } from "@playwright/test";

// A recording stand-in for a Playwright page, for browser-free tests of the journey steps. It does
// not model the admin. It records which control each step reaches for, in order, so a test can say
// "this step clicks the Sign in link before it fills Email". Targets are described as text such as
// `role(link,"Sign in to your account",exact)`, with a chain written `a > b`.

export interface FakeOptions {
  /** What `inputValue()` answers, by target description. Default: an empty field. */
  values?: Record<string, string>;
  /** What `innerText()` answers, by target description. Default: empty, or a code for the dialog. */
  texts?: Record<string, string>;
  /** What `isVisible()` answers, by target description. Default: visible. */
  visible?: Record<string, boolean>;
  /** What `count()` answers, by target description. Default: 1, or 0 for what a working admin does not show. */
  counts?: Record<string, number>;
  /** The page a second browser context gives, for a journey that signs in a second person. */
  second?: Page;
  /** Makes `waitFor` reject for the targets this answers true for, as a timeout would. */
  rejectWaitFor?: (target: string) => boolean;
  /** Runs when a target is clicked, for a step that moves the page. */
  onClick?: Record<string, () => void>;
  /** Makes `waitForResponse` answer only once `release()` is called, as a request still in flight. */
  holdResponses?: boolean;
  /**
   * What `waitForResponse` answers, by API path, for a POST. A list is answered in turn, and its
   * last answer stays.
   */
  answers?: Record<string, FakeAnswer | readonly FakeAnswer[]>;
  /** The API paths a click on a target sends a request to, told to `page.on("request")`. */
  requestsOnClick?: Record<string, readonly string[]>;
  /** What a locator's `evaluate` answers, by target description. Default: a decoded stored picture. */
  evaluations?: Record<string, unknown>;
  /** What the page's `evaluate` answers, told what it was given. Default: undefined. */
  pageEvaluation?: (argument: unknown) => unknown;
}

/** A picture the browser decoded, read from a store. */
export const DECODED = { width: 640, src: "https://private.example.invalid/signed" };

export interface FakeAnswer {
  status?: number;
  body?: unknown;
  /** The headers of the request that was answered. */
  headers?: Record<string, string>;
}

function apiResponse(path: string, answer: FakeAnswer) {
  const status = answer.status ?? 200;
  return {
    url: () => `https://api.example.test${path}`,
    ok: () => status >= 200 && status < 300,
    status: () => status,
    json: async () => answer.body ?? {},
    request: () => ({ method: () => "POST", allHeaders: async () => answer.headers ?? {} }),
  };
}

interface LocatorOptions {
  name?: string | RegExp;
  exact?: boolean;
  hasText?: string | RegExp;
  has?: unknown;
}

function text(value: string | RegExp | undefined): string {
  return value instanceof RegExp ? String(value) : JSON.stringify(value);
}

function describeRole(role: string, options?: LocatorOptions): string {
  const name = options?.name === undefined ? "" : `,${text(options.name)}`;
  return `role(${role}${name}${options?.exact === true ? ",exact" : ""})`;
}

function describeText(kind: string, value: string | RegExp, options?: LocatorOptions): string {
  return `${kind}(${text(value)}${options?.exact === true ? ",exact" : ""})`;
}

// Targets a normally working admin does not show: the community switcher (an identity of a proof
// run belongs to one community) and the empty and error screen of the community list. They count 0
// unless a test says otherwise.
const ABSENT_BY_DEFAULT = new Set([
  'css([data-slot="switcher"])',
  'role(heading,"Your communities",exact)',
  // An account waiting for a set-up code is offered no way to set up.
  'role(button,"Use an authenticator app",exact)',
  'role(heading,"Set up two-step sign-in",exact)',
]);

// The code a working admin shows after an invitation is sent. Made of parts, so no whole code is
// written in the source.
export const INVITATION_CODE = ["ABCD", "EFGH", "JKMN", "PQRS"].join("-");
const CODE_GROUP = 'role(group,"Invitation code",exact)';

/** The answer to the admin's accept request, or with `OPTIONS` to the browser's preflight of it. */
export function acceptAnswer(status = 200, method = "POST") {
  return {
    url: () => "https://api.example.test/v1/invitations/accept",
    ok: () => status >= 200 && status < 300,
    status: () => status,
    request: () => ({ method: () => method }),
  };
}

export interface FakePage {
  page: Page;
  /** Every action in order: `click <target>`, `fill <target>`, `goto`, and so on. */
  log: string[];
  setUrl(url: string): void;
  /** How many `waitForResponse` promises are still waiting for `release()`. */
  held(): number;
  /** Answers every held `waitForResponse`. */
  release(): void;
}

export function fakePage(options: FakeOptions = {}): FakePage {
  const log: string[] = [];
  let currentUrl = "about:blank";
  const waiting: Array<() => void> = [];
  const listeners: Array<(request: unknown) => void> = [];
  const given = new Map<string, FakeAnswer[]>(
    Object.entries(options.answers ?? {}).map(([path, answer]) => [
      path,
      [answer].flat() as FakeAnswer[],
    ]),
  );

  function locator(target: string): Record<string, unknown> {
    const child = (suffix: string) => locator(target === "" ? suffix : `${target} > ${suffix}`);
    const self: Record<string, unknown> = {
      target,
      and: (other: { target?: string }) => child(`and(${other.target ?? "?"})`),
      click: async () => {
        log.push(`click ${target}`);
        for (const path of options.requestsOnClick?.[target] ?? []) {
          const sent = { url: () => `https://api.example.test${path}`, method: () => "POST" };
          for (const listener of listeners) listener(sent);
        }
        options.onClick?.[target]?.();
      },
      fill: async () => void log.push(`fill ${target}`),
      check: async () => void log.push(`check ${target}`),
      selectOption: async () => void log.push(`select ${target}`),
      press: async (key: string) => void log.push(`press ${key} ${target}`),
      setInputFiles: async () => void log.push(`setInputFiles ${target}`),
      scrollIntoViewIfNeeded: async () => undefined,
      evaluate: async () => {
        log.push(`evaluate ${target}`);
        return options.evaluations?.[target] ?? DECODED;
      },
      waitFor: async () => {
        log.push(`waitFor ${target}`);
        if (options.rejectWaitFor?.(target) === true) {
          throw new Error("timed out");
        }
      },
      isVisible: async () => options.visible?.[target] ?? true,
      count: async () => options.counts?.[target] ?? (ABSENT_BY_DEFAULT.has(target) ? 0 : 1),
      inputValue: async () => options.values?.[target] ?? "",
      innerText: async () => {
        log.push(`read ${target}`);
        return options.texts?.[target] ?? (target.endsWith(CODE_GROUP) ? INVITATION_CODE : "");
      },
      first: () => child("first"),
      filter: (filter: LocatorOptions) =>
        child(filter.has === undefined ? `filter(${text(filter.hasText)})` : "filter(has)"),
      or: () => child("or"),
      locator: (selector: string) => child(`css(${selector})`),
      getByRole: (role: string, roleOptions?: LocatorOptions) =>
        child(describeRole(role, roleOptions)),
      getByLabel: (label: string | RegExp, labelOptions?: LocatorOptions) =>
        child(describeText("label", label, labelOptions)),
      getByText: (value: string | RegExp, textOptions?: LocatorOptions) =>
        child(describeText("text", value, textOptions)),
    };
    return self;
  }

  const root = locator("");
  const page: Record<string, unknown> = {
    goto: async (url: string) => {
      currentUrl = url;
      log.push("goto");
    },
    url: () => currentUrl,
    reload: async () => void log.push("reload"),
    route: async (pattern: string) => void log.push(`route ${pattern}`),
    evaluate: async (_run: unknown, argument: unknown) => {
      log.push("evaluate");
      return options.pageEvaluation?.(argument);
    },
    close: async () => void log.push("page closed"),
    unroute: async (pattern: string) => void log.push(`unroute ${pattern}`),
    emulateMedia: async (media: { media?: string | null }) =>
      void log.push(`emulateMedia ${String(media.media)}`),
    // A wait for a path in `answers`, or for the accept request, which is answered with success,
    // is neither logged nor held.
    waitForResponse: async (matches?: (response: unknown) => boolean) => {
      for (const [path, queue] of given) {
        const answer = queue[0] ?? {};
        const response = apiResponse(path, answer);
        if (matches?.(response) === true) {
          if (queue.length > 1) queue.shift();
          return response;
        }
      }
      const accepted = acceptAnswer();
      if (matches?.(accepted) === true) {
        return accepted;
      }
      log.push("waitForResponse");
      if (options.holdResponses === true) {
        await new Promise<void>((resolve) => waiting.push(resolve));
      }
      return {};
    },
    waitForLoadState: async () => void log.push("waitForLoadState"),
    waitForTimeout: async (ms: number) => void log.push(`waitForTimeout ${ms}`),
    waitForURL: async (matches: (url: URL) => boolean) => {
      log.push("waitForURL");
      if (!matches(new URL(currentUrl))) {
        throw new Error("the page never reached the awaited address");
      }
    },
    on: (event: string, listener: (request: unknown) => void) => {
      if (event === "request") listeners.push(listener);
    },
    off: () => undefined,
    context: () => ({
      newPage: async () => options.second,
      browser: () => ({
        newContext: async () => ({
          newPage: async () => options.second,
          close: async () => void log.push("context closed"),
        }),
      }),
    }),
    frameLocator: (selector: string) => locator(`frame(${selector})`),
    locator: root.locator,
    getByRole: root.getByRole,
    getByLabel: root.getByLabel,
    getByText: root.getByText,
  };
  return {
    page: page as unknown as Page,
    log,
    setUrl(url) {
      currentUrl = url;
    },
    held: () => waiting.length,
    release() {
      for (const resolve of waiting.splice(0)) resolve();
    },
  };
}
