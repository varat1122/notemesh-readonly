import { beforeEach, describe, expect, it, vi } from "vitest";

const read = vi.hoisted(() => vi.fn());
vi.mock("../market-prices/backend", () => ({ readCachedPrices: read }));

import { cachedPrices } from "./prices";

const nvda = { type: "instrument" as const, instrumentId: "NVDA", name: "NVDA", assetType: "equity" as const, currency: "USD", priceRef: { market: "US" as const, symbol: "NVDA" } };

// Same shape as the live cache: float closes, split and dividend actions, no bar on some weekdays.
beforeEach(() => { read.mockReset().mockResolvedValue({
  bars: [{ date: "2024-06-07", close: 120.888 }, { date: "2024-06-10", close: 121.790001 },
    { date: "2026-12-18", close: 141.220001 }, { date: "2026-12-21", close: 141.44000244140625 }],
  actions: [{ date: "2024-06-10", kind: "split", value: 10, denominator: 1 }, { date: "2026-12-02", kind: "dividend", value: 0.25, denominator: null }],
}); });

const log = [nvda].map((entry, i) => ({ seq: i + 2, entry }));

describe("cachedPrices", () => {
  it("uses the last close on or before the day and reports that close's own date", async () => {
    const { price } = await cachedPrices(log, "2026-12-23");
    expect(price(nvda, "2026-12-23")).toEqual({ date: "2026-12-21", price: "141.440002", source: "ios_price_cache" });
    expect(price(nvda, "2026-12-20")).toMatchObject({ date: "2026-12-18" });
  });

  it("treats a close from before a split as unknown, but not one from before a dividend", async () => {
    const { price } = await cachedPrices(log, "2026-12-23");
    expect(price(nvda, "2024-06-07")).toBeNull();
    expect(price(nvda, "2024-06-10")).toMatchObject({ price: "121.790001" });
  });

  it("treats an unavailable cache as a missing price", async () => {
    read.mockRejectedValue(new Error("offline"));
    expect((await cachedPrices(log, "2026-12-23")).price(nvda, "2026-12-23")).toBeNull();
  });
});

describe("cached exchange rates", () => {
  const pairs: Record<string, [string, number][]> = {
    USDTHB: [["2026-12-18", 31], ["2026-12-21", 32], ["2026-12-22", 33]],
    USDHKD: [["2026-12-18", 7.75], ["2026-12-21", 8]],
  };
  const rates = async (...currencies: string[]) => {
    read.mockImplementation(async (_: unknown, [ref]: { market: string; symbol: string }[]) => {
      if (!pairs[ref.symbol]) throw new Error("instrument_not_cached");
      return { bars: pairs[ref.symbol].map(([date, close]) => ({ date, close })), actions: [] };
    });
    return cachedPrices([{ seq: 1, entry: { type: "portfolio", label: "Synthetic", baseCurrency: "THB", mode: "DEMO" } },
      ...currencies.map((currency, i) => ({ seq: i + 2, entry: { ...nvda, instrumentId: currency, currency, priceRef: undefined } }))], "2026-12-23");
  };

  it("reads a USD pair in either direction", async () => {
    const { rate } = await rates("USD");
    expect(rate("USD", "THB", "2026-12-23")).toMatchObject({ date: "2026-12-22", source: "ios_price_cache" });
    expect(rate("USD", "THB", "2026-12-23")!.rate.toFixed()).toBe("33");
    expect(rate("THB", "USD", "2026-12-21")!.rate.toFixed()).toBe("0.03125");
    expect(rate("USD", "THB", "2026-12-17")).toBeNull();
  });

  it("derives a cross from two USD legs of the same day", async () => {
    const r = (await rates("HKD")).rate("HKD", "THB", "2026-12-23")!;
    expect([r.date, r.rate.toFixed()]).toEqual(["2026-12-21", "4"]);
  });

  it("gives no rate for an uncached pair and reads none for one currency", async () => {
    expect((await rates("EUR")).rate("EUR", "THB", "2026-12-23")).toBeNull();
    read.mockClear();
    await rates("THB");
    expect(read).not.toHaveBeenCalled();
  });
});
