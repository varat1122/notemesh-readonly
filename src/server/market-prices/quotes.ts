import { z } from "zod";
import { PriceError } from "./model.ts";
import { fairDr, type Quote } from "./fair-dr.ts";
import { drRegistry, type DrTerms } from "./dr-registry.ts";

const period = z.object({ start: z.number(), end: z.number() });
const chartSchema = z.object({ chart: z.object({ result: z.array(z.object({
  meta: z.object({ symbol: z.string(), currency: z.string(), instrumentType: z.string(), regularMarketPrice: z.number().positive(),
    regularMarketTime: z.number().int().positive(), currentTradingPeriod: z.object({ regular: period }) }),
  timestamp: z.array(z.number().int()).optional(),
  indicators: z.object({ quote: z.array(z.object({ close: z.array(z.number().nullable()).optional() })).length(1) }),
})).length(1) }) });

export interface LatestQuote extends Quote {
  symbol: string; currency: string; quoteAt: string;
  session: "regular" | "extended";
  /** The last regular close; null while the regular session is open. */
  close: Quote | null;
}
const iso = (seconds: number) => new Date(seconds * 1000).toISOString();
// Bar prices are 32-bit floats: seven significant digits are the quote, the rest is conversion noise.
const decimal = (value: number) => {
  const text = String(Number(value.toPrecision(7)));
  if (text.includes("e")) throw new PriceError("invalid_provider_response");
  return text;
};

export function parseLatestQuote(body: unknown, symbol: string, currency: string, now: Date): LatestQuote {
  const parsed = chartSchema.safeParse(body);
  if (!parsed.success) throw new PriceError("invalid_provider_response");
  const { meta, timestamp = [], indicators } = parsed.data.chart.result[0];
  // The provider answers USDTHB=X with either that name or its short alias THB=X, varying between requests.
  const names = [symbol, ...(/^USD[A-Z]{3}=X$/.test(symbol) ? [symbol.slice(3)] : [])];
  if (!names.includes(meta.symbol.toUpperCase()) || meta.currency !== currency) throw new PriceError("provider_instrument_mismatch");
  const closes = indicators.quote[0].close ?? [];
  let price = meta.regularMarketPrice, at = meta.regularMarketTime, session: LatestQuote["session"] = "regular";
  const { start, end } = meta.currentTradingPeriod.regular;
  // Only bars stamped after the regular close, or before today's open, can be extended-hours trades.
  for (let i = timestamp.length - 1; i >= 0; i--) {
    const close = closes[i];
    if (close === null || close === undefined || !(close > 0)) continue;
    if (timestamp[i] > at && (timestamp[i] < start || timestamp[i] >= end)) { price = close; at = timestamp[i]; session = "extended"; }
    break;
  }
  const seconds = now.getTime() / 1000, open = meta.instrumentType !== "CURRENCY" && seconds >= start && seconds < end;
  return { symbol, currency, price: decimal(price), quoteAt: iso(at), session,
    close: open ? null : { price: decimal(meta.regularMarketPrice), quoteAt: iso(meta.regularMarketTime) } };
}

const CACHE_MS = 60_000, COOLDOWN_MS = 60 * 60_000, PARALLEL = 3;
const cache = new Map<string, { at: number; quote: Promise<LatestQuote> }>();
let blockedUntil = 0;
export function resetQuotes(): void { cache.clear(); blockedUntil = 0; }

async function request(symbol: string, currency: string, now: Date): Promise<LatestQuote> {
  if (now.getTime() < blockedUntil) throw new PriceError("provider_cooling_down");
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?interval=5m&range=1d&includePrePost=true`;
  try {
    const response = await fetch(url, { headers: { "User-Agent": "InvestmentOS-PersonalResearch/0.1", Accept: "application/json" },
      signal: AbortSignal.timeout(10_000), redirect: "error" });
    if ([401, 403, 429].includes(response.status)) {
      blockedUntil = now.getTime() + COOLDOWN_MS;
      throw new PriceError("provider_cooling_down");
    }
    if (!response.ok) throw new PriceError(`provider_http_${response.status}`);
    return parseLatestQuote(await response.json(), symbol, currency, now);
  } catch (error) { throw error instanceof PriceError ? error : new PriceError("provider_unavailable"); }
}

/** Quotes for the wanted symbols, each a value or an error code. Shares requests made in the last minute. */
async function latestQuotes(wanted: Map<string, string>, now: Date): Promise<Map<string, LatestQuote | string>> {
  const results = new Map<string, LatestQuote | string>(), queue = [...wanted];
  for (const [symbol, entry] of cache) if (now.getTime() - entry.at >= CACHE_MS) cache.delete(symbol);
  await Promise.all(Array.from({ length: PARALLEL }, async () => {
    for (let next = queue.shift(); next; next = queue.shift()) {
      const [symbol, currency] = next;
      let entry = cache.get(symbol);
      if (!entry) { entry = { at: now.getTime(), quote: request(symbol, currency, now) }; cache.set(symbol, entry); }
      try { results.set(symbol, await entry.quote); }
      catch (error) { cache.delete(symbol); results.set(symbol, error instanceof PriceError ? error.code : "provider_unavailable"); }
    }
  }));
  return results;
}

export const MAX_FAIR_DRS = 10;
export async function fairDrQuotes(symbols: string[], now = new Date()) {
  const registry = drRegistry(), bySymbol = new Map(registry.drs.map(d => [d.symbol, d]));
  const terms = [...new Set(symbols.map(s => s.trim().toUpperCase()))].map(symbol => ({ symbol, dr: bySymbol.get(symbol) }));
  const wanted = new Map<string, string>();
  for (const { dr } of terms) if (dr) {
    wanted.set(`${dr.symbol}.BK`, "THB").set(dr.providerSymbol, dr.currency).set("USDTHB=X", "THB");
    if (dr.currency !== "USD") wanted.set(`USD${dr.currency}=X`, dr.currency);
  }
  const quotes = await latestQuotes(wanted, now);
  const good = (symbol: string) => { const q = quotes.get(symbol); return typeof q === "object" ? q : null; };
  const result = (dr: DrTerms) => {
    const local = `USD${dr.currency}=X`, underlying = good(dr.providerSymbol);
    const legs = { dr: good(`${dr.symbol}.BK`), underlying, usdThb: good("USDTHB=X"), usdLocal: dr.currency === "USD" ? "USD" as const : good(local) };
    const errors = Object.fromEntries([`${dr.symbol}.BK`, dr.providerSymbol, "USDTHB=X", local]
      .flatMap(s => typeof quotes.get(s) === "string" ? [[s, quotes.get(s)]] : []));
    return { ...dr, legs, errors, fair: fairDr({ ...legs, drUnits: dr.drUnits, underlyingUnits: dr.underlyingUnits,
      underlyingClose: underlying?.close ?? null, now: now.toISOString() }) };
  };
  return { retrievedAt: now.toISOString(), source: "yahoo-chart",
    ratioSource: registry.source, ratioObservedAt: registry.observedAt,
    warnings: ["Unofficial, delayed quotes; each leg has its own quoteAt. Not an executable price.",
      "Conversion ratios are as read at ratioObservedAt. Their effective dates are unknown and later changes are not detected, except that a gap over 40% is held as RATIO_SUSPECT.",
      "Value a holding with the observed DR price, never with the fair value."],
    results: terms.map(({ symbol, dr }) => dr ? result(dr) : { symbol, error: "unknown_dr" }) };
}
