import { request as httpsRequest } from "node:https";

import type { Page } from "@playwright/test";

import { listFilesBuckets, realInboxDeps, type AwsOptions } from "./aws.js";
import type { InboxSource, SinkInbox } from "./inbox.js";
import { isLocalName, LOCAL_ZONE } from "./local-names.js";
import { contextOptions, type Scheme } from "./screens.js";
import type { Target } from "./state.js";
import { readZones } from "./zones.js";
import {
  assertStripeSetupFee,
  assertStripeTestCheckoutUrl,
  guardCheckoutRoute,
  isStripeTestCheckoutUrl,
  payWithTestCard,
} from "../journeys/lib/stripe.js";
import {
  assertLocalCheckoutUrl,
  assertLocalSetupFee,
  guardLocalCheckoutRoute,
  isLocalCheckoutUrl,
  payLocally,
  type LocalLineItems,
} from "../journeys/lib/stripe-local.js";

// What differs between a staging run and a local rehearsal, in one place: which names a run may
// reach, where mail is read from, which Checkout page the payment step accepts, how the browser
// is started, and whether it may skip certificate checks. Staging is the default everywhere and
// never skips certificate checks and never remaps a name.

export { isLocalName } from "./local-names.js";

/** The Checkout page a target accepts, and the step that pays on it. */
export interface CheckoutRules {
  isCheckoutUrl(raw: string): boolean;
  /** Throws, without quoting the address, unless the address is this target's own test Checkout. */
  assertCheckoutUrl(raw: string): void;
  guardCheckoutRoute(page: Page): Promise<void>;
  /** On the Checkout page, before paying: fails unless the sign-up carries the setup fee, once. */
  assertSetupFee(page: Page): Promise<void>;
  pay(page: Page, email: string): Promise<void>;
}

/** What staging needs to find its inbox. The local target ignores it. */
export interface InboxInputs {
  zone: string;
  inboxBucket: string;
  accountId: string;
}

export interface LaunchOptions {
  args?: string[];
}

export interface TargetContextOptions {
  colorScheme: Scheme;
  viewport: { width: number; height: number };
  /** Present, and true, for the local target only. */
  ignoreHTTPSErrors?: true;
}

/** A request the harness sends itself, as the parish app does: no browser, no `Origin`. */
export interface SendRequest {
  url: string;
  method: "GET" | "POST" | "DELETE";
  headers: Record<string, string>;
  body?: string;
}

export interface SendResponse {
  status: number;
  text: string;
}

/** The longest one of the harness's own requests waits. */
export const SEND_TIMEOUT_MS = 30_000;

export interface ProofTarget {
  readonly name: Target;
  /** True if a run on this target may reach this host name. */
  acceptsName(name: string): boolean;
  /** The API's own origin for the run's zone. */
  apiOrigin(zone: string): string;
  /** The hostname sign-in is served on. Its routes answer 404 on any other. */
  authOrigin(zone: string): string;
  /** Sends one request and follows no redirect. */
  send(request: SendRequest): Promise<SendResponse>;
  /**
   * Posts an empty JSON object to `path` exactly as it is written, and gives the status. `fetch`
   * and `URL` resolve `..` before sending, so they cannot ask for such a path.
   */
  rawPostStatus(origin: string, path: string): Promise<number>;
  /** Fetches a published file from the files address, with no session. */
  publicFile(url: string): Promise<SendResponse>;
  /** The same, as the file's own bytes: a picture is not text. */
  publicBytes(url: string): Promise<{ status: number; bytes: Uint8Array }>;
  readonly checkout: CheckoutRules;
  inbox(inputs: InboxInputs): InboxSource;
  /** What is passed to `chromium.launch`. */
  readonly launchOptions: LaunchOptions;
  /** What is passed to `browser.newContext`. */
  contextOptions(scheme: Scheme): TargetContextOptions;
}

/** The slice of Playwright's `chromium` this uses, so a test can see what it is given. */
export interface BrowserLauncher<B> {
  launch(options: LaunchOptions): Promise<B>;
}

export function launchBrowser<B>(target: ProofTarget, launcher: BrowserLauncher<B>): Promise<B> {
  return launcher.launch(target.launchOptions);
}

/** The slice of a Playwright `Browser` this uses. */
export interface ContextOpener<C> {
  newContext(options: TargetContextOptions): Promise<C>;
}

export function newTargetContext<C>(
  target: ProofTarget,
  browser: ContextOpener<C>,
  scheme: Scheme,
): Promise<C> {
  return browser.newContext(target.contextOptions(scheme));
}

// ---- staging ----------------------------------------------------------------------------------

export class OutsideStaging extends Error {
  constructor() {
    // No host: it may name a parish.
    super("a staging run sends only to its own zone and files bucket");
    this.name = "OutsideStaging";
  }
}

export interface StagingOptions {
  /** The run's zone. Preflight refuses any run whose zone is not the committed staging one. */
  zone?: () => string;
  /** How a raw request is made. A test gives a fake. */
  request?: typeof httpsRequest;
}

const RAW_BODY = "{}";
const RAW_HEADERS = {
  "content-type": "application/json",
  "content-length": String(Buffer.byteLength(RAW_BODY)),
};

/** Staging: A1's S3 reader with its checks, Stripe's own test Checkout and the published test card. */
export function createStagingTarget(
  aws: AwsOptions = {},
  options: StagingOptions = {},
): ProofTarget {
  const zone = options.zone ?? (() => readZones().staging);
  let filesHost: Promise<string | undefined> | undefined;
  /** The files bucket's own host, asked for once, and only when a link leads out of the zone. */
  const filesBucketHost = (): Promise<string | undefined> =>
    (filesHost ??= listFilesBuckets(aws).then((names) =>
      // More than one would leave it unclear which is this stack's.
      names.length === 1 ? `${String(names[0])}.s3.ap-southeast-2.amazonaws.com` : undefined,
    ));

  /** https to the run's zone, or to the files bucket where a signed download lives. */
  async function assertAllowed(raw: string): Promise<void> {
    let url: URL;
    try {
      url = new URL(raw);
    } catch {
      throw new OutsideStaging();
    }
    if (url.protocol !== "https:" || url.username !== "" || url.password !== "" || url.port) {
      throw new OutsideStaging();
    }
    const own = zone().toLowerCase();
    if (url.hostname === own || url.hostname.endsWith(`.${own}`)) {
      return;
    }
    if (url.hostname !== (await filesBucketHost())) {
      throw new OutsideStaging();
    }
  }

  const target: ProofTarget = {
    name: "staging",
    acceptsName: (name) => !isLocalName(name) && name.toLowerCase() !== "localhost",
    apiOrigin: (zone) => `https://au.api.${zone}`,
    authOrigin: (zone) => `https://auth.au.${zone}`,
    async send({ url, method, headers, body }) {
      await assertAllowed(url);
      const response = await fetch(url, {
        method,
        headers,
        ...(body === undefined ? {} : { body }),
        redirect: "manual",
        signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
      });
      return { status: response.status, text: await response.text() };
    },
    async rawPostStatus(origin, path) {
      await assertAllowed(origin);
      const request = options.request ?? httpsRequest;
      return new Promise((resolve, reject) => {
        const sending = request(
          {
            host: new URL(origin).hostname,
            port: 443,
            method: "POST",
            path,
            headers: RAW_HEADERS,
            signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
          },
          (response) => {
            response.resume();
            resolve(response.statusCode ?? 0);
          },
        );
        sending.on("error", reject);
        sending.end(RAW_BODY);
      });
    },
    async publicFile(url) {
      if (!url.startsWith("https://")) {
        throw new Error("a published file's address must be https");
      }
      return target.send({ url, method: "GET", headers: {} });
    },
    async publicBytes(url) {
      if (!url.startsWith("https://")) {
        throw new Error("a published file's address must be https");
      }
      await assertAllowed(url);
      const response = await fetch(url, {
        redirect: "manual",
        signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
      });
      return { status: response.status, bytes: new Uint8Array(await response.arrayBuffer()) };
    },
    checkout: {
      isCheckoutUrl: isStripeTestCheckoutUrl,
      assertCheckoutUrl: assertStripeTestCheckoutUrl,
      guardCheckoutRoute,
      assertSetupFee: assertStripeSetupFee,
      pay: payWithTestCard,
    },
    inbox: (inputs) => realInboxDeps(inputs.zone, inputs.inboxBucket, inputs.accountId, aws),
    launchOptions: {},
    contextOptions: (scheme) => contextOptions(scheme),
  };
  return target;
}

export const stagingTarget: ProofTarget = createStagingTarget();

// ---- local ------------------------------------------------------------------------------------

/** The names the local proxy serves. Every one ends in `.localhost`. */
export const LOCAL_NAMES: readonly string[] = [
  "admin.localhost",
  "api.localhost",
  "auth.localhost",
  "webhooks.localhost",
  "ops.localhost",
  "checkout.localhost",
  // The GivingJar stand-in's pages.
  "giving.localhost",
];

export const LOCAL_PROXY_PORT = 8443;

export class NotALocalName extends Error {
  constructor() {
    super("the local target serves .localhost names only");
    this.name = "NotALocalName";
  }
}

export interface LocalTargetOptions {
  /** The rehearsal's mail sink, read in the same process. */
  sink: SinkInbox["sink"];
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** Defaults to {@link LOCAL_NAMES}. Any name that does not end in `.localhost` is refused. */
  names?: readonly string[];
  /** Where the proxy listens. Defaults to 8443. */
  port?: number;
  /** The stand-in's public bucket, read in the same process: the local stack has no files address. */
  publicObjects?: ReadonlyMap<string, { readonly bytes: Uint8Array }>;
  /** The fake Stripe's session lines, read in the same process. */
  checkoutLineItems?: LocalLineItems;
}

/**
 * Node does not read the browser's host rules, so this connects to the proxy on loopback itself,
 * under the address's own name, and accepts the rehearsal's certificate. `.localhost` names only.
 */
function sendToLocalProxy(
  { url, method, headers, body }: SendRequest,
  port: number,
  rawPath?: string,
): Promise<SendResponse> {
  const address = new URL(url);
  if (address.protocol !== "https:" || !isLocalName(address.hostname)) {
    throw new NotALocalName();
  }
  return new Promise((resolve, reject) => {
    const sending = httpsRequest(
      {
        host: "127.0.0.1",
        port,
        servername: address.hostname,
        method,
        path: rawPath ?? `${address.pathname}${address.search}`,
        headers: {
          ...headers,
          host: address.hostname,
          ...(body === undefined ? {} : { "content-length": String(Buffer.byteLength(body)) }),
        },
        rejectUnauthorized: false,
        signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
      },
      (response) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => chunks.push(chunk));
        response.on("error", reject);
        response.on("end", () => {
          resolve({
            status: response.statusCode ?? 0,
            text: Buffer.concat(chunks).toString("utf8"),
          });
        });
      },
    );
    sending.on("error", reject);
    sending.end(body);
  });
}

/** The files address the local stack's API is given. It resolves nowhere. */
const LOCAL_FILES_ORIGIN = "https://files.invalid";

/**
 * Local: the sink for mail, the fake Checkout on `checkout.localhost`, and a browser that maps each
 * `.localhost` name's port 443 to the proxy and accepts its local certificate. Only here.
 */
export function createLocalTarget(options: LocalTargetOptions): ProofTarget {
  const names = options.names ?? LOCAL_NAMES;
  for (const name of names) {
    if (!isLocalName(name)) {
      throw new NotALocalName();
    }
  }
  const port = options.port ?? LOCAL_PROXY_PORT;
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new Error("the local proxy port must be a port number");
  }
  // The parish addresses are any one name under the local zone, so they get one wildcard rule.
  // Then nothing else resolves, so the browser reaches nothing outside this computer. An
  // address written as numbers is matched too, so loopback is excluded by both its names.
  const rules = [
    ...[...names, `*.${LOCAL_ZONE}`].map((name) => `MAP ${name}:443 127.0.0.1:${port}`),
    "MAP * ~NOTFOUND",
    "EXCLUDE 127.0.0.1",
    "EXCLUDE localhost",
  ].join(",");
  const now = options.now ?? ((): number => Date.now());
  const sleep =
    options.sleep ?? ((ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms)));
  function publicObject(url: string): { readonly bytes: Uint8Array } | undefined {
    const address = new URL(url);
    if (address.origin !== LOCAL_FILES_ORIGIN) {
      throw new Error("not the local stack's files address");
    }
    if (options.publicObjects === undefined) {
      throw new Error("the local target was not given the stand-in bucket");
    }
    return options.publicObjects.get(address.pathname.slice(1));
  }
  return {
    name: "local",
    acceptsName: isLocalName,
    apiOrigin: () => "https://api.localhost",
    authOrigin: () => "https://auth.localhost",
    async send(request) {
      return sendToLocalProxy(request, port);
    },
    async rawPostStatus(origin, path) {
      const request = {
        url: origin,
        method: "POST" as const,
        headers: RAW_HEADERS,
        body: RAW_BODY,
      };
      return (await sendToLocalProxy(request, port, path)).status;
    },
    async publicFile(url) {
      const object = publicObject(url);
      return object === undefined
        ? { status: 404, text: "" }
        : { status: 200, text: Buffer.from(object.bytes).toString("utf8") };
    },
    async publicBytes(url) {
      const object = publicObject(url);
      return object === undefined
        ? { status: 404, bytes: new Uint8Array() }
        : { status: 200, bytes: object.bytes };
    },
    checkout: {
      isCheckoutUrl: isLocalCheckoutUrl,
      assertCheckoutUrl: assertLocalCheckoutUrl,
      guardCheckoutRoute: guardLocalCheckoutRoute,
      assertSetupFee: (page) => assertLocalSetupFee(page, options.checkoutLineItems),
      pay: (page) => payLocally(page),
    },
    inbox: () => ({ sink: options.sink, now, sleep }),
    launchOptions: { args: [`--host-resolver-rules=${rules}`] },
    contextOptions: (scheme) => ({ ...contextOptions(scheme), ignoreHTTPSErrors: true }),
  };
}
