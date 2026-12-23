import { it, expect, describe } from "vitest";
import { fairDr, fixed, positive, premium, unitFair, type FairDrInput } from "./fair-dr";

// Synthetic prices. Known answers come from the Fair DR policy v0.1.0 worked examples.
const NOW = "2026-10-16T03:00:00.000Z";
const at = (minutesAgo: number) => new Date(Date.parse(NOW) - minutesAgo * 60_000).toISOString();
const base: FairDrInput = { drUnits: "100", underlyingUnits: "1", dr: { price: "67.50", quoteAt: at(15) },
  underlying: { price: "200", quoteAt: at(420) }, underlyingClose: { price: "198", quoteAt: at(420) },
  usdThb: { price: "33", quoteAt: at(1) }, usdLocal: "USD", now: NOW };

describe("arithmetic", () => {
  const fair = (u: string, thb: string, local: string, dr: string, units = "1") => fixed(unitFair(u, thb, local, dr, units)!, 4);
  it("matches the policy examples and keeps the ratio direction", () => {
    expect(fair("200", "33", "1", "100")).toBe("66.0000");
    expect(fixed(premium("67.50", unitFair("200", "33", "1", "100", "1")!)!, 2)).toBe("2.27");
    expect(fair("50000", "0.0013", "1", "10")).toBe("6.5000");
    expect(fixed(premium("6.80", unitFair("50000", "0.0013", "1", "10", "1")!)!, 2)).toBe("4.62");
    expect(fair("200", "33", "1", "200")).toBe("33.0000");
    expect(fair("200", "33", "1", "3", "2")).toBe("4400.0000");
  });
  it("derives THB per local unit from the two USD legs", () => {
    expect(fair("100", "34", "8", "10")).toBe("42.5000");
  });
  it("rounds half away from zero in both directions and never prints a negative zero", () => {
    expect([fixed([1005n, 1000n], 2), fixed([-1005n, 1000n], 2), fixed([-1n, 1000n], 2), fixed([5n, 1n], 0)]).toEqual(["1.01", "-1.01", "0.00", "5"]);
  });
  it.each(["0", "0.0", "-1", "", "NaN", "Infinity", "1e5", "1,000", " 1", "1."])("refuses %j as a price or unit", value => {
    expect(positive(value)).toBeNull();
    expect(unitFair("200", "33", "1", value, "1")).toBeNull();
  });
});

describe("eligibility", () => {
  it("separates indicative, reference and strict", () => {
    const r = fairDr(base);
    expect(r.indicative).toEqual({ fairThb: "66.0000", fairThbRaw: "66", premiumPct: "2.27", gapFromLastDrPct: null, reasons: [] });
    expect(r.reference.fairThb).toBe("65.3400");
    expect(r.strict).toEqual({ premiumPct: null, reasons: ["PROVIDER_NOT_CERTIFIED"] });
  });
  it("gives no premium when the DR has not traded since the underlying moved", () => {
    const r = fairDr({ ...base, dr: { price: "67.50", quoteAt: at(700) }, underlying: { price: "200", quoteAt: at(1) } }).indicative;
    expect(r).toMatchObject({ fairThb: "66.0000", premiumPct: null, gapFromLastDrPct: "2.27", reasons: ["DR_OLDER_THAN_UNDERLYING"] });
  });
  it("allows for different provider delays up to the alignment limit", () => {
    const premiumAt = (minutes: number) => fairDr({ ...base, dr: { price: "67.50", quoteAt: at(minutes) }, underlying: { price: "200", quoteAt: at(0) } }).indicative.premiumPct;
    expect([premiumAt(20), premiumAt(21)]).toEqual(["2.27", null]);
  });
  it("still values the DR without a DR price, and gives nothing without the underlying or FX", () => {
    expect(fairDr({ ...base, dr: null }).indicative).toMatchObject({ fairThb: "66.0000", premiumPct: null, gapFromLastDrPct: null, reasons: ["DR_MISSING"] });
    expect(fairDr({ ...base, underlying: null, underlyingClose: null }).indicative).toMatchObject({ fairThb: null, reasons: ["UNDERLYING_MISSING"] });
    expect(fairDr({ ...base, usdLocal: null }).indicative).toMatchObject({ fairThb: null, premiumPct: null, reasons: ["FX_MISSING"] });
  });
  it("has no reference close while the underlying market is open", () => {
    expect(fairDr({ ...base, underlyingClose: null }).reference).toMatchObject({ fairThb: null, reasons: ["MARKET_OPEN"] });
  });
  it("holds every number when the gap looks like a split or ratio change", () => {
    // An 8:1 split of the underlying with the old ratio still on file.
    expect(fairDr({ ...base, underlying: { price: "25", quoteAt: at(420) } }).indicative)
      .toMatchObject({ fairThb: null, premiumPct: null, gapFromLastDrPct: null, reasons: ["RATIO_SUSPECT"] });
    expect(fairDr({ ...base, underlying: { price: "1600", quoteAt: at(420) } }).indicative.reasons).toEqual(["RATIO_SUSPECT"]);
  });
  it("flags old legs and withholds the premium, and refuses a time in the future", () => {
    expect(fairDr({ ...base, usdThb: { price: "33", quoteAt: at(73 * 60) } }).indicative).toMatchObject({ fairThb: "66.0000", premiumPct: null, reasons: ["FX_OLD"] });
    expect(fairDr({ ...base, underlying: { price: "200", quoteAt: at(97 * 60) } }).indicative.reasons).toEqual(["UNDERLYING_OLD"]);
    expect(fairDr({ ...base, underlying: { price: "200", quoteAt: at(-3) } }).indicative).toMatchObject({ fairThb: null, reasons: ["TIME_IN_FUTURE"] });
    expect(fairDr({ ...base, underlying: { price: "200", quoteAt: null } }).indicative).toMatchObject({ fairThb: "66.0000", premiumPct: null, reasons: ["TIME_UNKNOWN"] });
  });
});
