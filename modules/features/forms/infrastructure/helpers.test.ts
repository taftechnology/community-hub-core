import { describe, expect, it } from "vitest";

import { FormsError } from "../domain/error.js";
import { validateDefinition, validateSettings } from "../domain/definition.js";
import { cleanOrigin } from "./origins.js";
import { readyMadeForms } from "./ready-made.js";
import { slugCandidate, slugFromTitle } from "./slug.js";

describe("slugs", () => {
  it("makes a lower-case hyphenated slug, never empty, and numbers a taken one", () => {
    expect(slugFromTitle("  Prayer & Mass Request!  ")).toBe("prayer-mass-request");
    expect(slugFromTitle("Café Évents")).toBe("cafe-events");
    expect(slugFromTitle("!!!")).toBe("form");
    expect(slugFromTitle("a".repeat(200)).length).toBeLessThanOrEqual(70);
    expect(slugCandidate("contact", 1)).toBe("contact");
    expect(slugCandidate("contact", 3)).toBe("contact-3");
  });
});

describe("website addresses", () => {
  it("accepts an exact https origin and refuses a path, a scheme, a wildcard or a space", () => {
    expect(cleanOrigin(" HTTPS://Parish.Example.org ")).toBe("https://parish.example.org");
    expect(cleanOrigin("https://parish.example.org:8443")).toBe("https://parish.example.org:8443");
    for (const bad of [
      "http://parish.example.org",
      "https://parish.example.org/",
      "https://parish.example.org/page",
      "https://*.example.org",
      "https://par ish.example.org",
      "parish.example.org",
      "",
      42,
    ]) {
      expect(() => cleanOrigin(bad)).toThrow(FormsError);
    }
  });
});

describe("ready-made forms", () => {
  it("are valid published definitions with a confirmation field and fresh keys each time", () => {
    let n = 0;
    const key = () => `00000000-0000-4000-8000-${String((n += 1)).padStart(12, "0")}`;
    const forms = readyMadeForms(key);
    expect(forms.map((f) => f.slug)).toEqual(["contact", "prayer-mass-request"]);
    for (const form of forms) {
      const definition = validateDefinition(form.definition, { forPublish: true });
      const settings = validateSettings(form.settings, definition);
      expect(settings.confirmationFieldKey).not.toBeNull();
    }
    const again = readyMadeForms(key);
    expect(again[0]?.definition.fields[0]?.key).not.toBe(forms[0]?.definition.fields[0]?.key);
  });
});
