import fs from "node:fs";
import path from "node:path";

export const INFRA_DIR = "infra" as const;
export const REQUIRED_BACKEND_REGION = "ap-southeast-2" as const;

export type TerraformInvariantViolation = {
  file: string;
  message: string;
};

export type CheckResult = {
  ok: boolean;
  violations: TerraformInvariantViolation[];
  /** Set when no backend files exist so live runs are not a silent no-op. */
  notice?: string;
};

const SKIP_DIRS = new Set([".git", ".terraform", "node_modules", "dist", ".turbo"]);

function collectFiles(dir: string, predicate: (name: string) => boolean, out: string[]): void {
  if (!fs.existsSync(dir)) {
    return;
  }
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) {
        continue;
      }
      collectFiles(full, predicate, out);
      continue;
    }
    if (entry.isFile() && predicate(entry.name)) {
      out.push(full);
    }
  }
}

/** Strip hash, //, and block comments. Quoted strings are left intact. */
export function stripHclComments(input: string): string {
  let out = "";
  let i = 0;
  while (i < input.length) {
    const ch = input[i];
    if (ch === '"') {
      out += ch;
      i += 1;
      while (i < input.length) {
        out += input[i];
        if (input[i] === "\\") {
          i += 1;
          if (i < input.length) {
            out += input[i];
          }
          i += 1;
          continue;
        }
        if (input[i] === '"') {
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }
    if (ch === "#") {
      while (i < input.length && input[i] !== "\n") {
        i += 1;
      }
      continue;
    }
    if (ch === "/" && input[i + 1] === "/") {
      while (i < input.length && input[i] !== "\n") {
        i += 1;
      }
      continue;
    }
    if (ch === "/" && input[i + 1] === "*") {
      i += 2;
      while (i < input.length && !(input[i] === "*" && input[i + 1] === "/")) {
        i += 1;
      }
      i += 2;
      out += " ";
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

function extractBraceBody(source: string, openBraceIndex: number): string | null {
  let depth = 0;
  let inString = false;
  for (let i = openBraceIndex; i < source.length; i += 1) {
    const ch = source[i];
    if (inString) {
      if (ch === "\\") {
        i += 1;
        continue;
      }
      if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === "{") {
      depth += 1;
    } else if (ch === "}") {
      depth -= 1;
      if (depth === 0) {
        return source.slice(openBraceIndex + 1, i);
      }
    }
  }
  return null;
}

type HclResource = {
  type: string;
  name: string;
  body: string;
};

function findBlocks(hcl: string, keyword: "resource" | "provider"): HclResource[] {
  const blocks: HclResource[] = [];
  const pattern =
    keyword === "resource"
      ? /resource\s+"([^"]+)"\s+"([^"]+)"\s*\{/g
      : /provider\s+"([^"]+)"\s*\{/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(hcl)) !== null) {
    const type = keyword === "resource" ? match[1] : "provider";
    const name = keyword === "resource" ? match[2] : match[1];
    if (type === undefined || name === undefined) {
      continue;
    }
    const openBrace = match.index + match[0].length - 1;
    const body = extractBraceBody(hcl, openBrace);
    if (body === null) {
      continue;
    }
    blocks.push({ type, name, body });
  }
  return blocks;
}

function findResources(hcl: string): HclResource[] {
  return findBlocks(hcl, "resource");
}

function findProviders(hcl: string): HclResource[] {
  return findBlocks(hcl, "provider");
}

const REGION_ARGUMENT = /^[ \t]*region[ \t]*=[ \t]*(.+?)[ \t]*$/gm;
const AWS_REGION_REFERENCE = "var.aws_region";
const MELBOURNE_REGION = '"ap-southeast-4"';
const VIEWER_CERTIFICATE_REGION = '"us-east-1"';

function regionArguments(body: string): string[] {
  const values: string[] = [];
  for (const match of body.matchAll(REGION_ARGUMENT)) {
    const raw = match[1];
    if (raw !== undefined) {
      values.push(raw.trim());
    }
  }
  return values;
}

function isMelbourneReplica(filePath: string, root: string, resource: HclResource): boolean {
  return (
    isUnder(filePath, root, ENVELOPE_MODULE) &&
    ((resource.type === "aws_kms_replica_key" && resource.name === "envelope") ||
      (resource.type === "aws_kms_alias" && resource.name === "envelope_replica"))
  );
}

function isViewerCertificate(filePath: string, root: string, resource: HclResource): boolean {
  return (
    (isUnder(filePath, root, ADMIN_STATIC_MODULE) && isCertificateNamed(resource, "admin")) ||
    (isUnder(filePath, root, FILES_MODULE) && isCertificateNamed(resource, "files"))
  );
}

function isCertificateNamed(resource: HclResource, name: string): boolean {
  return (
    (resource.type === "aws_acm_certificate" ||
      resource.type === "aws_acm_certificate_validation") &&
    resource.name === name
  );
}

function validateRegionArguments(
  filePath: string,
  root: string,
  hcl: string,
): TerraformInvariantViolation[] {
  const relFile = path.relative(root, filePath);
  const violations: TerraformInvariantViolation[] = [];
  const reject = () => {
    violations.push({
      file: relFile,
      message: "region argument must be var.aws_region",
    });
  };

  for (const resource of findResources(hcl)) {
    for (const region of regionArguments(resource.body)) {
      if (region === AWS_REGION_REFERENCE) {
        continue;
      }
      if (region === MELBOURNE_REGION && isMelbourneReplica(filePath, root, resource)) {
        continue;
      }
      if (region === VIEWER_CERTIFICATE_REGION && isViewerCertificate(filePath, root, resource)) {
        continue;
      }
      reject();
    }
  }

  for (const provider of findProviders(hcl)) {
    for (const region of regionArguments(provider.body)) {
      if (region === AWS_REGION_REFERENCE) {
        continue;
      }
      reject();
    }
  }

  return violations;
}

function quotedHashes(body: string): Set<string> {
  const marker = body.search(/hashes\s*=\s*\[/);
  if (marker === -1) {
    return new Set();
  }
  const open = body.indexOf("[", marker);
  let depth = 0;
  let end = open;
  for (let i = open; i < body.length; i += 1) {
    if (body[i] === "[") {
      depth += 1;
    } else if (body[i] === "]") {
      depth -= 1;
      if (depth === 0) {
        end = i;
        break;
      }
    }
  }
  const list = body.slice(open + 1, end);
  const hashes = new Set<string>();
  for (const match of list.matchAll(/"([^"]+)"/g)) {
    const hash = match[1];
    if (hash !== undefined) {
      hashes.add(hash);
    }
  }
  return hashes;
}

function sameHashes(left: Set<string>, right: Set<string>): boolean {
  if (left.size !== right.size) {
    return false;
  }
  for (const hash of left) {
    if (!right.has(hash)) {
      return false;
    }
  }
  return true;
}

function validateLockHashes(root: string, files: string[]): TerraformInvariantViolation[] {
  const groups = new Map<string, { file: string; hashes: Set<string> }[]>();
  for (const filePath of files) {
    const hcl = stripHclComments(fs.readFileSync(filePath, "utf8"));
    const relFile = path.relative(root, filePath).split(path.sep).join("/");
    for (const provider of findProviders(hcl)) {
      const version = assignmentValue(provider.body, "version").map(unquote)[0];
      if (version === undefined) {
        continue;
      }
      const key = `${provider.name}\0${version}`;
      const entries = groups.get(key) ?? [];
      entries.push({ file: relFile, hashes: quotedHashes(provider.body) });
      groups.set(key, entries);
    }
  }

  const violations: TerraformInvariantViolation[] = [];
  for (const [key, entries] of groups) {
    const first = entries[0];
    if (first === undefined || entries.length < 2) {
      continue;
    }
    if (entries.every((entry) => sameHashes(entry.hashes, first.hashes))) {
      continue;
    }
    const [source, version] = key.split("\0");
    const listed = entries.map((entry) => entry.file).join(" and ");
    violations.push({
      file: first.file,
      message: `provider ${source} version ${version} has different hash sets in ${listed}`,
    });
  }
  return violations;
}

function isBackendFile(filePath: string): boolean {
  const parts = filePath.split(path.sep);
  return parts.includes("backend") && filePath.endsWith(".hcl");
}

function assignmentValue(hcl: string, key: string): string[] {
  const pattern = new RegExp("^\\s*" + key + "\\s*=\\s*(.+?)\\s*$", "gm");
  const values: string[] = [];
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(hcl)) !== null) {
    const raw = match[1];
    if (raw !== undefined) {
      values.push(raw);
    }
  }
  return values;
}

function unquote(value: string): string {
  const trimmed = value.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function validateBackendFile(
  filePath: string,
  root: string,
  hcl: string,
): TerraformInvariantViolation[] {
  const relFile = path.relative(root, filePath);
  const violations: TerraformInvariantViolation[] = [];
  const regions = assignmentValue(hcl, "region").map(unquote);
  const encrypts = assignmentValue(hcl, "encrypt").map(unquote);
  const kmsKeys = assignmentValue(hcl, "kms_key_id");
  const lockfiles = assignmentValue(hcl, "use_lockfile").map(unquote);

  if (regions.length === 0 || regions.some((region) => region !== REQUIRED_BACKEND_REGION)) {
    violations.push({
      file: relFile,
      message: `backend region must be ${REQUIRED_BACKEND_REGION}`,
    });
  }

  if (encrypts.length === 0 || encrypts.some((value) => value !== "true")) {
    violations.push({
      file: relFile,
      message: "backend encrypt must be true",
    });
  }

  if (kmsKeys.length === 0) {
    violations.push({
      file: relFile,
      message: "backend must set kms_key_id",
    });
  }

  if (lockfiles.length === 0 || lockfiles.some((value) => value !== "true")) {
    violations.push({
      file: relFile,
      message: "backend must set use_lockfile = true",
    });
  }

  return violations;
}

function validateBootstrapFile(
  filePath: string,
  root: string,
  hcl: string,
): TerraformInvariantViolation[] {
  const relFile = path.relative(root, filePath);
  const violations: TerraformInvariantViolation[] = [];

  for (const resource of findResources(hcl)) {
    if (resource.type !== "aws_s3_bucket" && resource.type !== "aws_kms_key") {
      continue;
    }
    if (!/prevent_destroy\s*=\s*true\b/.test(resource.body)) {
      violations.push({
        file: relFile,
        message: `bootstrap ${resource.type}.${resource.name} must set lifecycle.prevent_destroy = true`,
      });
    }
  }

  return violations;
}

const ENVELOPE_MODULE = path.join(INFRA_DIR, "modules", "aws-kms-envelope");
const ADMIN_STATIC_MODULE = path.join(INFRA_DIR, "modules", "aws-admin-static");
const FILES_MODULE = path.join(INFRA_DIR, "modules", "aws-files");
const NETWORK_MODULE = path.join(INFRA_DIR, "modules", "aws-network");

const ALLOWED_NETWORK_RULES = new Set(["task_https", "task_rds", "rds_postgres"]);
const NETWORK_RULE_TYPES = new Set([
  "aws_vpc_security_group_ingress_rule",
  "aws_vpc_security_group_egress_rule",
  "aws_security_group_rule",
]);

function hasInlineRuleArgument(body: string): boolean {
  return (
    /^\s*(?:ingress|egress)\s*(?:=|\{)/m.test(body) ||
    /^\s*dynamic\s+"(?:ingress|egress)"/m.test(body)
  );
}

function isEnvelopeEndpoint(filePath: string, root: string, resource: HclResource): boolean {
  return (
    resource.type === "aws_security_group" &&
    resource.name === "endpoint" &&
    isUnder(filePath, root, ENVELOPE_MODULE)
  );
}

function validateInlineSecurityGroups(
  filePath: string,
  root: string,
  hcl: string,
): TerraformInvariantViolation[] {
  const relFile = path.relative(root, filePath);
  const violations: TerraformInvariantViolation[] = [];

  for (const resource of findResources(hcl)) {
    if (resource.type !== "aws_security_group" || isEnvelopeEndpoint(filePath, root, resource)) {
      continue;
    }
    if (hasInlineRuleArgument(resource.body)) {
      violations.push({
        file: relFile,
        message: `aws_security_group.${resource.name} must not set inline ingress or egress`,
      });
    }
  }

  return violations;
}

function validateNetworkRuleSet(
  filePath: string,
  root: string,
  hcl: string,
): TerraformInvariantViolation[] {
  if (!isUnder(filePath, root, NETWORK_MODULE)) {
    return [];
  }

  const relFile = path.relative(root, filePath);
  const violations: TerraformInvariantViolation[] = [];

  for (const resource of findResources(hcl)) {
    if (!NETWORK_RULE_TYPES.has(resource.type) || ALLOWED_NETWORK_RULES.has(resource.name)) {
      continue;
    }
    violations.push({
      file: relFile,
      message: `${resource.type}.${resource.name} is not task_https, task_rds, or rds_postgres`,
    });
  }

  return violations;
}

function validateEnvelopeStandaloneRules(
  filePath: string,
  root: string,
  hcl: string,
): TerraformInvariantViolation[] {
  const relFile = path.relative(root, filePath);
  const violations: TerraformInvariantViolation[] = [];

  for (const resource of findResources(hcl)) {
    if (
      resource.type !== "aws_vpc_security_group_ingress_rule" &&
      resource.type !== "aws_vpc_security_group_egress_rule"
    ) {
      continue;
    }
    violations.push({
      file: relFile,
      message: `envelope module must not declare ${resource.type}.${resource.name}`,
    });
  }

  return violations;
}

function validateEnvelopeKeyFile(
  filePath: string,
  root: string,
  hcl: string,
): TerraformInvariantViolation[] {
  const relFile = path.relative(root, filePath);
  const violations: TerraformInvariantViolation[] = [];

  for (const resource of findResources(hcl)) {
    if (resource.type === "aws_kms_key" && resource.name === "envelope") {
      if (!/prevent_destroy\s*=\s*true\b/.test(resource.body)) {
        violations.push({
          file: relFile,
          message: "envelope KMS key must set lifecycle.prevent_destroy = true",
        });
      }
    }
    if (resource.type === "aws_kms_replica_key" && resource.name === "envelope") {
      if (!/prevent_destroy\s*=\s*true\b/.test(resource.body)) {
        violations.push({
          file: relFile,
          message: "envelope replica key must set lifecycle.prevent_destroy = true",
        });
      }
    }
  }

  return violations;
}

function isUnder(filePath: string, root: string, relDir: string): boolean {
  const prefix = path.resolve(root, relDir) + path.sep;
  return (filePath + path.sep).startsWith(prefix) || filePath === path.resolve(root, relDir);
}

/** Scan Terraform under `root` (defaults to `process.cwd()`). */
export function check(root: string = process.cwd()): CheckResult {
  const resolvedRoot = path.resolve(root);
  const infraRoot = path.join(resolvedRoot, INFRA_DIR);
  const allHcl: string[] = [];
  const allTf: string[] = [];
  const allTfJson: string[] = [];
  const lockFiles: string[] = [];
  collectFiles(infraRoot, (name) => name.endsWith(".hcl"), allHcl);
  collectFiles(infraRoot, (name) => name === ".terraform.lock.hcl", lockFiles);
  collectFiles(infraRoot, (name) => name.endsWith(".tf"), allTf);
  collectFiles(infraRoot, (name) => name.endsWith(".tf.json"), allTfJson);

  const backendFiles = allHcl.filter((filePath) => isBackendFile(filePath));
  const violations: TerraformInvariantViolation[] = [];

  violations.push(...validateLockHashes(resolvedRoot, lockFiles));

  for (const filePath of backendFiles) {
    const hcl = stripHclComments(fs.readFileSync(filePath, "utf8"));
    violations.push(...validateBackendFile(filePath, resolvedRoot, hcl));
  }

  for (const filePath of allTfJson) {
    violations.push({
      file: path.relative(resolvedRoot, filePath),
      message: "JSON-syntax Terraform files are not allowed under infra",
    });
  }

  for (const filePath of allTf) {
    const hcl = stripHclComments(fs.readFileSync(filePath, "utf8"));
    if (isUnder(filePath, resolvedRoot, path.join(INFRA_DIR, "bootstrap"))) {
      violations.push(...validateBootstrapFile(filePath, resolvedRoot, hcl));
    }
    violations.push(...validateRegionArguments(filePath, resolvedRoot, hcl));
    violations.push(...validateInlineSecurityGroups(filePath, resolvedRoot, hcl));
    violations.push(...validateNetworkRuleSet(filePath, resolvedRoot, hcl));
    if (isUnder(filePath, resolvedRoot, path.join(INFRA_DIR, "modules", "aws-kms-envelope"))) {
      violations.push(...validateEnvelopeKeyFile(filePath, resolvedRoot, hcl));
      violations.push(...validateEnvelopeStandaloneRules(filePath, resolvedRoot, hcl));
    }
  }

  const base = {
    ok: violations.length === 0,
    violations,
  };

  if (backendFiles.length === 0) {
    return {
      ...base,
      notice: `terraform-invariants: zero backend files found under ${INFRA_DIR}/`,
    };
  }

  return base;
}
