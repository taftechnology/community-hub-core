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
    now: () => 1_700_000_000_000,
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
        CallerReference: "1700000000000",
        Paths: { Quantity: 3, Items: ["/p/a.pdf", "/p/b.pdf", "/p/c.pdf"] },
      },
    });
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
