import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { realGoAws, realInboxDeps, realPreflightDeps, type S3Like, type SendLike } from "./aws.js";

const OWNER = "111111111111";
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
    const deps = realPreflightDeps(BUCKET, OWNER, async () => true, { s3 });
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
    const deps = realInboxDeps("staging.example.invalid", BUCKET, OWNER, { s3 });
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

describe("go's AWS calls", () => {
  function recorder(answer: (name: string, input: Record<string, unknown>) => unknown) {
    const calls: { name: string; input: Record<string, unknown> }[] = [];
    const client: SendLike = {
      async send(command) {
        const { constructor, input } = command as {
          constructor: { name: string };
          input: Record<string, unknown>;
        };
        calls.push({ name: constructor.name, input });
        return answer(constructor.name, input);
      },
    };
    return { client, calls };
  }

  class NotFound extends Error {
    constructor() {
      super("gone");
      this.name = "ResourceNotFoundException";
    }
  }

  it("pins every client it creates to ap-southeast-2", () => {
    const source = readFileSync(new URL("./aws.ts", import.meta.url), "utf8");
    const creations = [...source.matchAll(/new (\w+Client)\(\{([^}]*)\}\)/g)];
    expect(creations.length).toBeGreaterThanOrEqual(10);
    for (const [, name, options] of creations) {
      // Route 53 is a global service, signed in us-east-1. Everything else is Sydney.
      const expected = name === "Route53Client" ? 'region: "us-east-1"' : "region: REGION";
      expect(options, name).toContain(expected);
    }
  });

  it("lists only the proof inbox buckets, in Sydney", async () => {
    const { client, calls } = recorder(() => ({
      Buckets: [{ Name: "ch-staging-proof-inbox-aaa" }, { Name: "other" }],
    }));
    const aws = realGoAws({ s3: client });
    expect(await aws.listInboxBuckets()).toEqual(["ch-staging-proof-inbox-aaa"]);
    expect(calls[0]?.name).toBe("ListBucketsCommand");
    expect(calls[0]?.input.BucketRegion).toBe("ap-southeast-2");
    expect(calls[0]?.input.Prefix).toBe("ch-staging-proof-inbox-");
  });

  it("reads how many emails AWS has sent in the last 24 hours", async () => {
    const { client, calls } = recorder(() => ({ SentLast24Hours: 12 }));
    expect(await realGoAws({ ses: client }).emailsSentInLastDay()).toBe(12);
    expect(calls.map((call) => call.name)).toEqual(["GetSendQuotaCommand"]);
  });

  it("finds the inbox domain in the service's current task definition, as a boolean", async () => {
    for (const [environment, expected] of [
      [[{ name: "PROOF_INBOX_DOMAIN", value: "inbox.x.invalid" }], true],
      [[{ name: "PROOF_INBOX_DOMAIN", value: "" }], false],
      [[{ name: "OTHER", value: "v" }], false],
    ] as const) {
      const { client, calls } = recorder((name) =>
        name === "DescribeServicesCommand"
          ? { services: [{ taskDefinition: "arn:td:1" }] }
          : { taskDefinition: { containerDefinitions: [{ name: "service", environment }] } },
      );
      expect(await realGoAws({ ecs: client }).serviceHasInboxDomain()).toBe(expected);
      expect(calls.map((call) => call.name)).toEqual([
        "DescribeServicesCommand",
        "DescribeTaskDefinitionCommand",
      ]);
      expect(calls[1]?.input.taskDefinition).toBe("arn:td:1");
    }
  });

  it("creates the secret under the app secret's key, and returns its ARN", async () => {
    const { client, calls } = recorder((name) =>
      name === "DescribeSecretCommand" ? { KmsKeyId: "key-1" } : { ARN: "arn:secret" },
    );
    const arn = await realGoAws({ secrets: client }).createProvisionSecret("n", "v");
    expect(arn).toBe("arn:secret");
    expect(calls[0]?.input.SecretId).toBe("ch-staging-app");
    expect(calls[1]?.name).toBe("CreateSecretCommand");
    expect(calls[1]?.input).toEqual({ Name: "n", KmsKeyId: "key-1", SecretString: "v" });
  });

  it("deletes without a recovery window, and treats a missing secret as deleted", async () => {
    const { client, calls } = recorder(() => ({}));
    await realGoAws({ secrets: client }).deleteSecret("n");
    expect(calls[0]?.input).toEqual({ SecretId: "n", ForceDeleteWithoutRecovery: true });
    const missing: SendLike = {
      async send() {
        throw new NotFound();
      },
    };
    await expect(realGoAws({ secrets: missing }).deleteSecret("n")).resolves.toBeUndefined();
    expect(await realGoAws({ secrets: missing }).secretExists("n")).toBe(false);
  });

  function serviceWorld(deployed: string) {
    return recorder((name) => {
      if (name === "DescribeServicesCommand") {
        return {
          services: [
            {
              taskDefinition: deployed,
              networkConfiguration: {
                awsvpcConfiguration: { subnets: ["s-1"], securityGroups: ["sg-1"] },
              },
            },
          ],
        };
      }
      if (name === "DescribeTaskDefinitionCommand") {
        return {
          taskDefinition: {
            containerDefinitions: [
              {
                name: "service",
                environment: [{ name: "PROOF_INBOX_DOMAIN", value: "inbox.x.invalid" }],
              },
            ],
          },
        };
      }
      return { tasks: [{ taskArn: "arn:aws:ecs:ap-southeast-2:1:task/ch-staging/abc123" }] };
    });
  }

  it("runs the one-off on the service's own network and the revision the check read", async () => {
    const { client, calls } = serviceWorld("arn:td:7");
    const aws = realGoAws({ ecs: client });
    expect(await aws.serviceHasInboxDomain()).toBe(true);
    const id = await aws.runOneOff({
      command: ["node", "/app/x.js"],
      env: { A: "b" },
    });
    expect(id).toBe("abc123");
    const run = calls.find((call) => call.name === "RunTaskCommand");
    // The exact deployed revision, not the family name (which would run the latest revision).
    expect(run?.input.taskDefinition).toBe("arn:td:7");
    expect(run?.input).toMatchObject({
      cluster: "ch-staging",
      launchType: "FARGATE",
      networkConfiguration: {
        awsvpcConfiguration: {
          subnets: ["s-1"],
          securityGroups: ["sg-1"],
          assignPublicIp: "ENABLED",
        },
      },
      overrides: {
        containerOverrides: [
          {
            name: "service",
            command: ["node", "/app/x.js"],
            environment: [{ name: "A", value: "b" }],
          },
        ],
      },
    });
  });

  it("keeps using the revision it checked, even if the service has moved on since", async () => {
    let deployed = "arn:td:7";
    const { client, calls } = recorder((name) => {
      if (name === "DescribeServicesCommand") {
        return { services: [{ taskDefinition: deployed }] };
      }
      if (name === "DescribeTaskDefinitionCommand") {
        return {
          taskDefinition: {
            containerDefinitions: [
              {
                name: "service",
                environment: [{ name: "PROOF_INBOX_DOMAIN", value: "inbox.x.invalid" }],
              },
            ],
          },
        };
      }
      return { tasks: [{ taskArn: "arn:aws:ecs:ap-southeast-2:1:task/ch-staging/abc123" }] };
    });
    const aws = realGoAws({ ecs: client });
    await aws.serviceHasInboxDomain();
    deployed = "arn:td:8";
    await aws.runOneOff({ command: ["node", "/app/x.js"] });
    const run = calls.find((call) => call.name === "RunTaskCommand");
    expect(run?.input.taskDefinition).toBe("arn:td:7");
  });

  it("refuses to run a one-off before the check has read the deployed revision", async () => {
    const { client, calls } = serviceWorld("arn:td:7");
    await expect(
      realGoAws({ ecs: client }).runOneOff({ command: ["node", "/app/x.js"] }),
    ).rejects.toThrow("task-definition");
    expect(calls.some((call) => call.name === "RunTaskCommand")).toBe(false);
  });

  it("returns only the first word of the first log line", async () => {
    const { client, calls } = recorder(() => ({
      events: [{ message: "created secret-looking-text more words" }],
    }));
    const word = await realGoAws({ logs: client }).firstLogWord("abc123");
    expect(word).toBe("created");
    expect(calls[0]?.input.logGroupName).toBe("/community-hub/ch-staging/service");
    expect(calls[0]?.input.logStreamName).toBe("service/service/abc123");
  });

  it("waits for the log to appear, then gives up with undefined", async () => {
    let tries = 0;
    const { client } = recorder(() => {
      tries += 1;
      if (tries < 3) {
        throw new NotFound();
      }
      return { events: [] };
    });
    const word = await realGoAws({ logs: client, sleep: async () => undefined }).firstLogWord("t");
    expect(word).toBeUndefined();
    expect(tries).toBe(6);
  });

  it("polls DescribeTasks until the task is stopped", async () => {
    let polls = 0;
    const { client } = recorder(() => {
      polls += 1;
      return { tasks: [{ lastStatus: polls < 3 ? "RUNNING" : "STOPPED" }] };
    });
    await realGoAws({ ecs: client, sleep: async () => undefined }).waitStopped("t");
    expect(polls).toBe(3);
  });
});
