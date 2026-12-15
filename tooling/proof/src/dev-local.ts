import { createHash, X509Certificate } from "node:crypto";

import { LocalStackError } from "@community-hub/local-stack/errors";
import { assertLocalHostnames, LOCAL_HOSTNAMES } from "@community-hub/local-stack/server";
import type { LocalHostnames } from "@community-hub/local-stack/server";

import { registerSecretValue, setKnownValues } from "./filter.js";
import type { Out } from "./out.js";
import { createCleanup, type Cleanup } from "./rehearse.js";
import type { LaunchOptions, ProofTarget, TargetContextOptions } from "./target.js";

// `pnpm dev:local` (`node --import tsx tooling/proof/src/cli.ts dev`; one process: the `tsx` command's parent SIGKILLs a child that does not confirm a relayed signal within 30 ms, which would kill the clean-up): the local stack with the ops console, one community owner
// and one ops operator, and a headed Chrome window with virtual passkey devices, for a person to
// click through by hand. Everything is made up for the run, on `.localhost` names, and held in
// memory. It stays up until Ctrl-C, the browser disconnecting or the last tab closing.
//
// The ready block and the mail lines hold addresses, links and codes, which the output filter
// withholds by design. They go through a raw writer that only the `dev` branch of cli.ts builds
// and passes in. Every other line is a progress word and goes through the filtered `out`.

/** Where the ready block and the mail lines are written. Never given to any other command. */
export interface RawWriter {
  write(text: string): void;
}

// ---- the stack and the browser, as this command sees them -------------------------------------

/** One sent email, as the mail sink keeps it. */
export type DevMailRecord =
  | { kind: "otp"; to: string; code: string }
  | { kind: "invitation"; to: string; link: string }
  | { kind: "notice"; to: string; noticeKind: string }
  | { kind: "form_notice"; to: string }
  | { kind: "form_confirmation"; to: string };

/** What a started stack gives the command. All values are made up for this run. */
export interface DevStack {
  target: ProofTarget;
  hostnames: { ops: string; admin: string };
  /** Every mail the API has "sent", oldest first. */
  sink: { records(): readonly DevMailRecord[] };
  operator: { email: string; enrolmentCode: string };
  owner: { email: string; communitySlug: string; setupCode: string };
  /** PEMs of the stack's own certificates (the rehearsal CA and the leaf certificates it serves). */
  trustedCertificates: readonly string[];
}

/** A start-up step that failed with a word to print. */
export class DevFailure extends Error {
  readonly word: string;
  constructor(word: string) {
    super(word);
    this.name = "DevFailure";
    this.word = word;
  }
}

export interface DevPage {
  goto(url: string): Promise<unknown>;
  on(event: "close", listener: () => void): unknown;
}

export interface DevCdpSession {
  send(method: string, params?: Record<string, unknown>): Promise<unknown>;
  on(event: string, listener: (payload: never) => void): unknown;
}

export interface DevContext {
  newPage(): Promise<DevPage>;
  newCDPSession(page: DevPage): Promise<DevCdpSession>;
  on(event: "page", listener: (page: DevPage) => void): unknown;
}

export interface DevBrowser {
  newContext(options: DevContextOptions): Promise<DevContext>;
  on(event: "disconnected", listener: () => void): unknown;
  close(): Promise<void>;
}

/** The target's context options, with the window's own size in place of the proof viewport. */
export type DevContextOptions = Omit<TargetContextOptions, "viewport"> & { viewport: null };

export interface DevLauncher {
  launch(options: DevLaunchOptions): Promise<DevBrowser>;
}

export type DevLaunchOptions = LaunchOptions & { channel: "chrome"; headless: false };

/** The signals the command stops on, and the exit it uses if one arrives before the stack is up. */
export interface DevProc {
  on(event: "SIGINT" | "SIGTERM", listener: () => void): unknown;
  off(event: "SIGINT" | "SIGTERM", listener: () => void): unknown;
  exit(code: number): void;
}

export interface DevDeps {
  /** Starts everything, adding each stop step to `cleanup` as soon as that part is up. */
  startStack(
    cleanup: Cleanup,
    out: Out,
    hostnames: Partial<LocalHostnames> | undefined,
  ): Promise<DevStack>;
  launcher: DevLauncher;
  proc: DevProc;
  clock: { sleep(ms: number): Promise<void> };
}

export interface DevOptions {
  /** Left out by the CLI. A name that is not `.localhost` is refused before anything starts. */
  hostnames?: Partial<LocalHostnames>;
}

// ---- the browser window -----------------------------------------------------------------------

/** The base64 SHA-256 of each certificate's SubjectPublicKeyInfo, as Chrome's SPKI list wants. */
export function spkiHashes(pems: readonly string[]): string[] {
  return pems.map((pem) =>
    createHash("sha256")
      .update(new X509Certificate(pem).publicKey.export({ type: "spki", format: "der" }))
      .digest("base64"),
  );
}

/**
 * A headed Chrome (the real one, not Playwright's build), with the target's own name mapping.
 * The window is a person's browser, so it trusts only the stack's own certificates, by their
 * public-key hashes (Chrome's `--ignore-certificate-errors-spki-list`), and never switches
 * certificate checking off for other sites. Chrome honours that flag only with a user-data
 * directory, which Playwright's launch supplies as a temporary one.
 */
export function launchOptionsFor(
  target: ProofTarget,
  trustedCertificates: readonly string[],
): DevLaunchOptions {
  const args = [
    ...(target.launchOptions.args ?? []),
    `--ignore-certificate-errors-spki-list=${spkiHashes(trustedCertificates).join(",")}`,
  ];
  return { ...target.launchOptions, args, channel: "chrome", headless: false };
}

/** No `ignoreHTTPSErrors`: the window must not accept a forged certificate for any site. */
export function contextOptionsFor(target: ProofTarget): DevContextOptions {
  const { colorScheme } = target.contextOptions("light");
  return { colorScheme, viewport: null };
}

// ---- the virtual passkey devices --------------------------------------------------------------

export type DeviceKind = "internal" | "key";

/** A WebAuthn virtual credential, as Chrome's DevTools protocol reports it. */
export interface VirtualCredential {
  credentialId: string;
  rpId?: string | undefined;
  signCount?: number | undefined;
  [field: string]: unknown;
}

/** One DevTools protocol call, for the tab it names. */
export interface CdpCall {
  tab: string;
  method: string;
  params: Record<string, unknown>;
}

/** Which devices answer. Shared by every tab. */
export type Presence = "internal" | "key" | "both";

export interface PasskeyDevices {
  /** A tab's two devices exist. Returns what brings them in line with every other tab. */
  addTab(tab: string, devices: { internal: string; key: string }): CdpCall[];
  removeTab(tab: string): void;
  credentialAdded(tab: string, authenticatorId: string, credential: VirtualCredential): CdpCall[];
  credentialAsserted(
    tab: string,
    authenticatorId: string,
    credential: VirtualCredential,
  ): CdpCall[];
  presence(): Presence;
}

/**
 * Every tab has two virtual devices, a built-in one and a security key, and a virtual device
 * belongs to one tab. This keeps all tabs alike, as a pure rule: events in, protocol calls out.
 *
 * Which device answers (shared by all tabs): at the start only the built-in device. When it saves
 * an ops passkey, it is held back and the key answers, so the operator's second ops passkey goes
 * on the key (a device that already holds one refuses a second). When the key saves one, both
 * answer. A passkey for any other site changes nothing.
 *
 * Mirroring: a passkey saved in one tab is added to the same kind of device in every other tab,
 * and in each tab that opens later. After a sign-in, the updated copy, with its new sign counter,
 * replaces the copy in every other tab, or the server would refuse the stale counter. Copies are
 * matched by credential ID, so a copy that was added by mirroring is never mirrored again. The
 * private keys stay in this object's memory.
 */
export function createPasskeyDevices(opsRpId: string): PasskeyDevices {
  const tabs = new Map<string, { internal: string; key: string }>();
  const known = new Map<string, { kind: DeviceKind; credential: VirtualCredential }>();
  let presence: Presence = "internal";

  const kindOf = (tab: string, authenticatorId: string): DeviceKind | undefined => {
    const devices = tabs.get(tab);
    if (devices === undefined) {
      return undefined;
    }
    return devices.internal === authenticatorId
      ? "internal"
      : devices.key === authenticatorId
        ? "key"
        : undefined;
  };

  const presenceCalls = (tab: string): CdpCall[] => {
    const devices = tabs.get(tab);
    if (devices === undefined) {
      return [];
    }
    const set = (authenticatorId: string, enabled: boolean): CdpCall => ({
      tab,
      method: "WebAuthn.setAutomaticPresenceSimulation",
      params: { authenticatorId, enabled },
    });
    return [set(devices.internal, presence !== "key"), set(devices.key, presence !== "internal")];
  };

  const addCall = (tab: string, kind: DeviceKind, credential: VirtualCredential): CdpCall[] => {
    const devices = tabs.get(tab);
    return devices === undefined
      ? []
      : [
          {
            tab,
            method: "WebAuthn.addCredential",
            params: { authenticatorId: devices[kind], credential },
          },
        ];
  };

  const others = (tab: string): string[] => [...tabs.keys()].filter((other) => other !== tab);

  return {
    presence: () => presence,
    addTab(tab, devices) {
      tabs.set(tab, devices);
      const calls = presenceCalls(tab);
      for (const { kind, credential } of known.values()) {
        calls.push(...addCall(tab, kind, credential));
      }
      return calls;
    },
    removeTab(tab) {
      tabs.delete(tab);
    },
    credentialAdded(tab, authenticatorId, credential) {
      const kind = kindOf(tab, authenticatorId);
      // A copy this object put there is known already, and never goes round again.
      if (kind === undefined || known.has(credential.credentialId)) {
        return [];
      }
      known.set(credential.credentialId, { kind, credential });
      const calls = others(tab).flatMap((other) => addCall(other, kind, credential));
      if (credential.rpId === opsRpId) {
        const next: Presence | undefined =
          presence === "internal" && kind === "internal"
            ? "key"
            : presence === "key" && kind === "key"
              ? "both"
              : undefined;
        if (next !== undefined) {
          presence = next;
          calls.push(...[...tabs.keys()].flatMap(presenceCalls));
        }
      }
      return calls;
    },
    credentialAsserted(tab, authenticatorId, credential) {
      const existing = known.get(credential.credentialId);
      if (existing === undefined || kindOf(tab, authenticatorId) !== existing.kind) {
        return [];
      }
      // Only a newer counter replaces the copy the other tabs hold.
      if ((credential.signCount ?? 0) <= (existing.credential.signCount ?? 0)) {
        return [];
      }
      known.set(credential.credentialId, { kind: existing.kind, credential });
      return others(tab).flatMap((other) => {
        const devices = tabs.get(other);
        return devices === undefined
          ? []
          : [
              {
                tab: other,
                method: "WebAuthn.removeCredential",
                params: {
                  authenticatorId: devices[existing.kind],
                  credentialId: credential.credentialId,
                },
              },
              ...addCall(other, existing.kind, credential),
            ];
      });
    },
  };
}

interface CredentialEvent {
  authenticatorId: string;
  credential: VirtualCredential;
}

// ---- the ready block and the mail lines -------------------------------------------------------

export function readyBlock(stack: DevStack): string {
  const { ops, admin } = stack.hostnames;
  return [
    "",
    "=============== LOCAL STACK READY (made-up data, this Mac only) ===============",
    `Ops console      https://${ops}/   (enrol first, then sign in)`,
    `  operator       ${stack.operator.email}`,
    `  enrolment code ${stack.operator.enrolmentCode}`,
    "  roles          platform_admin, platform_security, platform_support",
    `Community admin  https://${admin}/   (Sign in)`,
    `  owner          ${stack.owner.email}`,
    `  community      ${stack.owner.communitySlug}`,
    `  set-up code    ${stack.owner.setupCode}`,
    "Passkeys: every tab has a built-in virtual device and a virtual security key.",
    "  Ops enrolment needs two passkeys: click Create passkey twice.",
    "Known limits:",
    "  - No Touch ID.",
    "  - A second admin passkey is refused in this window.",
    "  - Bulletins and media need S3 and answer 'could not be loaded'.",
    "Email codes and invitation links appear below as they are 'sent'.",
    "Close the Chrome window or press Ctrl-C to stop and remove everything.",
    "================================================================================",
    "",
  ].join("\n");
}

export function mailLine(record: DevMailRecord): string {
  if (record.kind === "otp") {
    return `[mail] sign-in code for ${record.to}: ${record.code}\n`;
  }
  if (record.kind === "invitation") {
    return `[mail] invitation for ${record.to}: ${record.link}\n`;
  }
  if (record.kind === "form_notice") {
    return `[mail] form notice to ${record.to}\n`;
  }
  if (record.kind === "form_confirmation") {
    return `[mail] form confirmation to ${record.to}\n`;
  }
  return `[mail] notice (${record.noticeKind}) to ${record.to}\n`;
}

// ---- the command ------------------------------------------------------------------------------

/** The one word a missing tool or a busy port is reported as. */
function wordFor(error: unknown): string | undefined {
  if (error instanceof LocalStackError) {
    return error.code === "port-busy" && error.port !== undefined
      ? `port-busy ${error.port}`
      : error.code;
  }
  if (error instanceof DevFailure) {
    return error.word;
  }
  return undefined;
}

const MAIL_POLL_MS = 500;
/** How long a signal waits for a start-up step in progress before tearing down anyway. */
const START_SETTLE_LIMIT_MS = 20_000;

/** Returns the process exit code: 0 for a stop the person asked for, 1 for a start that failed. */
export async function devCommand(
  options: DevOptions,
  deps: DevDeps,
  out: Out,
  raw: RawWriter,
): Promise<number> {
  const cleanup = createCleanup();
  let up = false;
  let signalled = false;
  let stop: () => void = () => undefined;
  const stopped = new Promise<void>((resolve) => {
    stop = resolve;
  });
  // The start-up steps in flight (the stack, the browser). A signal waits for them to settle.
  const inFlight = new Set<Promise<unknown>>();
  const track = <T>(step: Promise<T>): Promise<T> => {
    const settled = step.then(
      () => undefined,
      () => undefined,
    );
    inFlight.add(settled);
    void settled.then(() => inFlight.delete(settled));
    return step;
  };
  // Both signals do the same thing, once. A second one finds the work already under way.
  const onSignal = (): void => {
    if (signalled) {
      return;
    }
    signalled = true;
    if (up) {
      stop();
    } else {
      // Still starting: the step in progress is left to finish (Ctrl-C has already ended its child
      // processes, so this is short), for a bounded time. Then everything comes down, including
      // what that step registered meanwhile (see Cleanup), and only then does the process end.
      void (async (): Promise<void> => {
        const settled = (async (): Promise<void> => {
          while (inFlight.size > 0) {
            await Promise.all([...inFlight]);
          }
        })();
        await Promise.race([settled, deps.clock.sleep(START_SETTLE_LIMIT_MS)]);
        await cleanup.run();
      })().finally(() => deps.proc.exit(130));
    }
  };
  deps.proc.on("SIGINT", onSignal);
  deps.proc.on("SIGTERM", onSignal);
  try {
    let stack: DevStack;
    try {
      // The names are checked before anything starts, here as well as in the stack itself.
      assertLocalHostnames({ ...LOCAL_HOSTNAMES, ...options.hostnames });
      stack = await track(deps.startStack(cleanup, out, options.hostnames));
    } catch (error) {
      if (signalled) {
        return 130;
      }
      const word = wordFor(error);
      if (word === undefined) {
        throw error;
      }
      out.log(word);
      return 1;
    }
    if (signalled) {
      return 130;
    }
    out.log("stack: ready");
    registerSecretValue(stack.owner.setupCode);
    registerSecretValue(stack.owner.email);
    registerSecretValue(stack.operator.enrolmentCode);
    registerSecretValue(stack.operator.email);
    setKnownValues({ communitySlug: stack.owner.communitySlug });

    let browser: DevBrowser;
    let context: DevContext;
    try {
      browser = await track(
        deps.launcher.launch(launchOptionsFor(stack.target, stack.trustedCertificates)),
      );
      const opened = browser;
      let closing: Promise<void> | undefined;
      cleanup.add(() => (closing ??= opened.close()));
      browser.on("disconnected", stop);
      if (signalled) {
        return 130;
      }
      context = await track(browser.newContext(contextOptionsFor(stack.target)));
    } catch {
      if (signalled) {
        return 130;
      }
      out.log("chrome");
      return 1;
    }
    if (signalled) {
      return 130;
    }
    const devices = createPasskeyDevices(stack.hostnames.ops);
    const sessions = new Map<string, DevCdpSession>();
    const pages = new Set<DevPage>();
    const wired = new Map<DevPage, Promise<void>>();
    let tabCount = 0;

    // Protocol calls go out one at a time, in the order the events came in.
    let queue: Promise<void> = Promise.resolve();
    const send = (calls: CdpCall[]): void => {
      if (calls.length === 0) {
        return;
      }
      queue = queue.then(async () => {
        for (const call of calls) {
          try {
            await sessions.get(call.tab)?.send(call.method, call.params);
          } catch {
            // A tab that has gone away, or a copy Chrome already holds: the rest still go.
          }
        }
      });
    };

    const wire = (page: DevPage): Promise<void> => {
      const existing = wired.get(page);
      if (existing !== undefined) {
        return existing;
      }
      const tab = `tab-${(tabCount += 1)}`;
      pages.add(page);
      page.on("close", () => {
        pages.delete(page);
        sessions.delete(tab);
        devices.removeTab(tab);
        if (pages.size === 0) {
          stop();
        }
      });
      const ready = (async (): Promise<void> => {
        const cdp = await context.newCDPSession(page);
        await cdp.send("WebAuthn.enable", { enableUI: false });
        const add = async (transport: string): Promise<string> => {
          const created = (await cdp.send("WebAuthn.addVirtualAuthenticator", {
            options: {
              protocol: "ctap2",
              transport,
              hasResidentKey: true,
              hasUserVerification: true,
              isUserVerified: true,
              automaticPresenceSimulation: false,
            },
          })) as { authenticatorId: string };
          return created.authenticatorId;
        };
        const internal = await add("internal");
        const key = await add("usb");
        sessions.set(tab, cdp);
        cdp.on("WebAuthn.credentialAdded", ((event: CredentialEvent) => {
          send(devices.credentialAdded(tab, event.authenticatorId, event.credential));
        }) as (payload: never) => void);
        cdp.on("WebAuthn.credentialAsserted", ((event: CredentialEvent) => {
          send(devices.credentialAsserted(tab, event.authenticatorId, event.credential));
        }) as (payload: never) => void);
        send(devices.addTab(tab, { internal, key }));
      })();
      wired.set(page, ready);
      return ready;
    };
    context.on("page", (page) => {
      void wire(page).catch(() => undefined);
    });

    const open = async (url: string): Promise<void> => {
      const page = await context.newPage();
      await wire(page);
      await page.goto(url);
    };
    try {
      await open(`https://${stack.hostnames.ops}/`);
      await open(`https://${stack.hostnames.admin}/`);
    } catch {
      out.log("chrome");
      return 1;
    }

    raw.write(readyBlock(stack));
    // Each mail the API sends is printed once, in order.
    let printed = 0;
    const flush = (): void => {
      const records = stack.sink.records();
      for (const record of records.slice(printed)) {
        raw.write(mailLine(record));
      }
      printed = records.length;
    };
    let watching = true;
    cleanup.add(() => {
      watching = false;
    });
    void (async (): Promise<void> => {
      while (watching) {
        flush();
        await deps.clock.sleep(MAIL_POLL_MS);
      }
    })();

    up = true;
    if (signalled) {
      stop();
    }
    await stopped;
    return 0;
  } finally {
    await cleanup.run();
    // Kept on until everything is down, so that a second signal finds nothing more to do.
    deps.proc.off("SIGINT", onSignal);
    deps.proc.off("SIGTERM", onSignal);
  }
}
