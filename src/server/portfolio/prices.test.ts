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

describe("cachedPrices", () => {
  it("uses the last close on or before the day and reports that close's own date", async () => {
    const price = await cachedPrices([nvda], "2026-12-23");
    expect(price(nvda, "2026-12-23")).toEqual({ date: "2026-12-21", price: "141.440002", source: "ios_price_cache" });
    expect(price(nvda, "2026-12-20")).toMatchObject({ date: "2026-12-18" });
  });

  it("treats a close from before a split as unknown, but not one from before a dividend", async () => {
    const price = await cachedPrices([nvda], "2026-12-23");
    expect(price(nvda, "2024-06-07")).toBeNull();
    expect(price(nvda, "2024-06-10")).toMatchObject({ price: "121.790001" });
  });

  it("treats an unavailable cache as a missing price", async () => {
    read.mockRejectedValue(new Error("offline"));
    expect((await cachedPrices([nvda], "2026-12-23"))(nvda, "2026-12-23")).toBeNull();
  });
});
