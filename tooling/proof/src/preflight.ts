import type { Out } from "./out.js";
import type { Zones } from "./zones.js";

export const CLUSTER = "ch-staging";
export const RULE_SET = "ch-staging-proof";
/** Terraform generates the rest of the name (S3 names are global), so the harness is given it. */
export const INBOX_BUCKET_PREFIX = "ch-staging-proof-inbox-";
export const INBOX_PREFIX = "mail/";
export const SES_SETUP_OBJECT = `${INBOX_PREFIX}AMAZON_SES_SETUP_NOTIFICATION`;

export interface ProofInputs {
  accountId: string;
  zone: string;
  apiUrl: string;
  adminUrl: string;
  /** The generated inbox bucket name, from `terraform output -raw proof_inbox_bucket`. */
  inboxBucket: string;
}

export interface InboxObject {
  key: string;
  lastModified: Date;
}

/** Everything preflight touches outside the process. Tests stub it; `aws.ts` answers it for real. */
export interface PreflightDeps {
  zones: Zones;
  now(): Date;
  callerAccount(): Promise<string | undefined>;
  /** The first hosted zone Route 53 lists at or after this name, in the caller's account. */
  hostedZone(name: string): Promise<{ name: string; isPrivate: boolean } | undefined>;
  describeCluster(name: string): Promise<{ status?: string; runningTasks?: number } | undefined>;
  activeRuleSet(): Promise<{ name?: string; recipientSets: string[][] } | undefined>;
  listInbox(): Promise<InboxObject[]>;
  deleteInbox(keys: string[]): Promise<void>;
  confirmClear(count: number): Promise<boolean>;
}

export type PreflightReason =
  | "zone-is-production"
  | "zone-not-staging"
  | "url-not-https"
  | "url-outside-zone"
  | "inbox-bucket-invalid"
  | "account-mismatch"
  | "zone-not-in-account"
  | "cluster-not-active"
  | "cluster-no-running-task"
  | "receipt-rule-not-active"
  | "receipt-recipients-mismatch"
  | "inbox-not-empty";

export class PreflightFailure extends Error {
  readonly reason: PreflightReason;
  constructor(reason: PreflightReason) {
    super(`preflight refused: ${reason}`);
    this.name = "PreflightFailure";
    this.reason = reason;
  }
}

function checkUrl(raw: string, zone: string): void {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new PreflightFailure("url-not-https");
  }
  if (url.protocol !== "https:") {
    throw new PreflightFailure("url-not-https");
  }
  if (!url.hostname.toLowerCase().endsWith(`.${zone.toLowerCase()}`)) {
    throw new PreflightFailure("url-outside-zone");
  }
}

/**
 * The safety checks, in order, each fail-closed. The first failure throws a PreflightFailure and
 * nothing after it runs. Output is lengths and booleans only.
 */
export async function preflight(
  inputs: ProofInputs,
  deps: PreflightDeps,
  out: Out,
): Promise<{ runStart: Date }> {
  const runStart = deps.now();
  const zone = inputs.zone.toLowerCase();

  // 1. The zone is staging, and never production.
  if (zone === deps.zones.prod.toLowerCase()) {
    throw new PreflightFailure("zone-is-production");
  }
  if (zone !== deps.zones.staging.toLowerCase()) {
    throw new PreflightFailure("zone-not-staging");
  }
  out.log("zone: ok");

  // 2. Both URLs are https and inside the zone.
  checkUrl(inputs.apiUrl, zone);
  checkUrl(inputs.adminUrl, zone);
  out.log("urls: ok");

  // 2b. The inbox bucket is the proof inbox's own generated name, not any other bucket.
  if (
    !inputs.inboxBucket.startsWith(INBOX_BUCKET_PREFIX) ||
    !/^[a-z0-9][a-z0-9.-]{2,62}$/.test(inputs.inboxBucket)
  ) {
    throw new PreflightFailure("inbox-bucket-invalid");
  }
  out.log("inbox bucket: ok");

  // 3. The AWS profile is in the staging account.
  const account = await deps.callerAccount();
  if (account === undefined || account !== inputs.accountId) {
    throw new PreflightFailure("account-mismatch");
  }
  out.log(`account: matches=true length=${account.length}`);

  // 3b. The staging zone is hosted here, as a public zone with exactly that name. Route 53 lists
  // by name order, so a longer name that sorts first must not pass. This ties the run to the
  // account that owns the zone, whatever was typed.
  const hosted = await deps.hostedZone(deps.zones.staging);
  const dotless = (name: string): string => name.toLowerCase().replace(/\.$/, "");
  if (
    hosted === undefined ||
    dotless(hosted.name) !== dotless(deps.zones.staging) ||
    hosted.isPrivate
  ) {
    throw new PreflightFailure("zone-not-in-account");
  }
  out.log("zone hosted: public=true exact=true");

  // 4. The staging cluster is active and running at least one task.
  const cluster = await deps.describeCluster(CLUSTER);
  if (cluster?.status !== "ACTIVE") {
    throw new PreflightFailure("cluster-not-active");
  }
  if ((cluster.runningTasks ?? 0) < 1) {
    throw new PreflightFailure("cluster-no-running-task");
  }
  out.log("cluster: active=true running tasks at least one=true");

  // 5. The active receipt rule set is the proof one, with exactly the inbox subdomain as recipient.
  const ruleSet = await deps.activeRuleSet();
  if (ruleSet?.name !== RULE_SET) {
    throw new PreflightFailure("receipt-rule-not-active");
  }
  const inbox = `inbox.${zone}`;
  const exact = ruleSet.recipientSets.some(
    (recipients) => recipients.length === 1 && recipients[0]?.toLowerCase() === inbox,
  );
  if (!exact) {
    throw new PreflightFailure("receipt-recipients-mismatch");
  }
  out.log("receipt rule: active=true recipients exact=true");

  // 6. The inbox holds no message older than the run start, or the owner confirms clearing it.
  const older = (await deps.listInbox()).filter(
    (object) => object.key !== SES_SETUP_OBJECT && object.lastModified < runStart,
  );
  if (older.length > 0) {
    if (!(await deps.confirmClear(older.length))) {
      throw new PreflightFailure("inbox-not-empty");
    }
    await deps.deleteInbox(older.map((object) => object.key));
  }
  out.log("inbox: clean=true");

  return { runStart };
}
