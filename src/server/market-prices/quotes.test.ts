import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { drRegistry, searchDrs } from "./dr-registry";
import { sealDrRegistry } from "./dr-registry-seal";
import { fairDrQuotes, parseLatestQuote, resetQuotes } from "./quotes";

// Synthetic DRs, ratios and prices.
const registry = { source: "synthetic", observedAt: "2026-10-01T00:00:00Z", drs: [
  ["ABC80", "ISSUER A", "NASDAQ:ABC", "ABC Corp", "ABC", "USD", "100", "1"],
  ["ABC01", "ISSUER B", "NASDAQ:ABC", "ABC Corp", "ABC", "USD", "50", "1"],
  ["HONG80", "ISSUER A", "HKEX:9", "Hong Holdings", "0009.HK", "HKD", "10", "1"],
] };
const sealed = vi.hoisted(() => ({ SEALED_DR_REGISTRY: "" }));
vi.mock("./dr-registry.data.ts", () => sealed);
let lists = 0;
/** Puts a list in place of the committed one, with a key of its own as build.mjs does. */
const install = (value: unknown) => {
  const key = (++lists).toString(16).padStart(64, "0");
  sealed.SEALED_DR_REGISTRY = sealDrRegistry(JSON.stringify(value), key); vi.stubEnv("FAIR_DR_REGISTRY_KEY", key);
};
const NOW = new Date("2026-10-16T03:00:00Z"), sec = (iso: string) => Date.parse(iso) / 1000;
// US regular session 13:30-20:00 UTC on the 15th; after-hours to midnight.
const US = { start: sec("2026-10-15T13:30Z"), end: sec("2026-10-15T20:00Z") };
const TODAY = { start: sec("2026-10-16T02:30Z"), end: sec("2026-10-16T09:30Z") };
const chart = (symbol: string, currency: string, price: number, time: string, regular = TODAY, bars: [string, number | null][] = [], instrumentType = "EQUITY") => ({
  chart: { result: [{ meta: { symbol, currency, instrumentType, regularMarketPrice: price, regularMarketTime: sec(time), currentTradingPeriod: { regular } },
    timestamp: bars.map(b => sec(b[0])), indicators: { quote: [{ close: bars.map(b => b[1]) }] } }] } });
const responses: Record<string, unknown> = {
  "ABC80.BK": chart("ABC80.BK", "THB", 67.5, "2026-10-16T02:45Z"),
  "ABC01.BK": chart("ABC01.BK", "THB", 130, "2026-10-15T09:00Z"),
  ABC: chart("ABC", "USD", 198, "2026-10-15T20:00Z", US, [["2026-10-15T19:55Z", 198], ["2026-10-15T23:59Z", 200], ["2026-10-15T23:59:30Z", null]]),
  "HONG80.BK": chart("HONG80.BK", "THB", 43, "2026-10-16T02:45Z"),
  "0009.HK": chart("0009.HK", "HKD", 100, "2026-10-16T02:44Z"),
  "USDTHB=X": chart("USDTHB=X", "THB", 33, "2026-10-16T02:59Z", TODAY, [], "CURRENCY"),
  "USDHKD=X": chart("USDHKD=X", "HKD", 8, "2026-10-16T02:59Z", TODAY, [], "CURRENCY"),
};
const symbolOf = (url: unknown) => decodeURIComponent(new URL(String(url)).pathname.split("/").at(-1)!);
let network: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  resetQuotes(); install(registry);
  network = vi.spyOn(globalThis, "fetch").mockImplementation(async url => Response.json(responses[symbolOf(url)]));
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

it("finds DRs by symbol, issuer or name and reports the registry's own date", () => {
  expect(drRegistry().observedAt).toBe("2026-10-01T00:00:00Z");
  expect(searchDrs("abc", 1)).toMatchObject({ total: 2, drs: [{ symbol: "ABC01", drUnits: "50", underlyingUnits: "1" }] });
  expect(searchDrs("issuer a hong", 9).drs.map(d => d.symbol)).toEqual(["HONG80"]);
});
it.each([["a duplicate DR", { ...registry, drs: [registry.drs[0], registry.drs[0]] }],
  ["a zero ratio", { ...registry, drs: [[...registry.drs[0].slice(0, 6), "0", "1"]] }]])("refuses a registry with %s", (_, value) => {
  install(value);
  expect(() => drRegistry()).toThrow("invalid_dr_registry");
});
it.each([["another key", "f".repeat(64)], ["a malformed key", "x"]])("refuses %s", (_, key) => {
  vi.stubEnv("FAIR_DR_REGISTRY_KEY", key);
  expect(() => drRegistry()).toThrow("invalid_dr_registry");
});

it("takes an after-hours trade as latest and keeps the regular close with its own time", () => {
  expect(parseLatestQuote(responses.ABC, "ABC", "USD", NOW)).toEqual({ symbol: "ABC", currency: "USD", price: "200", quoteAt: "2026-10-15T23:59:00.000Z",
    session: "extended", close: { price: "198", quoteAt: "2026-10-15T20:00:00.000Z" } });
  expect(parseLatestQuote(responses["0009.HK"], "0009.HK", "HKD", NOW)).toMatchObject({ price: "100", session: "regular", close: null });
});
it("refuses another listing or currency", () => {
  expect(() => parseLatestQuote(responses.ABC, "ABD", "USD", NOW)).toThrow("provider_instrument_mismatch");
  expect(() => parseLatestQuote(responses.ABC, "ABC", "THB", NOW)).toThrow("provider_instrument_mismatch");
  const alias = chart("THB=X", "THB", 33, "2026-10-16T02:59Z", TODAY, [], "CURRENCY");
  expect(parseLatestQuote(alias, "USDTHB=X", "THB", NOW)).toMatchObject({ symbol: "USDTHB=X", price: "33" });
  expect(() => parseLatestQuote(alias, "USDHKD=X", "THB", NOW)).toThrow("provider_instrument_mismatch");
});
it("calculates USD and cross-currency DRs, requesting each quote once", async () => {
  const { results } = await fairDrQuotes(["abc80", "ABC01", "HONG80", "NOPE80"], NOW);
  expect(results).toMatchObject([
    { symbol: "ABC80", fair: { indicative: { fairThb: "66.0000", premiumPct: "2.27" }, reference: { fairThb: "65.3400" } } },
    { symbol: "ABC01", fair: { indicative: { fairThb: "132.0000", premiumPct: null, gapFromLastDrPct: "-1.52" } } },
    { symbol: "HONG80", fair: { indicative: { fairThb: "41.2500", premiumPct: "4.24" }, reference: { reasons: ["MARKET_OPEN"] } } },
    { symbol: "NOPE80", error: "unknown_dr" }]);
  expect(network).toHaveBeenCalledTimes(7);
  await fairDrQuotes(["ABC80"], new Date(NOW.getTime() + 59_000));
  expect(network).toHaveBeenCalledTimes(7);
  await fairDrQuotes(["ABC80"], new Date(NOW.getTime() + 60_000));
  expect(network).toHaveBeenCalledTimes(10);
});
it("reports one failed leg without inventing a price", async () => {
  network.mockImplementation(async (url: unknown) => symbolOf(url) === "ABC" ? new Response("", { status: 500 }) : Response.json(responses[symbolOf(url)]));
  const [r] = (await fairDrQuotes(["ABC80"], NOW)).results;
  expect(r).toMatchObject({ errors: { ABC: "provider_http_500" }, legs: { underlying: null }, fair: { indicative: { fairThb: null, reasons: ["UNDERLYING_MISSING"] } } });
});
it("stops asking for an hour after the provider refuses", async () => {
  network.mockImplementation(async () => new Response("", { status: 429 }));
  await fairDrQuotes(["ABC80", "HONG80"], NOW);
  const calls = network.mock.calls.length;
  expect(calls).toBeLessThanOrEqual(3);
  const later = await fairDrQuotes(["ABC80"], new Date(NOW.getTime() + 59 * 60_000));
  expect(later.results[0]).toMatchObject({ errors: { ABC: "provider_cooling_down" } });
  expect(network).toHaveBeenCalledTimes(calls);
});
