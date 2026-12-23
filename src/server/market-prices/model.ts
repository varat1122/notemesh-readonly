import { z } from "zod";

export const marketSchema = z.enum(["US", "TH", "HK", "JP", "FX"]);
export type Market = z.infer<typeof marketSchema>;
// Capacity: 200 research listings plus up to four explicitly identified comparator ETFs.
export const MAX_PRICE_INSTRUMENTS = 204;
export const MARKETS = {
  US: { currency: "USD", timeZone: "America/New_York", suffix: "" },
  TH: { currency: "THB", timeZone: "Asia/Bangkok", suffix: ".BK" },
  HK: { currency: "HKD", timeZone: "Asia/Hong_Kong", suffix: ".HK" },
  JP: { currency: "JPY", timeZone: "Asia/Tokyo", suffix: ".T" },
} as const;
/** A currency pair is stored like a listing: USDTHB is priced in THB per 1 USD. */
const FX = { timeZone: "Europe/London", suffix: "=X" } as const;

export const instrumentSchema = z.object({
  market: marketSchema,
  symbol: z.string().trim().toUpperCase().min(1).max(20),
}).strict().superRefine(({ market, symbol }, ctx) => {
  const patterns = {
    US: /^[A-Z][A-Z0-9-]{0,14}$/,
    TH: /^[A-Z0-9][A-Z0-9-]{0,19}$/,
    HK: /^\d{4,5}$/,
    JP: /^[0-9][A-Z0-9]{3}$/,
    FX: /^([A-Z]{3})(?!\1)[A-Z]{3}$/,
  };
  if (!patterns[market].test(symbol)) ctx.addIssue({ code: "custom", message: "Use a local symbol without a Yahoo suffix (HK: 4–5 digits; JP: 4 characters; FX: base then quote, e.g. USDTHB)." });
});

export type InstrumentInput = z.infer<typeof instrumentSchema>;
export type Instrument = InstrumentInput & { id: string; yahooSymbol: string; currency: string; timeZone: string };
export function instrument(input: InstrumentInput): Instrument {
  const value = instrumentSchema.parse({ market: input.market, symbol: input.symbol });
  const market = value.market === "FX" ? { ...FX, currency: value.symbol.slice(3) } : MARKETS[value.market];
  return { ...value, id: `${value.market}:${value.symbol}`, yahooSymbol: value.symbol + market.suffix,
    currency: market.currency, timeZone: market.timeZone };
}

// Examples for a connectivity pilot, not the user's holdings or an investment recommendation.
export const PILOT_INSTRUMENTS = [
  { market: "US", symbol: "NVDA" }, { market: "TH", symbol: "PTT" },
  { market: "HK", symbol: "9988" }, { market: "JP", symbol: "7203" },
] satisfies InstrumentInput[];

// Default coverage for portfolio valuation: large, widely held names. This repository is public, so
// this list must never be derived from the owner's holdings; set MARKET_PRICES_WATCHLIST for those.
export const STARTER_INSTRUMENTS = [
  // USD legs only. The provider's direct THB crosses were >1% off the USD legs on 1 day in 11 (2021-12 to 2026-12);
  // derive them instead: HKDTHB = USDTHB / USDHKD.
  ...["USDTHB", "USDHKD", "USDJPY"].map(symbol => ({ market: "FX" as const, symbol })),
  ...["NVDA80", "AAPL80", "BABA80", "TENCENT80", "TOYOTA80"].map(symbol => ({ market: "TH" as const, symbol })), // DRs
  ...["ADVANC", "AOT", "CPALL", "DELTA", "KBANK"].map(symbol => ({ market: "TH" as const, symbol })),
  ...["AAPL", "AMZN", "GOOGL", "META", "MSFT", "QQQ", "TSM"].map(symbol => ({ market: "US" as const, symbol })),
  { market: "HK", symbol: "0700" }, { market: "JP", symbol: "6758" }, { market: "JP", symbol: "8306" },
] satisfies InstrumentInput[];

// Explicit ETF proxies; not official index levels and not interchangeable with the stock.
export const BENCHMARKS = {
  US: { market: "US", symbol: "SPY", label: "SPY ETF proxy" },
  TH: { market: "TH", symbol: "TDEX", label: "TDEX SET50 ETF proxy" },
  HK: { market: "HK", symbol: "2800", label: "Tracker Fund ETF proxy" },
  JP: { market: "JP", symbol: "1306", label: "TOPIX ETF proxy" },
} satisfies Record<Exclude<Market, "FX">, InstrumentInput & { label: string }>;

export const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(value => {
  const date = new Date(`${value}T00:00:00Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}, "Use a real calendar date: YYYY-MM-DD");

export function localDate(timestamp: number, timeZone: string): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" })
    .format(new Date(timestamp));
}

export interface PriceBar {
  date: string;
  open: number; high: number; low: number; close: number; volume: number;
  adjustedClose: number | null;
}
export interface CorporateAction {
  key: string; date: string; kind: "dividend" | "split";
  value: number; denominator: number | null;
}
export interface PriceSnapshot {
  instrument: Instrument;
  fetchedAt: string;
  source: "yahoo-chart";
  bars: PriceBar[];
  actions: CorporateAction[];
  excludedCurrentSession: number;
  missingBars: number;
  quarantinedBars: { date: string; reason: string; values: Record<string, number> }[];
}
export const PRICE_POLICY = {
  interval: "1d",
  source: "yahoo-chart",
  priceBasis: "Provider quote OHLC (may already be split-adjusted); not dividend-adjusted. adjustedClose is a separate provider field. Not an as-traded archive or point-in-time backtest dataset.",
  completion: "Exclude the current exchange calendar date, even after market close. Daily refresh at/after 06:00 UTC; this is conservative next-day data, not a live quote.",
  adjustment: "Initial target is five years. Drive partitions use daily updates with a 30-calendar-day overlap before the last cached session, weekly full-history checks, and a full re-fetch on overlap or corporate-action changes. Disk mode still refreshes the full window. Never synthesize adjusted OHLC or volume from adjustedClose. Source corrections are recorded; omitted rows retain their older fetchedAt.",
  revisionNoise: "Store every returned value. Detailed correction receipts ignore adjustedClose-only relative changes <= 0.000001 (provider floating-point jitter); OHLC and volume changes are always recorded.",
  deviceSync: "Price database is server data outside the Obsidian vault; it is not replicated by Obsidian Sync.",
  quality: "Invalid OHLCV bars are quarantined, never repaired or forward-filled. Inspect quality issues and missing sessions before event/portfolio analysis.",
} as const;

export class PriceError extends Error {
  readonly code: string;
  readonly details?: Record<string, number>;
  constructor(code: string, details?: Record<string, number>) { super(code); this.code = code; this.details = details; this.name = "PriceError"; }
}
