import { CreateInvalidationCommand } from "@aws-sdk/client-cloudfront";
import { describe, expect, it, vi } from "vitest";

import { createCloudFrontCdn, createCloudFrontClient } from "./cloudfront-cdn.js";
import { FilesFailed } from "./s3-object-store.js";

const DISTRIBUTION = "ESYNTHETIC0000";

function setup(deadlineMs?: number) {
  const send = vi.fn();
  const cdn = createCloudFrontCdn({
    client: { send },
    distributionId: DISTRIBUTION,
    ...(deadlineMs === undefined ? {} : { deadlineMs }),
  });
  return { send, cdn };
}

describe("createCloudFrontClient", () => {
  it("is built for Sydney", async () => {
    const client = createCloudFrontClient({ accessKeyId: "AKIASYNTHETIC", secretAccessKey: "x" });
    expect(await client.config.region()).toBe("ap-southeast-2");
  });
});

describe("invalidate", () => {
  it("sends one invalidation carrying only the paths", async () => {
    const { send, cdn } = setup();
    send.mockResolvedValue({});
    await cdn.invalidate(["/p/a.pdf", "/p/b.pdf", "/p/c.pdf"]);
    expect(send).toHaveBeenCalledTimes(1);
    const command = send.mock.calls[0]?.[0] as CreateInvalidationCommand;
    expect(command).toBeInstanceOf(CreateInvalidationCommand);
    expect(command.input).toEqual({
      DistributionId: DISTRIBUTION,
      InvalidationBatch: {
        CallerReference: expect.stringMatching(
          /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
        ),
        Paths: { Quantity: 3, Items: ["/p/a.pdf", "/p/b.pdf", "/p/c.pdf"] },
      },
    });
  });

  it("uses a different CallerReference for each call, even in the same millisecond", async () => {
    const { send, cdn } = setup();
    send.mockResolvedValue({});
    await Promise.all([cdn.invalidate(["/p/a.pdf"]), cdn.invalidate(["/p/b.pdf"])]);
    const refs = send.mock.calls.map(
      (call) =>
        (call[0] as CreateInvalidationCommand).input.InvalidationBatch?.CallerReference as string,
    );
    expect(new Set(refs).size).toBe(2);
  });

  it("sends nothing for an empty list", async () => {
    const { send, cdn } = setup();
    await cdn.invalidate([]);
    expect(send).not.toHaveBeenCalled();
  });

  it("turns an AWS error into files_failed with a class, without the distribution id", async () => {
    const { send, cdn } = setup();
    const aws = new Error(`denied for ${DISTRIBUTION}`);
    aws.name = "AccessDenied";
    send.mockRejectedValue(aws);
    const error = (await cdn.invalidate(["/p/a.pdf"]).catch((e: unknown) => e)) as FilesFailed;
    expect(error).toBeInstanceOf(FilesFailed);
    expect(error.message).toBe("files_failed");
    expect(error.errorClass).toBe("AccessDenied");
    expect(error.cause).toBeUndefined();
    expect(JSON.stringify([error.message, error.errorClass])).not.toContain(DISTRIBUTION);
  });

  it("turns a timeout into files_failed with class timeout", async () => {
    const { send, cdn } = setup(5);
    send.mockImplementation(
      (_command: unknown, options?: { abortSignal?: AbortSignal }) =>
        new Promise((_resolve, reject) => {
          options?.abortSignal?.addEventListener("abort", () => {
            const aborted = new Error("aborted");
            aborted.name = "AbortError";
            reject(aborted);
          });
        }),
    );
    const error = (await cdn.invalidate(["/p/a.pdf"]).catch((e: unknown) => e)) as FilesFailed;
    expect(error.errorClass).toBe("timeout");
  });
});
