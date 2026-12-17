import { describe, expect, it } from "vitest";

import {
  goLiveRefusal,
  isCommunityEligible,
  nameConflict,
  roundCoordinate,
  unknownTypes,
} from "./app-registry.js";

const READY = {
  entitled: true,
  suspended: false,
  suburb: "Synthetic Hill",
  state: "NSW",
  latitude: -33.87,
  longitude: 151.21,
};

describe("App Registry rules", () => {
  it("rounds coordinates to two places and never returns negative zero", () => {
    expect(roundCoordinate(-33.8688)).toBe(-33.87);
    expect(roundCoordinate(151.2093)).toBe(151.21);
    expect(roundCoordinate(0.004)).toBe(0);
    expect(Object.is(roundCoordinate(-0.004), 0)).toBe(true);
  });

  it("lists a community only when its region and type are the app's", () => {
    const app = { region: "au", communityTypes: ["church"] };
    expect(isCommunityEligible(app, { region: "au", typeKey: "church" })).toBe(true);
    expect(isCommunityEligible(app, { region: "au", typeKey: "mosque" })).toBe(false);
    expect(isCommunityEligible(app, { region: "us", typeKey: "church" })).toBe(false);
  });

  it("lets a listing go live only with the entitlement, no suspension and a location", () => {
    expect(goLiveRefusal(READY)).toBeNull();
    expect(goLiveRefusal({ ...READY, entitled: false })).toBe("entitlement_missing");
    expect(goLiveRefusal({ ...READY, suspended: true })).toBe("community_suspended");
    for (const gap of [
      { suburb: null },
      { state: null },
      { latitude: null },
      { longitude: null },
    ]) {
      expect(goLiveRefusal({ ...READY, ...gap }), JSON.stringify(gap)).toBe("location_required");
    }
  });

  it("names the community types the platform does not have", () => {
    expect(unknownTypes(["church", "mosque"], ["church", "school"])).toEqual(["mosque"]);
    expect(unknownTypes(["church"], ["church"])).toEqual([]);
  });

  it("refuses a key or alias another app uses, and an alias twice in one app", () => {
    const others = [{ id: "a", key: "parish-hub-au", aliases: ["parish-hub"] }];
    expect(nameConflict({ id: null, key: "other-app", aliases: [] }, others)).toBeNull();
    expect(nameConflict({ id: null, key: "parish-hub", aliases: [] }, others)).toBe("key");
    expect(nameConflict({ id: null, key: "parish-hub-au", aliases: [] }, others)).toBe("key");
    expect(nameConflict({ id: null, key: "other-app", aliases: ["parish-hub-au"] }, others)).toBe(
      "aliases",
    );
    expect(nameConflict({ id: null, key: "other-app", aliases: ["x-one", "x-one"] }, others)).toBe(
      "aliases",
    );
    expect(nameConflict({ id: null, key: "other-app", aliases: ["other-app"] }, others)).toBe(
      "aliases",
    );
  });

  it("does not count the app's own names against itself on update", () => {
    const others = [{ id: "a", key: "parish-hub-au", aliases: ["parish-hub"] }];
    expect(
      nameConflict({ id: "a", key: "parish-hub-au", aliases: ["parish-hub"] }, others),
    ).toBeNull();
  });
});
