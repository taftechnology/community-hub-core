import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";

import { readFileSync } from "node:fs";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";

import {
  askHidden,
  main,
  readCommunitySlug,
  readSetupCode,
  realDevDeps,
  realRehearseDeps,
  REHEARSE_BUILD_ARGS,
  runDev,
  runRehearse,
  type DevEntry,
  type RehearseEntry,
  guardCrashes,
  settleExitCode,
} from "./cli.js";
import type { RawWriter } from "./dev-local.js";
import { clearKnownValues, refusedKinds } from "./filter.js";
import { InvalidCommunitySlug } from "./live.js";
import { runAtSignal } from "./evidence.js";
import { createOut, type Out } from "./out.js";

// Counts how often the rehearsal's modules (which need a built workspace) are loaded at all.
const loaded = vi.hoisted(() => ({ rehearse: 0, stack: 0, dev: 0, devStack: 0 }));
vi.mock("./rehearse.js", () => {
  loaded.rehearse += 1;
  return { rehearseCommand: vi.fn() };
});
vi.mock("./rehearse-stack.js", () => {
  loaded.stack += 1;
  return { startRealStack: vi.fn() };
});
vi.mock("./dev-local.js", () => {
  loaded.dev += 1;
  return { devCommand: vi.fn() };
});
vi.mock("./dev-stack.js", () => {
  loaded.devStack += 1;
  return { startRealDevStack: vi.fn() };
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
    expect(loaded).toEqual({ rehearse: 0, stack: 0, dev: 0, devStack: 0 });
    expect(await main([])).toBe(2);
    expect(loaded).toEqual({ rehearse: 0, stack: 0, dev: 0, devStack: 0 });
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

describe("the dev command's modules", () => {
  it("are loaded only after the build, by dev", async () => {
    const order: string[] = [];
    const { out, lines } = recordingOut();
    const raw: RawWriter = { write: () => undefined };
    let given: unknown[] = [];
    const entry: DevEntry = {
      build: async () => {
        order.push("build");
        return true;
      },
      load: async () => {
        order.push("load");
        return async (...args) => {
          order.push("run");
          given = args;
          return 0;
        };
      },
    };
    expect(await runDev(out, raw, entry)).toBe(0);
    expect(order).toEqual(["build", "load", "run"]);
    expect(given).toEqual([out, raw]);
    expect(lines).toEqual(["building"]);
  });

  it("refuse with the one word build when the build fails, and load nothing", async () => {
    const { out, lines } = recordingOut();
    let didLoad = false;
    const entry: DevEntry = {
      build: async () => false,
      load: async () => {
        didLoad = true;
        return async () => 0;
      },
    };
    expect(await runDev(out, { write: () => undefined }, entry)).toBe(1);
    expect(lines).toEqual(["building", "build"]);
    expect(didLoad).toBe(false);
  });

  it("refuse with the one word build when loading them fails, with no stack and no path", async () => {
    const { out, lines } = recordingOut();
    const entry: DevEntry = {
      build: async () => true,
      load: async () => {
        throw new Error("ERR_MODULE_NOT_FOUND /Users/someone/apps/api/dist/local-seams.js");
      },
    };
    expect(await runDev(out, { write: () => undefined }, entry)).toBe(1);
    expect(lines).toEqual(["building", "build"]);
  });
});

describe("who gets the unfiltered writer", () => {
  function spyStdout() {
    const written: string[] = [];
    const spy = vi.spyOn(process.stdout, "write").mockImplementation(((text: string) => {
      written.push(String(text));
      return true;
    }) as never);
    return { written, restore: () => spy.mockRestore() };
  }

  it("is built, and given, by dev alone", async () => {
    const seen: unknown[][] = [];
    const raw: RawWriter = { write: () => undefined };
    let made = 0;
    const entry: DevEntry = {
      build: async () => true,
      load:
        async () =>
        async (...args) => {
          seen.push(args);
          return 0;
        },
    };
    const stdout = spyStdout();
    try {
      expect(
        await main(["dev"], {
          dev: entry,
          makeRaw: () => {
            made += 1;
            return raw;
          },
        }),
      ).toBe(0);
    } finally {
      stdout.restore();
    }
    expect(made).toBe(1);
    expect(seen).toHaveLength(1);
    expect(seen[0]?.[1]).toBe(raw);
  });

  it("is not built for rehearse, and rehearse's output stays filtered", async () => {
    let made = 0;
    const runs: unknown[][] = [];
    const entry: RehearseEntry = {
      build: async () => true,
      load:
        async () =>
        async (...args) => {
          runs.push(args);
          (args[1] as Out).log(
            "https://admin.localhost/ proof-owner-abcdefgh@inbox.proof.localhost",
          );
          return 0;
        },
    };
    const stdout = spyStdout();
    try {
      expect(
        await main(["rehearse"], {
          rehearse: entry,
          makeRaw: () => {
            made += 1;
            return { write: () => undefined };
          },
        }),
      ).toBe(0);
    } finally {
      stdout.restore();
    }
    expect(made).toBe(0);
    expect(runs[0]).toHaveLength(2);
    expect(stdout.written.join("")).toContain("[line withheld");
    expect(stdout.written.join("")).not.toContain("admin.localhost");
  });

  it("is not built for report, the usage line, or a refused dev argument", async () => {
    let made = 0;
    const hooks = {
      makeRaw: () => {
        made += 1;
        return { write: () => undefined };
      },
    };
    const stdout = spyStdout();
    try {
      expect(await main([], hooks)).toBe(2);
      expect(await main(["dev", "--target", "staging"], hooks)).toBe(2);
      expect(await main(["report"], hooks)).toBe(0);
    } finally {
      stdout.restore();
    }
    expect(made).toBe(0);
  });

  it("is built in the dev branch of main and nowhere else in cli.ts", () => {
    const source = readFileSync(fileURLToPath(new URL("./cli.ts", import.meta.url)), "utf8");
    expect(source.match(/hooks\.makeRaw/g)).toHaveLength(1);
    const dev = source.indexOf('if (command === "dev")');
    const next = source.indexOf('if (command === "go")');
    const at = source.indexOf("hooks.makeRaw");
    expect(dev).toBeGreaterThan(-1);
    expect(at).toBeGreaterThan(dev);
    expect(at).toBeLessThan(next);
  });
});

describe("the API's request log during dev", () => {
  it("is silenced while the stack runs, and restored when it comes down", async () => {
    const original = console.log;
    const reached: unknown[][] = [];
    console.log = (...args: unknown[]) => void reached.push(args);
    const steps: (() => void | Promise<void>)[] = [];
    try {
      const deps = realDevDeps(async () => ({}) as never);
      const { out } = recordingOut();
      await deps.startStack(
        { add: (step) => void steps.push(step), run: async () => undefined },
        out,
        undefined,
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

describe("an error nothing caught", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  function crashing() {
    const exits: number[] = [];
    const written: string[] = [];
    const proc = Object.assign(new EventEmitter(), {
      exit: (code: number) => void exits.push(code),
      exitCode: undefined as number | undefined,
    });
    const sink = { write: (text: string) => void written.push(text) };
    guardCrashes(proc, createOut({ stdout: sink, stderr: sink }));
    return { proc, exits, written: () => written.join("") };
  }

  it.each(["unhandledRejection", "uncaughtException"])(
    "on %s runs the signal clean-up once and exits non-zero",
    async (event) => {
      vi.useFakeTimers();
      const { proc, exits } = crashing();
      const cleanup = vi.fn(async () => undefined);
      runAtSignal(proc, cleanup);
      proc.emit(event, new Error("first"));
      proc.emit(event, new Error("second"));
      await vi.advanceTimersByTimeAsync(0);
      expect(cleanup).toHaveBeenCalledTimes(1);
      expect(exits).toEqual([143]);
      expect(proc.exitCode).toBe(1);
    },
  );

  it("exits at once when nothing is there to clean up", () => {
    const { proc, exits } = crashing();
    proc.emit("uncaughtException", new Error("x"));
    expect(exits).toEqual([1]);
  });

  it("keeps its failing code when main then succeeds", () => {
    const { proc } = crashing();
    proc.emit("uncaughtException", new Error("x"));
    settleExitCode(proc, 0);
    expect(proc.exitCode).toBe(1);

    const clean: { exitCode?: number } = {};
    settleExitCode(clean, 130);
    expect(clean.exitCode).toBe(130);
  });

  it("prints no address and no stack", () => {
    const { proc, written } = crashing();
    proc.emit("unhandledRejection", new Error("fetch https://proof-0a1b2c3d.example.test failed"));
    expect(written()).toBe("Error at unexpected\n");
  });
});
