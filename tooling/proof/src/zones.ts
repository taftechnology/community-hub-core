import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export interface Zones {
  prod: string;
  staging: string;
}

const MAIN_TF = fileURLToPath(new URL("../../../infra/regions/au/main.tf", import.meta.url));

// Anchored to the whole ternary line: other lines in main.tf also contain `zone_name =`.
const ZONE_LINE =
  /^\s*zone_name\s*=\s*var\.environment\s*==\s*"prod"\s*\?\s*"([^"]+)"\s*:\s*"([^"]+)"\s*$/gm;

/** Takes the production and staging zone literals from the text of main.tf. Throws unless exactly one line matches. */
export function parseZones(mainTf: string): Zones {
  const matches = [...mainTf.matchAll(ZONE_LINE)];
  const [match] = matches;
  if (matches.length !== 1 || match?.[1] === undefined || match[2] === undefined) {
    throw new Error(`zones: expected exactly one zone_name ternary line, found ${matches.length}`);
  }
  return { prod: match[1], staging: match[2] };
}

export function readZones(path: string = MAIN_TF): Zones {
  return parseZones(readFileSync(path, "utf8"));
}
