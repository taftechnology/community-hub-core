import { describe, expect, it } from "vitest";

import { parseZones, readZones } from "./zones.js";

const GOOD = [
  "locals {",
  '  zone_name      = var.environment == "prod" ? "prod.example.invalid" : "staging.example.invalid"',
  '  mail_domain    = "mail.${local.zone_name}"',
  "}",
  'module "x" {',
  "  zone_name              = local.zone_name",
  "}",
].join("\n");

describe("zones", () => {
  it("reads the two literals from the real main.tf", () => {
    const zones = readZones();
    expect(zones.prod).not.toBe(zones.staging);
    expect(zones.prod.length).toBeGreaterThan(3);
    expect(zones.staging.length).toBeGreaterThan(3);
  });

  it("takes prod and staging from the ternary line only", () => {
    expect(parseZones(GOOD)).toEqual({
      prod: "prod.example.invalid",
      staging: "staging.example.invalid",
    });
  });

  it("throws when the line shape changes", () => {
    const changed = GOOD.replace('var.environment == "prod"', 'var.env == "production"');
    expect(() => parseZones(changed)).toThrow(/zone/i);
  });

  it("throws when no line matches", () => {
    expect(() => parseZones("locals {}\n")).toThrow(/zone/i);
  });

  it("throws when more than one line matches", () => {
    expect(() => parseZones(`${GOOD}\n${GOOD}`)).toThrow(/zone/i);
  });
});
