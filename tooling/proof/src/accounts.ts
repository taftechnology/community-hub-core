import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export interface Accounts {
  prod: string;
  staging: string;
}

const ENV_DIR = new URL("../../../infra/regions/au/env/", import.meta.url);

// The whole line, nothing else on it: a commented line or a trailing comment does not match.
const ACCOUNT_LINE = /^aws_account_id\s*=\s*"(\d{12})"\s*$/gm;

/** Takes the account id literal from the text of a tfvars file. Throws unless exactly one line matches. */
export function parseAccountLiteral(tfvars: string): string {
  const matches = [...tfvars.matchAll(ACCOUNT_LINE)];
  const [match] = matches;
  if (matches.length !== 1 || match?.[1] === undefined) {
    // The message never quotes a value.
    throw new Error(`accounts: expected exactly one aws_account_id line, found ${matches.length}`);
  }
  return match[1];
}

/** The staging and production accounts, as the committed tfvars files name them. */
export function readAccounts(): Accounts {
  const read = (name: string): string =>
    parseAccountLiteral(readFileSync(fileURLToPath(new URL(name, ENV_DIR)), "utf8"));
  return { staging: read("staging.tfvars"), prod: read("prod.tfvars") };
}
