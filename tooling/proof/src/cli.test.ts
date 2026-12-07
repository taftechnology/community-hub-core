import { afterEach, describe, expect, it, vi } from "vitest";

import { PassThrough } from "node:stream";

import {
  askHidden,
  main,
  readCommunitySlug,
  readSetupCode,
  realRehearseDeps,
  REHEARSE_BUILD_ARGS,
  runRehearse,
  type RehearseEntry,
} from "./cli.js";
import { clearKnownValues, refusedKinds } from "./filter.js";
import { InvalidCommunitySlug } from "./live.js";
import type { Out } from "./out.js";

// Counts how often the rehearsal's modules (which need a built workspace) are loaded at all.
const loaded = vi.hoisted(() => ({ rehearse: 0, stack: 0 }));
vi.mock("./rehearse.js", () => {
  loaded.rehearse += 1;
  return { rehearseCommand: vi.fn() };
});
vi.mock("./rehearse-stack.js", () => {
  loaded.stack += 1;
  return { startRealStack: vi.fn() };
});

function recordingOut() {
  const lines: string[] = [];
  const out: Out = {
    log: (line) => void lines.push(line),
    error: (error, step) => void lines.push(`error at ${step}: ${String(error)}`),
    json: (value) => JSON.stringify(value),
  };
  return { out, lines };
}

const SLUG = "proof-0a1b2c3d";

afterEach(() => {
  clearKnownValues();
});

describe("readCommunitySlug", () => {
  it("takes PROOF_COMMUNITY_SLUG without asking", async () => {
    const asked: string[] = [];
    const slug = await readCommunitySlug({ PROOF_COMMUNITY_SLUG: SLUG }, async (question) => {
      asked.push(question);
      return "";
    });
    expect(slug).toBe(SLUG);
    expect(asked).toEqual([]);
  });

  it("asks at a hidden prompt when the variable is missing or empty", async () => {
    const asked: string[] = [];
    const ask = async (question: string) => {
      asked.push(question);
      return SLUG;
    };
    expect(await readCommunitySlug({}, ask)).toBe(SLUG);
    expect(await readCommunitySlug({ PROOF_COMMUNITY_SLUG: "" }, ask)).toBe(SLUG);
    expect(asked).toEqual([
      "Community slug (from provision-owner): ",
      "Community slug (from provision-owner): ",
    ]);
  });

  it("refuses a slug of the wrong shape, from either source, with a named error", async () => {
    await expect(
      readCommunitySlug({ PROOF_COMMUNITY_SLUG: "my-parish" }, async () => ""),
    ).rejects.toBeInstanceOf(InvalidCommunitySlug);
    await expect(readCommunitySlug({}, async () => "proof-xyz")).rejects.toBeInstanceOf(
      InvalidCommunitySlug,
    );
  });

  it("makes the slug known to the output filter, so it can never be printed", async () => {
    expect(refusedKinds(`opened ${SLUG}`)).not.toContain("community-slug");
    await readCommunitySlug({ PROOF_COMMUNITY_SLUG: SLUG }, async () => "");
    expect(refusedKinds(`opened ${SLUG}`)).toContain("community-slug");
  });

  it("does not make a refused value known", async () => {
    await expect(readCommunitySlug({}, async () => "nope")).rejects.toThrow();
    expect(refusedKinds("nope")).toEqual([]);
  });
});

describe("readSetupCode", () => {
  it("asks at a hidden prompt and tells the output filter the code at once", async () => {
    const asked: string[] = [];
    const code = await readSetupCode(async (question) => {
      asked.push(question);
      return "synthetic-setup-word";
    });
    expect(code).toBe("synthetic-setup-word");
    expect(asked).toEqual(["Set-up code: "]);
    expect(refusedKinds("fill failed for synthetic-setup-word")).toContain("secret-value");
  });
});

describe("askHidden", () => {
  it("answers with the typed line, trimmed", async () => {
    const input = new PassThrough();
    const answer = askHidden("q: ", {
      input,
      raiseSigint: () => undefined,
      write: () => undefined,
    });
    input.write("  typed value \n");
    expect(await answer).toBe("typed value");
  });

  it("re-raises Ctrl-C as a process SIGINT, so the evidence cleanup runs", async () => {
    const input = new PassThrough();
    let raised = 0;
    void askHidden("q: ", {
      input,
      raiseSigint: () => {
        raised += 1;
      },
      write: () => undefined,
    });
    input.write("\u0003");
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(raised).toBe(1);
  });
});

describe("the rehearsal's modules", () => {
  it("are not loaded by importing the CLI or by any command but rehearse", async () => {
    // preflight, run, go, selftest and report need no built workspace. The usage line is the one
    // command that can run here with no AWS, no browser and no state.
    expect(loaded).toEqual({ rehearse: 0, stack: 0 });
    expect(await main([])).toBe(2);
    expect(loaded).toEqual({ rehearse: 0, stack: 0 });
  });

  it("are loaded only after the build, by rehearse", async () => {
    const order: string[] = [];
    const { out } = recordingOut();
    const entry: RehearseEntry = {
      build: async () => {
        order.push("build");
        return true;
      },
      load: async () => {
        order.push("load");
        return async () => {
          order.push("run");
          return 0;
        };
      },
    };
    expect(await runRehearse({ keep: false }, out, entry)).toBe(0);
    expect(order).toEqual(["build", "load", "run"]);
  });

  it("refuse with the one word build when the build fails, and load nothing", async () => {
    const { out, lines } = recordingOut();
    let didLoad = false;
    const entry: RehearseEntry = {
      build: async () => false,
      load: async () => {
        didLoad = true;
        return async () => 0;
      },
    };
    expect(await runRehearse({ keep: false }, out, entry)).toBe(1);
    expect(lines).toEqual(["build"]);
    expect(didLoad).toBe(false);
  });

  it("refuse with the one word build when loading them fails, with no stack and no path", async () => {
    const { out, lines } = recordingOut();
    const entry: RehearseEntry = {
      build: async () => true,
      load: async () => {
        throw new Error("ERR_MODULE_NOT_FOUND /Users/someone/apps/api/dist/local-seams.js");
      },
    };
    expect(await runRehearse({ keep: false }, out, entry)).toBe(1);
    expect(lines).toEqual(["build"]);
  });

  it("build what the rehearsal runs, through turbo so it is cached", () => {
    expect(REHEARSE_BUILD_ARGS).toEqual([
      "exec",
      "turbo",
      "run",
      "build",
      "--filter=@community-hub/proof...",
    ]);
  });
});

describe("the API's request log during a rehearsal", () => {
  it("is silenced while the stack runs, and restored when it comes down", async () => {
    const original = console.log;
    const reached: unknown[][] = [];
    console.log = (...args: unknown[]) => void reached.push(args);
    const steps: (() => void | Promise<void>)[] = [];
    try {
      const deps = realRehearseDeps(async () => ({}) as never);
      const { out } = recordingOut();
      await deps.startStack(
        { add: (step) => void steps.push(step), run: async () => undefined },
        out,
      );
      console.log('{"msg":"request","requestId":"synthetic"}');
      expect(reached).toEqual([]);
      for (const step of steps.reverse()) {
        await step();
      }
      console.log("after");
      expect(reached).toEqual([["after"]]);
    } finally {
      console.log = original;
    }
  });
});
