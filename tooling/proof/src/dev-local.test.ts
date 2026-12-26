import { createHash, X509Certificate } from "node:crypto";

import { afterEach, afterAll, describe, expect, it } from "vitest";
import { createRehearsalCerts } from "@community-hub/local-stack/certs";
import { LocalStackError } from "@community-hub/local-stack/errors";

import {
  contextOptionsFor,
  createPasskeyDevices,
  DevFailure,
  devCommand,
  launchOptionsFor,
  mailLine,
  readyBlock,
  spkiHashes,
  type CdpCall,
  type DevBrowser,
  type DevCdpSession,
  type DevContext,
  type DevDeps,
  type DevLaunchOptions,
  type DevMailRecord,
  type DevPage,
  type DevStack,
  type VirtualCredential,
} from "./dev-local.js";
import { clearKnownValues } from "./filter.js";
import type { Cleanup } from "./rehearse.js";
import type { Out } from "./out.js";
import { createLocalTarget } from "./target.js";

afterEach(() => {
  clearKnownValues();
});

// Real certificates from the rehearsal helper (needs only openssl, no Docker).
const TEST_CERTS = createRehearsalCerts();
afterAll(() => TEST_CERTS.dispose());

/** Computed here, apart from the code under test. */
const expectedHash = (pem: string): string =>
  createHash("sha256")
    .update(new X509Certificate(pem).publicKey.export({ type: "spki", format: "der" }))
    .digest("base64");

const OPS = "ops.localhost";
const ADMIN = "admin.localhost";

function recordingOut() {
  const lines: string[] = [];
  const out: Out = {
    log: (line) => void lines.push(line),
    error: (error, step) => void lines.push(`error at ${step}: ${String(error)}`),
    json: (value) => JSON.stringify(value),
  };
  return { out, lines };
}

const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 5));

async function until(done: () => boolean): Promise<void> {
  for (let i = 0; i < 200 && !done(); i += 1) {
    await settle();
  }
  expect(done()).toBe(true);
}

// ---- fakes ------------------------------------------------------------------------------------

class FakeCdp implements DevCdpSession {
  readonly sent: { method: string; params: Record<string, unknown> | undefined }[] = [];
  readonly handlers = new Map<string, (payload: never) => void>();
  private next = 0;
  constructor(readonly name: string) {}
  send(method: string, params?: Record<string, unknown>): Promise<unknown> {
    this.sent.push({ method, params });
    if (method === "WebAuthn.addVirtualAuthenticator") {
      this.next += 1;
      return Promise.resolve({ authenticatorId: `${this.name}-device-${this.next}` });
    }
    return Promise.resolve({});
  }
  on(event: string, listener: (payload: never) => void): void {
    this.handlers.set(event, listener);
  }
  emit(event: string, payload: unknown): void {
    this.handlers.get(event)?.(payload as never);
  }
  calls(method: string) {
    return this.sent.filter((call) => call.method === method);
  }
}

class FakePage implements DevPage {
  readonly visited: string[] = [];
  private closers: (() => void)[] = [];
  goto(url: string): Promise<unknown> {
    this.visited.push(url);
    return Promise.resolve();
  }
  on(_event: "close", listener: () => void): void {
    this.closers.push(listener);
  }
  close(): void {
    for (const listener of this.closers) {
      listener();
    }
  }
}

class FakeContext implements DevContext {
  readonly pages: FakePage[] = [];
  readonly sessions: FakeCdp[] = [];
  private onPage: ((page: DevPage) => void) | undefined;
  newPage(): Promise<DevPage> {
    const page = new FakePage();
    this.pages.push(page);
    this.onPage?.(page);
    return Promise.resolve(page);
  }
  newCDPSession(): Promise<DevCdpSession> {
    const cdp = new FakeCdp(`tab${this.sessions.length + 1}`);
    this.sessions.push(cdp);
    return Promise.resolve(cdp);
  }
  on(_event: "page", listener: (page: DevPage) => void): void {
    this.onPage = listener;
  }
}

class FakeBrowser implements DevBrowser {
  readonly context = new FakeContext();
  contextOptions: unknown;
  private disconnect: (() => void)[] = [];
  closed = 0;
  constructor(private readonly calls: string[]) {}
  newContext(options: unknown): Promise<DevContext> {
    this.contextOptions = options;
    return Promise.resolve(this.context);
  }
  on(_event: "disconnected", listener: () => void): void {
    this.disconnect.push(listener);
  }
  close(): Promise<void> {
    this.closed += 1;
    this.calls.push("browser-closed");
    return Promise.resolve();
  }
  fireDisconnected(): void {
    for (const listener of this.disconnect) {
      listener();
    }
  }
}

const OWNER = {
  email: "proof-owner-abcdefgh@inbox.proof.localhost",
  communitySlug: "proof-0a1b2c3d",
  setupCode: "ABCDEFGHIJKLMNOP",
};
const OPERATOR = { email: "operator-a1b2c3@ops.localhost", enrolmentCode: "A".repeat(32) };

function world(
  script: {
    start?: (cleanup: Cleanup) => Promise<void>;
    /** The fake registers no stop of its own: `start` does, when it chooses. */
    noEarlyStop?: boolean;
    launch?: () => Promise<void>;
  } = {},
  options: Parameters<typeof devCommand>[0] = {},
) {
  const calls: string[] = [];
  const records: DevMailRecord[] = [];
  const launched: DevLaunchOptions[] = [];
  const browser = new FakeBrowser(calls);
  const listeners = new Map<string, Set<() => void>>();
  const exits: number[] = [];
  const sleepers: (() => void)[] = [];
  const stack: DevStack = {
    target: createLocalTarget({ sink: { records: () => [] } }),
    hostnames: { ops: OPS, admin: ADMIN },
    sink: { records: () => records },
    operator: OPERATOR,
    owner: OWNER,
    trustedCertificates: [
      TEST_CERTS.caCertPem,
      ...Object.values(TEST_CERTS.servers).map((s) => s.cert),
    ],
  };
  let started = 0;
  const deps: DevDeps = {
    async startStack(cleanup) {
      started += 1;
      calls.push("start");
      if (script.noEarlyStop !== true) {
        cleanup.add(() => void calls.push("stopped"));
      }
      await script.start?.(cleanup);
      return stack;
    },
    launcher: {
      async launch(launchOptions) {
        launched.push(launchOptions);
        await script.launch?.();
        return browser;
      },
    },
    proc: {
      on: (event, listener) =>
        void (listeners.get(event) ?? listeners.set(event, new Set()).get(event))?.add(listener),
      off: (event, listener) => void listeners.get(event)?.delete(listener),
      exit: (code) => {
        exits.push(code);
        calls.push(`exit ${code}`);
      },
    },
    clock: {
      sleep: () => new Promise<void>((resolve) => void sleepers.push(resolve)),
    },
  };
  const rawText: string[] = [];
  const raw = { write: (text: string) => void rawText.push(text) };
  const { out, lines } = recordingOut();
  const run = (): Promise<number> => devCommand(options, deps, out, raw);
  return {
    run,
    calls,
    records,
    launched,
    browser,
    exits,
    lines,
    raw: () => rawText.join(""),
    started: () => started,
    fire: (event: string) => {
      for (const listener of [...(listeners.get(event) ?? [])]) {
        listener();
      }
    },
    listenerCount: (event: string) => listeners.get(event)?.size ?? 0,
    tick: () => {
      for (const wake of sleepers.splice(0)) {
        wake();
      }
    },
    ready: () => until(() => rawText.join("").includes("LOCAL STACK READY")),
  };
}

// ---- the ready block and the mail -------------------------------------------------------------

describe("dev: the ready block", () => {
  it("names both addresses, the operator and owner values and the known limits, through the raw writer", async () => {
    const w = world();
    const done = w.run();
    await w.ready();
    const text = w.raw();
    for (const wanted of [
      `https://${OPS}/`,
      `https://${ADMIN}/`,
      OPERATOR.email,
      OPERATOR.enrolmentCode,
      OWNER.email,
      OWNER.communitySlug,
      OWNER.setupCode,
      "No Touch ID",
      "A second admin passkey is refused in this window",
      "Bulletins and media need S3",
    ]) {
      expect(text).toContain(wanted);
    }
    expect(text).toBe(readyBlock(stackOf(w)));
    w.fire("SIGINT");
    expect(await done).toBe(0);
  });

  it("keeps every address and code out of the filtered progress lines", async () => {
    const w = world();
    const done = w.run();
    await w.ready();
    w.fire("SIGINT");
    await done;
    const printed = w.lines.join("\n");
    for (const secret of [
      OWNER.email,
      OWNER.setupCode,
      OWNER.communitySlug,
      OPERATOR.email,
      OPERATOR.enrolmentCode,
    ]) {
      expect(printed).not.toContain(secret);
    }
    expect(w.lines).toContain("stack: ready");
  });

  it("opens the ops console and the admin, in that order, in two tabs", async () => {
    const w = world();
    const done = w.run();
    await w.ready();
    expect(w.browser.context.pages.map((page) => page.visited)).toEqual([
      [`https://${OPS}/`],
      [`https://${ADMIN}/`],
    ]);
    w.fire("SIGINT");
    await done;
  });
});

function stackOf(w: ReturnType<typeof world>): DevStack {
  return {
    target: createLocalTarget({ sink: { records: () => [] } }),
    hostnames: { ops: OPS, admin: ADMIN },
    sink: { records: () => w.records },
    operator: OPERATOR,
    owner: OWNER,
    trustedCertificates: [TEST_CERTS.caCertPem],
  };
}

describe("dev: the mail", () => {
  it("prints each record once, in order, as it arrives", async () => {
    const w = world();
    w.records.push({ kind: "otp", to: OWNER.email, code: "12345678" });
    const done = w.run();
    await w.ready();
    await until(() => w.raw().includes("[mail] sign-in code"));
    w.records.push(
      { kind: "invitation", to: "guest@inbox.proof.localhost", link: "https://admin.localhost/x" },
      { kind: "notice", to: OWNER.email, noticeKind: "backup_code_used" },
      { kind: "form_notice", to: OWNER.email },
      { kind: "form_confirmation", to: "guest@inbox.proof.localhost" },
    );
    w.tick();
    await until(() => w.raw().includes("[mail] form confirmation"));
    w.tick();
    await settle();
    const mail = w
      .raw()
      .split("\n")
      .filter((line) => line.startsWith("[mail]"));
    expect(mail).toEqual([
      `[mail] sign-in code for ${OWNER.email}: 12345678`,
      "[mail] invitation for guest@inbox.proof.localhost: https://admin.localhost/x",
      `[mail] notice (backup_code_used) to ${OWNER.email}`,
      `[mail] form notice to ${OWNER.email}`,
      "[mail] form confirmation to guest@inbox.proof.localhost",
    ]);
    expect(mail.map((line) => `${line}\n`)).toEqual(w.records.map((record) => mailLine(record)));
    w.fire("SIGINT");
    await done;
  });
});

// ---- stopping ---------------------------------------------------------------------------------

describe("dev: stopping", () => {
  it("stops on Ctrl-C: every clean-up once, last added first, and a second signal does nothing", async () => {
    const w = world();
    const done = w.run();
    await w.ready();
    w.fire("SIGINT");
    w.fire("SIGINT");
    w.fire("SIGTERM");
    expect(await done).toBe(0);
    expect(w.calls).toEqual(["start", "browser-closed", "stopped"]);
    expect(w.exits).toEqual([]);
    expect(w.listenerCount("SIGINT")).toBe(0);
    expect(w.listenerCount("SIGTERM")).toBe(0);
  });

  it("stops on a terminate signal", async () => {
    const w = world();
    const done = w.run();
    await w.ready();
    w.fire("SIGTERM");
    expect(await done).toBe(0);
    expect(w.calls).toEqual(["start", "browser-closed", "stopped"]);
  });

  it("stops when the browser disconnects", async () => {
    const w = world();
    const done = w.run();
    await w.ready();
    w.browser.fireDisconnected();
    w.browser.fireDisconnected();
    expect(await done).toBe(0);
    expect(w.calls).toEqual(["start", "browser-closed", "stopped"]);
  });

  it("stops when the last tab closes, and not before", async () => {
    const w = world();
    const done = w.run();
    await w.ready();
    const [first, second] = w.browser.context.pages as [FakePage, FakePage];
    first.close();
    await settle();
    expect(w.calls).toEqual(["start"]);
    second.close();
    expect(await done).toBe(0);
    expect(w.calls).toEqual(["start", "browser-closed", "stopped"]);
  });

  it("a signal while the stack is still starting brings down what started, then exits once the start has settled", async () => {
    let release: () => void = () => undefined;
    const w = world({ start: () => new Promise<void>((resolve) => (release = resolve)) });
    const done = w.run();
    await until(() => w.calls.includes("start"));
    w.fire("SIGINT");
    w.fire("SIGINT");
    await settle();
    // The step in progress is left to finish: nothing is torn down yet.
    expect(w.calls).toEqual(["start"]);
    expect(w.exits).toEqual([]);
    release();
    await until(() => w.exits.length > 0);
    expect(w.exits).toEqual([130]);
    expect(await done).toBe(130);
    expect(w.calls).toEqual(["start", "stopped", "exit 130"]);
    expect(w.calls.includes("browser-closed")).toBe(false);
  });

  it("a start that never settles is torn down anyway after the limit, then exits 130", async () => {
    const w = world({ start: () => new Promise<void>(() => undefined) });
    const done = w.run();
    await until(() => w.calls.includes("start"));
    w.fire("SIGINT");
    await settle();
    expect(w.calls).toEqual(["start"]);
    w.tick();
    await until(() => w.exits.length > 0);
    expect(w.calls).toEqual(["start", "stopped", "exit 130"]);
    expect(w.exits).toEqual([130]);
    void done;
  });

  it("a signal while the browser is launching closes it once the launch settles, then exits", async () => {
    let release: () => void = () => undefined;
    const w = world({ launch: () => new Promise<void>((resolve) => (release = resolve)) });
    const done = w.run();
    await until(() => w.launched.length > 0);
    w.fire("SIGINT");
    await settle();
    expect(w.exits).toEqual([]);
    release();
    await until(() => w.exits.length > 0);
    expect(w.calls.filter((call) => call === "browser-closed")).toEqual(["browser-closed"]);
    expect(w.calls.indexOf("browser-closed")).toBeLessThan(w.calls.indexOf("exit 130"));
    expect(await done).toBe(130);
  });

  it("a stop registered after the signal is still run, once, before the exit", async () => {
    let release: () => void = () => undefined;
    const w = world({
      noEarlyStop: true,
      start: (cleanup) =>
        new Promise<void>((resolve) => {
          release = () => {
            cleanup.add(() => void w.calls.push("late-stop"));
            resolve();
          };
        }),
    });
    const done = w.run();
    await until(() => w.calls.includes("start"));
    w.fire("SIGINT");
    await settle();
    expect(w.exits).toEqual([]);
    release();
    await until(() => w.exits.length > 0);
    expect(w.calls.filter((call) => call === "late-stop")).toEqual(["late-stop"]);
    expect(w.exits).toEqual([130]);
    expect(w.calls.indexOf("late-stop")).toBeLessThan(w.calls.indexOf("exit 130"));
    expect(await done).toBe(130);
    expect(w.calls.filter((call) => call === "late-stop")).toHaveLength(1);
  });

  it("a start that fails after the signal still has its late stop run, then exits 130", async () => {
    let fail: () => void = () => undefined;
    const w = world({
      noEarlyStop: true,
      start: (cleanup) =>
        new Promise<void>((_resolve, reject) => {
          fail = () => {
            cleanup.add(() => void w.calls.push("late-stop"));
            reject(new LocalStackError("docker", "docker is not installed or not running"));
          };
        }),
    });
    const done = w.run();
    await until(() => w.calls.includes("start"));
    w.fire("SIGTERM");
    await settle();
    expect(w.exits).toEqual([]);
    fail();
    await until(() => w.exits.length > 0);
    expect(w.calls.filter((call) => call === "late-stop")).toEqual(["late-stop"]);
    expect(w.calls.indexOf("late-stop")).toBeLessThan(w.calls.indexOf("exit 130"));
    expect(w.exits).toEqual([130]);
    expect(await done).toBe(130);
  });
});

// ---- failures ---------------------------------------------------------------------------------

describe("dev: one-word failures", () => {
  it.each([
    ["docker", new LocalStackError("docker", "docker is not installed or not running"), "docker"],
    [
      "port-busy",
      new LocalStackError("port-busy", "port 8443 is already in use", 8443),
      "port-busy 8443",
    ],
    [
      "openssl",
      new LocalStackError("openssl", "openssl is not installed or not on PATH"),
      "openssl",
    ],
    ["build", new DevFailure("build"), "build"],
  ])("prints %s, cleans up what started and exits 1", async (_name, error, word) => {
    const w = world({
      start: async () => {
        throw error;
      },
    });
    expect(await w.run()).toBe(1);
    expect(w.lines).toEqual([word]);
    expect(w.calls).toEqual(["start", "stopped"]);
    expect(w.raw()).toBe("");
    expect(w.listenerCount("SIGINT")).toBe(0);
  });

  it("prints chrome when Chrome cannot be launched, and stops the stack", async () => {
    const w = world({
      launch: async () => {
        throw new Error(
          "Chromium distribution 'chrome' is not found at /Applications/Google Chrome",
        );
      },
    });
    expect(await w.run()).toBe(1);
    expect(w.lines).toEqual(["stack: ready", "chrome"]);
    expect(w.calls).toEqual(["start", "stopped"]);
    expect(w.raw()).toBe("");
  });

  it("refuses a hostname that is not .localhost before anything starts", async () => {
    // If the check were skipped, the run would go on to the browser: make that end it.
    const w = world(
      {
        launch: async () => {
          throw new Error("must not be reached");
        },
      },
      { hostnames: { ops: "ops.example.com" } },
    );
    expect(await w.run()).toBe(1);
    expect(w.lines).toEqual(["hostname"]);
    expect(w.started()).toBe(0);
    expect(w.launched).toEqual([]);
  });

  it("lets an error it has no word for through", async () => {
    const w = world({
      start: async () => {
        throw new Error("unexpected");
      },
    });
    await expect(w.run()).rejects.toThrow("unexpected");
    expect(w.calls).toEqual(["start", "stopped"]);
  });
});

// ---- the browser ------------------------------------------------------------------------------

describe("dev: the browser", () => {
  it("is Chrome, headed, with resolver rules for .localhost names only, and accepts the stack's certificate", async () => {
    const w = world();
    const done = w.run();
    await w.ready();
    const options = w.launched[0] as DevLaunchOptions;
    expect(options.channel).toBe("chrome");
    expect(options.headless).toBe(false);
    const flag = (options.args ?? []).find((arg) => arg.startsWith("--host-resolver-rules="));
    const rules = (flag ?? "").slice("--host-resolver-rules=".length).split(",");
    expect(rules.length).toBeGreaterThan(0);
    expect(rules.slice(-3)).toEqual(["MAP * ~NOTFOUND", "EXCLUDE 127.0.0.1", "EXCLUDE localhost"]);
    for (const rule of rules.slice(0, -3)) {
      expect(rule).toMatch(
        /^MAP (\*\.)?[a-z0-9-]+(\.[a-z0-9-]+)*\.localhost:443 127\.0\.0\.1:8443$/,
      );
    }
    expect(options.args?.some((arg) => arg.startsWith("--ignore-certificate-errors"))).toBe(true);
    expect(w.browser.contextOptions).toMatchObject({ viewport: null });
    expect(w.browser.contextOptions).not.toHaveProperty("ignoreHTTPSErrors");
    w.fire("SIGINT");
    await done;
  });

  it("launchOptionsFor keeps the target's own arguments and adds only the stack's own certificates", () => {
    const target = createLocalTarget({ sink: { records: () => [] } });
    const pems = [TEST_CERTS.caCertPem, TEST_CERTS.servers["admin.localhost"].cert];
    const args = launchOptionsFor(target, pems).args ?? [];
    expect(args.slice(0, (target.launchOptions.args ?? []).length)).toEqual(
      target.launchOptions.args,
    );
    const certFlags = args.filter((arg) => arg.includes("ignore-certificate-errors"));
    expect(certFlags).toEqual([
      `--ignore-certificate-errors-spki-list=${pems.map(expectedHash).join(",")}`,
    ]);
  });

  it("the window's context never ignores certificate errors", () => {
    const target = createLocalTarget({ sink: { records: () => [] } });
    expect(target.contextOptions("light").ignoreHTTPSErrors).toBe(true); // the proof target keeps it
    expect(contextOptionsFor(target)).not.toHaveProperty("ignoreHTTPSErrors");
  });

  it("spkiHashes is the base64 SHA-256 of each certificate's public key", () => {
    const pem = TEST_CERTS.caCertPem;
    const der = new X509Certificate(pem).publicKey.export({ type: "spki", format: "der" });
    expect(spkiHashes([pem])).toEqual([expectedHash(pem)]);
    expect(createHash("sha256").update(der).digest("base64")).toBe(expectedHash(pem));
  });
});

// ---- the passkey devices, as a pure rule ------------------------------------------------------

const cred = (id: string, rpId: string, signCount = 1): VirtualCredential => ({
  credentialId: id,
  rpId,
  signCount,
  privateKey: `key-${id}`,
});

const presenceOf = (calls: CdpCall[], tab: string) =>
  calls
    .filter((call) => call.tab === tab && call.method === "WebAuthn.setAutomaticPresenceSimulation")
    .map((call) => [call.params.authenticatorId, call.params.enabled]);

function twoTabs() {
  const devices = createPasskeyDevices(OPS);
  devices.addTab("a", { internal: "a-int", key: "a-key" });
  devices.addTab("b", { internal: "b-int", key: "b-key" });
  return devices;
}

describe("passkey devices: which one answers", () => {
  it("starts with only the built-in device answering", () => {
    const devices = createPasskeyDevices(OPS);
    expect(presenceOf(devices.addTab("a", { internal: "a-int", key: "a-key" }), "a")).toEqual([
      ["a-int", true],
      ["a-key", false],
    ]);
    expect(devices.presence()).toBe("internal");
  });

  it("holds the built-in device back once it saves an ops passkey, so the key answers", () => {
    const devices = twoTabs();
    const calls = devices.credentialAdded("a", "a-int", cred("c1", OPS));
    expect(devices.presence()).toBe("key");
    for (const tab of ["a", "b"]) {
      expect(presenceOf(calls, tab)).toEqual([
        [`${tab}-int`, false],
        [`${tab}-key`, true],
      ]);
    }
  });

  it("lets both answer once the key saves an ops passkey", () => {
    const devices = twoTabs();
    devices.credentialAdded("a", "a-int", cred("c1", OPS));
    const calls = devices.credentialAdded("b", "b-key", cred("c2", OPS));
    expect(devices.presence()).toBe("both");
    expect(presenceOf(calls, "a")).toEqual([
      ["a-int", true],
      ["a-key", true],
    ]);
  });

  it("is not moved by an admin passkey, on either device", () => {
    const devices = twoTabs();
    expect(devices.credentialAdded("a", "a-int", cred("c1", ADMIN))).toEqual(
      expect.not.arrayContaining([
        expect.objectContaining({ method: "WebAuthn.setAutomaticPresenceSimulation" }),
      ]),
    );
    expect(devices.presence()).toBe("internal");
    devices.credentialAdded("a", "a-int", cred("c2", OPS));
    devices.credentialAdded("a", "a-key", cred("c3", ADMIN));
    expect(devices.presence()).toBe("key");
  });

  it("changes nothing when the key reports an ops passkey before the built-in device has saved one", () => {
    const devices = twoTabs();
    devices.credentialAdded("a", "a-key", cred("c1", OPS));
    expect(devices.presence()).toBe("internal");
  });

  it("shares the state with a tab opened later", () => {
    const devices = twoTabs();
    devices.credentialAdded("a", "a-int", cred("c1", OPS));
    expect(presenceOf(devices.addTab("c", { internal: "c-int", key: "c-key" }), "c")).toEqual([
      ["c-int", false],
      ["c-key", true],
    ]);
  });
});

describe("passkey devices: mirroring", () => {
  it("adds a saved passkey to the same kind of device in every other tab", () => {
    const devices = twoTabs();
    devices.addTab("c", { internal: "c-int", key: "c-key" });
    const credential = cred("c1", ADMIN);
    const calls = devices.credentialAdded("a", "a-int", credential);
    expect(calls.filter((call) => call.method === "WebAuthn.addCredential")).toEqual([
      {
        tab: "b",
        method: "WebAuthn.addCredential",
        params: { authenticatorId: "b-int", credential },
      },
      {
        tab: "c",
        method: "WebAuthn.addCredential",
        params: { authenticatorId: "c-int", credential },
      },
    ]);
    const onKey = devices.credentialAdded("b", "b-key", cred("c2", ADMIN));
    expect(
      onKey
        .filter((call) => call.method === "WebAuthn.addCredential")
        .map((c) => c.params.authenticatorId),
    ).toEqual(["a-key", "c-key"]);
  });

  it("seeds a new tab with every passkey saved so far, on the right device", () => {
    const devices = twoTabs();
    devices.credentialAdded("a", "a-int", cred("c1", OPS));
    devices.credentialAdded("b", "b-key", cred("c2", OPS));
    const calls = devices.addTab("c", { internal: "c-int", key: "c-key" });
    expect(
      calls
        .filter((call) => call.method === "WebAuthn.addCredential")
        .map((call) => [
          call.params.authenticatorId,
          (call.params.credential as VirtualCredential).credentialId,
        ]),
    ).toEqual([
      ["c-int", "c1"],
      ["c-key", "c2"],
    ]);
  });

  it("does not mirror a copy again: the same credential ID reported by another tab is ignored", () => {
    const devices = twoTabs();
    const credential = cred("c1", ADMIN);
    devices.credentialAdded("a", "a-int", credential);
    expect(devices.credentialAdded("b", "b-int", credential)).toEqual([]);
    expect(devices.credentialAdded("a", "a-int", credential)).toEqual([]);
  });

  it("ignores a device it does not know", () => {
    const devices = twoTabs();
    expect(devices.credentialAdded("a", "someone-else", cred("c1", ADMIN))).toEqual([]);
    expect(devices.credentialAdded("zzz", "a-int", cred("c1", ADMIN))).toEqual([]);
  });

  it("stops sending to a tab that has closed", () => {
    const devices = twoTabs();
    devices.removeTab("b");
    expect(devices.credentialAdded("a", "a-int", cred("c1", ADMIN))).toEqual([]);
  });
});

describe("passkey devices: sign counters", () => {
  it("replaces the other tabs' copy with the updated one, removing the old copy first", () => {
    const devices = twoTabs();
    devices.credentialAdded("a", "a-key", cred("c1", ADMIN, 1));
    const updated = cred("c1", ADMIN, 2);
    expect(devices.credentialAsserted("a", "a-key", updated)).toEqual([
      {
        tab: "b",
        method: "WebAuthn.removeCredential",
        params: { authenticatorId: "b-key", credentialId: "c1" },
      },
      {
        tab: "b",
        method: "WebAuthn.addCredential",
        params: { authenticatorId: "b-key", credential: updated },
      },
    ]);
  });

  it("seeds a new tab from the latest copy, not the first", () => {
    const devices = twoTabs();
    devices.credentialAdded("a", "a-int", cred("c1", ADMIN, 1));
    devices.credentialAsserted("b", "b-int", cred("c1", ADMIN, 3));
    const calls = devices.addTab("c", { internal: "c-int", key: "c-key" });
    const add = calls.find((call) => call.method === "WebAuthn.addCredential");
    expect((add?.params.credential as VirtualCredential).signCount).toBe(3);
  });

  it("ignores a counter that is not newer, and a passkey it has never seen", () => {
    const devices = twoTabs();
    devices.credentialAdded("a", "a-int", cred("c1", ADMIN, 4));
    expect(devices.credentialAsserted("b", "b-int", cred("c1", ADMIN, 4))).toEqual([]);
    expect(devices.credentialAsserted("b", "b-int", cred("c1", ADMIN, 2))).toEqual([]);
    expect(devices.credentialAsserted("b", "b-int", cred("nope", ADMIN, 9))).toEqual([]);
  });
});

// ---- the passkey devices, wired to the browser ------------------------------------------------

describe("dev: passkey devices in the browser", () => {
  it("gives every tab two devices, with only the built-in one answering at the start", async () => {
    const w = world();
    const done = w.run();
    await w.ready();
    await settle();
    for (const cdp of w.browser.context.sessions) {
      expect(cdp.calls("WebAuthn.enable")).toHaveLength(1);
      const added = cdp
        .calls("WebAuthn.addVirtualAuthenticator")
        .map((call) => (call.params?.options as { transport: string }).transport);
      expect(added).toEqual(["internal", "usb"]);
      expect(
        cdp
          .calls("WebAuthn.setAutomaticPresenceSimulation")
          .map((c) => [c.params?.authenticatorId, c.params?.enabled]),
      ).toEqual([
        [`${cdp.name}-device-1`, true],
        [`${cdp.name}-device-2`, false],
      ]);
    }
    w.fire("SIGINT");
    await done;
  });

  it("mirrors a passkey into the other tab and into a tab opened later, and swaps presence", async () => {
    const w = world();
    const done = w.run();
    await w.ready();
    await settle();
    const [one, two] = w.browser.context.sessions as [FakeCdp, FakeCdp];
    const credential = cred("c1", OPS);
    one.emit("WebAuthn.credentialAdded", { authenticatorId: "tab1-device-1", credential });
    await settle();
    expect(two.calls("WebAuthn.addCredential").map((c) => c.params)).toEqual([
      { authenticatorId: "tab2-device-1", credential },
    ]);
    // The built-in device is held back and the key answers, in both tabs.
    for (const cdp of [one, two]) {
      expect(
        cdp
          .calls("WebAuthn.setAutomaticPresenceSimulation")
          .slice(-2)
          .map((c) => [c.params?.authenticatorId, c.params?.enabled]),
      ).toEqual([
        [`${cdp.name}-device-1`, false],
        [`${cdp.name}-device-2`, true],
      ]);
    }
    // A later tab is brought in line.
    await w.browser.context.newPage();
    await settle();
    const three = w.browser.context.sessions[2] as FakeCdp;
    expect(three.calls("WebAuthn.addCredential").map((c) => c.params)).toEqual([
      { authenticatorId: "tab3-device-1", credential },
    ]);
    expect(
      three
        .calls("WebAuthn.setAutomaticPresenceSimulation")
        .map((c) => [c.params?.authenticatorId, c.params?.enabled]),
    ).toEqual([
      ["tab3-device-1", false],
      ["tab3-device-2", true],
    ]);
    w.fire("SIGINT");
    await done;
  });

  it("replaces the other tab's copy after a sign-in, and does not echo it back", async () => {
    const w = world();
    const done = w.run();
    await w.ready();
    await settle();
    const [one, two] = w.browser.context.sessions as [FakeCdp, FakeCdp];
    one.emit("WebAuthn.credentialAdded", {
      authenticatorId: "tab1-device-1",
      credential: cred("c1", ADMIN, 1),
    });
    await settle();
    const updated = cred("c1", ADMIN, 2);
    one.emit("WebAuthn.credentialAsserted", {
      authenticatorId: "tab1-device-1",
      credential: updated,
    });
    await settle();
    const lastTwo = two.sent.slice(-2);
    expect(lastTwo.map((call) => call.method)).toEqual([
      "WebAuthn.removeCredential",
      "WebAuthn.addCredential",
    ]);
    expect(lastTwo[1]?.params).toEqual({ authenticatorId: "tab2-device-1", credential: updated });
    // Chrome does not report a copy that was added over the protocol; if it did, nothing goes round.
    const before = one.sent.length;
    two.emit("WebAuthn.credentialAdded", { authenticatorId: "tab2-device-1", credential: updated });
    await settle();
    expect(one.sent.length).toBe(before);
    w.fire("SIGINT");
    await done;
  });
});
