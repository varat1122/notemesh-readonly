import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { marketSchema, isoDate, PriceError, BENCHMARKS } from "../market-prices/model.ts";
import { readCachedPrices } from "../market-prices/backend.ts";
import { eventAnalysisSchema, analyzePriceEvent } from "../market-prices/event-analysis.ts";
import { searchDrs, drRegistry } from "../market-prices/dr-registry.ts";
import { fairDrQuotes, MAX_FAIR_DRS } from "../market-prices/quotes.ts";

export function registerPriceTools(server: McpServer): void {
  if (process.env.MARKET_PRICES_ENABLED !== "1") return;
  const annotations = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: process.env.MARKET_PRICES_STORAGE === "google-drive" };
  const reply = async (read: () => unknown) => {
    try { return { content: [{ type: "text" as const, text: JSON.stringify(await read()) }] }; }
    catch (error) { return { isError: true, content: [{ type: "text" as const,
      text: error instanceof PriceError ? error.code : "price_query_failed" }] }; }
  };
  server.registerTool("list_price_instruments", {
    title: "List cached price instruments", annotations,
    description: "List instruments with locally cached daily OHLCV, currency, exchange timezone, coverage and latest refresh error. Drive mode may read its verified catalogue; no quote downloads or writes. Listings, DRs and ADRs are distinct instruments.",
    inputSchema: {},
  }, () => reply(() => readCachedPrices(store => ({ instruments: store.instruments() }))));
  server.registerTool("read_price_bars", {
    title: "Read daily OHLCV", annotations,
    description: "Read cached daily OHLCV and separate provider adjustedClose, dividends and splits. Conservative next-day data, not live quotes. Inspect fetchedAt and refresh errors. Never substitute a DR/ADR or other listing. Drive mode may download the requested verified price partition. This tool cannot fetch source quotes, change prices, write notes or refresh data.",
    inputSchema: { market: marketSchema, symbol: z.string().min(1).max(20).describe("Local symbol without Yahoo suffix, e.g. NVDA / PTT / NVDA80 (Thai DR) / 9988 / 7203; for market FX, a pair such as USDTHB = THB per 1 USD"),
      start: isoDate.optional().describe("Inclusive exchange-local date"), end: isoDate.optional().describe("Inclusive exchange-local date"),
      limit: z.number().int().min(1).max(1500).default(100).describe("Latest bars in range, returned oldest first; narrow dates for earlier history") },
  }, ({ market, symbol, start, end, limit }) => reply(() => readCachedPrices(store => store.read({ market, symbol }, start, end, limit), [{ market, symbol }])));
  server.registerTool("get_price_data_status", {
    title: "Price data coverage and freshness", annotations,
    description: "Read cached market-price coverage, source policy, refresh receipts, revisions and storage budget. Does not prove exchange-certified correctness or Obsidian device sync. No writes or quote-provider requests; Drive mode may read its catalogue.",
    inputSchema: {},
  }, () => reply(() => readCachedPrices(store => store.status())));
  server.registerTool("analyze_price_event", {
    title: "Compare returns around an event", annotations,
    description: "Compare cached stock and same-market benchmark returns over 1–60 observed benchmark sessions. Requires a caller-verified first affected session and publication timing. Unknown timing refuses calculation. Reports missing/quarantined data, sample hash and ETF proxy identity. Association only; not causal attribution, CAR, a point-in-time backtest or a trade execution estimate. Read the source/thesis in Obsidian first; this tool never writes notes or fetches live/provider data; Drive mode may read the requested stored partitions.",
    inputSchema: eventAnalysisSchema.shape,
  }, args => reply(() => readCachedPrices(store => analyzePriceEvent(store, args), [{ market: args.market, symbol: args.symbol }, args.benchmark ?? BENCHMARKS[args.market]])));
  if (!process.env.FAIR_DR_REGISTRY_KEY) return;
  server.registerTool("search_dr", {
    title: "Find a Thai DR", annotations,
    description: "Find Thai depositary receipts by DR symbol, issuer, underlying code or name. Returns the exact underlying listing and the conversion ratio (drUnits DRs represent underlyingUnits shares) as last read, with that date. No quote requests or writes.",
    inputSchema: { query: z.string().trim().min(1).max(60), limit: z.number().int().min(1).max(50).default(20) },
  }, ({ query, limit }) => reply(() => {
    const { source, observedAt } = drRegistry();
    return { ratioSource: source, ratioObservedAt: observedAt, ...searchDrs(query, limit) };
  }));
  server.registerTool("get_fair_dr", {
    title: "Fair value of Thai DRs", annotations: { ...annotations, openWorldHint: true },
    description: "Fetch the latest delayed DR, underlying and FX quotes on demand and calculate the unit-equivalent THB value of each DR. indicative uses the latest trade of each leg (times differ, see quoteAt); reference uses the underlying's last regular close; strict is always null because no certified real-time source is connected. premiumPct is null when the DR last traded before the underlying moved; gapFromLastDrPct then shows the distance from the last DR price. Read reasons before using a number. Nothing is stored. Never use fair value as the mark of a holding.",
    inputSchema: { symbols: z.array(z.string().min(1).max(20)).min(1).max(MAX_FAIR_DRS).describe("DR symbols, e.g. NVDA80") },
  }, ({ symbols }) => reply(() => fairDrQuotes(symbols)));
}
