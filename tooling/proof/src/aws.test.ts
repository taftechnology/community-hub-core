import { describe, expect, it } from "vitest";

import { realInboxDeps, realPreflightDeps, type S3Like } from "./aws.js";

const OWNER = "111111111111";
const ACCOUNTS = { staging: OWNER, prod: "222222222222" };
const BUCKET = "ch-staging-proof-inbox-20261206abc";

function fakeS3(): { s3: S3Like; inputs: { name: string; input: Record<string, unknown> }[] } {
  const inputs: { name: string; input: Record<string, unknown> }[] = [];
  const s3 = {
    async send(command: { constructor: { name: string }; input: object }) {
      inputs.push({
        name: command.constructor.name,
        input: command.input as Record<string, unknown>,
      });
      if (command.constructor.name === "GetObjectCommand") {
        return { Body: { transformToString: async () => "text" } };
      }
      return { Contents: [{ Key: "mail/a", LastModified: new Date() }] };
    },
  } as unknown as S3Like;
  return { s3, inputs };
}

describe("every S3 call names the expected bucket owner", () => {
  it("on the preflight list and delete", async () => {
    const { s3, inputs } = fakeS3();
    const deps = realPreflightDeps(BUCKET, async () => true, { s3, accounts: ACCOUNTS });
    await deps.listInbox();
    await deps.deleteInbox(["mail/a"]);
    expect(inputs.map((call) => call.name)).toEqual([
      "ListObjectsV2Command",
      "DeleteObjectsCommand",
    ]);
    for (const call of inputs) {
      expect(call.input.ExpectedBucketOwner).toBe(OWNER);
      expect(call.input.Bucket).toBe(BUCKET);
    }
  });

  it("on the inbox reader's list, get and delete", async () => {
    const { s3, inputs } = fakeS3();
    const deps = realInboxDeps("staging.example.invalid", BUCKET, { s3, accounts: ACCOUNTS });
    await deps.list();
    await deps.read("mail/a");
    await deps.remove("mail/a");
    expect(inputs.map((call) => call.name)).toEqual([
      "ListObjectsV2Command",
      "GetObjectCommand",
      "DeleteObjectCommand",
    ]);
    for (const call of inputs) {
      expect(call.input.ExpectedBucketOwner).toBe(OWNER);
    }
  });
});
