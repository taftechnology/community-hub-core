import type { Page } from "@playwright/test";

import { realInboxDeps, type AwsOptions } from "./aws.js";
import type { InboxSource, SinkInbox } from "./inbox.js";
import { isLocalName } from "./local-names.js";
import { contextOptions, type Scheme } from "./screens.js";
import type { Target } from "./state.js";
import {
  assertStripeTestCheckoutUrl,
  guardCheckoutRoute,
  isStripeTestCheckoutUrl,
  payWithTestCard,
} from "../journeys/lib/stripe.js";
import {
  assertLocalCheckoutUrl,
  guardLocalCheckoutRoute,
  isLocalCheckoutUrl,
  payLocally,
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

export interface ProofTarget {
  readonly name: Target;
  /** True if a run on this target may reach this host name. */
  acceptsName(name: string): boolean;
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

/** Staging: A1's S3 reader with its checks, Stripe's own test Checkout and the published test card. */
export function createStagingTarget(aws: AwsOptions = {}): ProofTarget {
  return {
    name: "staging",
    acceptsName: (name) => !isLocalName(name) && name.toLowerCase() !== "localhost",
    checkout: {
      isCheckoutUrl: isStripeTestCheckoutUrl,
      assertCheckoutUrl: assertStripeTestCheckoutUrl,
      guardCheckoutRoute,
      pay: payWithTestCard,
    },
    inbox: (inputs) => realInboxDeps(inputs.zone, inputs.inboxBucket, inputs.accountId, aws),
    launchOptions: {},
    contextOptions: (scheme) => contextOptions(scheme),
  };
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
}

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
  const rules = names.map((name) => `MAP ${name}:443 127.0.0.1:${port}`).join(",");
  const now = options.now ?? ((): number => Date.now());
  const sleep =
    options.sleep ?? ((ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms)));
  return {
    name: "local",
    acceptsName: isLocalName,
    checkout: {
      isCheckoutUrl: isLocalCheckoutUrl,
      assertCheckoutUrl: assertLocalCheckoutUrl,
      guardCheckoutRoute: guardLocalCheckoutRoute,
      pay: (page) => payLocally(page),
    },
    inbox: () => ({ sink: options.sink, now, sleep }),
    launchOptions: { args: [`--host-resolver-rules=${rules}`] },
    contextOptions: (scheme) => ({ ...contextOptions(scheme), ignoreHTTPSErrors: true }),
  };
}
