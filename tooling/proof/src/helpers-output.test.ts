import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { CaptureError, parseBackupCodes } from "./capture.js";
import { EmailCodeLimitExceeded } from "./limits.js";
import { InboxTimeout } from "./inbox.js";
import { clearKnownValues, refusedKinds, setKnownValues } from "./filter.js";
import { describeError } from "./out.js";
import { SecretStore } from "./secrets.js";
import { summariseAxe } from "./screens.js";

const DIR = fileURLToPath(new URL(".", import.meta.url));

describe("helper output goes through the output filter", () => {
  it("every helper error and summary is clean text the filter accepts", () => {
    setKnownValues({ zone: "staging.example.invalid" });
    try {
      const store = new SecretStore();
      store.setSecret("owner", "totpSecret", "JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP");
      const samples = [
        describeError(new EmailCodeLimitExceeded(), "limits"),
        describeError(new InboxTimeout("sign-in"), "inbox"),
        describeError(new InboxTimeout("invitation"), "inbox"),
        describeError(new CaptureError("totp start"), "capture"),
        String(store),
        JSON.stringify(summariseAxe({ violations: [] }, [])),
      ];
      for (const sample of samples) {
        expect(refusedKinds(sample)).toEqual([]);
      }
      expect(() => parseBackupCodes({ backupCodes: [7] })).toThrow(CaptureError);
    } finally {
      clearKnownValues();
    }
  });

  it("no helper prints or writes by itself: only out.ts and the evidence writer do", () => {
    const sources = readdirSync(DIR).filter(
      (name) => name.endsWith(".ts") && !name.endsWith(".test.ts"),
    );
    const allowedToPrint = new Set(["out.ts", "cli.ts"]);
    for (const name of sources) {
      const text = readFileSync(`${DIR}${name}`, "utf8");
      if (!allowedToPrint.has(name)) {
        expect(text, name).not.toMatch(/console\.|process\.std(out|err)/);
      }
      if (name !== "evidence.ts") {
        expect(text, name).not.toMatch(/writeFileSync|appendFileSync|createWriteStream/);
      }
    }
  });
});
