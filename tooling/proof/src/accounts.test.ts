import { describe, expect, it } from "vitest";

import { parseAccountLiteral, readAccounts } from "./accounts.js";

const GOOD = 'aws_region = "ap-southeast-2"\naws_account_id = "111111111111"\nenvironment = "x"\n';

describe("account literals", () => {
  it("reads the 12 digits from one line", () => {
    expect(parseAccountLiteral(GOOD)).toBe("111111111111");
  });

  it.each([
    ["no line", 'environment = "x"\n'],
    ["two lines", `${GOOD}${GOOD}`],
    ["too few digits", 'aws_account_id = "12345"\n'],
    ["letters", 'aws_account_id = "11111111111a"\n'],
    ["a trailing comment", 'aws_account_id = "111111111111" # note\n'],
    ["a commented line", '# aws_account_id = "111111111111"\n'],
  ])("fails closed on %s", (_name, text) => {
    expect(() => parseAccountLiteral(text)).toThrow();
  });

  it("never quotes a value in its error", () => {
    try {
      parseAccountLiteral('aws_account_id = "12345"\n');
      expect.unreachable();
    } catch (error) {
      expect((error as Error).message).not.toContain("12345");
    }
  });

  it("reads a 12-digit id from each real tfvars file", () => {
    const accounts = readAccounts();
    expect(accounts.staging).toMatch(/^\d{12}$/);
    expect(accounts.prod).toMatch(/^\d{12}$/);
  });
});
