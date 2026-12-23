import { readCachedPrices } from "../market-prices/backend";
import { instrument, type InstrumentInput } from "../market-prices/model";
import { D, effective, LedgerError, type PriceLookup } from "./engine";
import type { Entry, EntryOf, LoggedEntry } from "./schema";

/** A price reference must name a listing the cache supports, in the instrument's own currency. */
export function assertPriceRefs(entries: Entry[]): void {
  for (const e of entries) if (e.type === "instrument" && e.priceRef) {
    let listing;
    try { listing = instrument(e.priceRef); } catch { throw new LedgerError({ code: "invalid_price_reference", instrumentId: e.instrumentId }); }
    if (listing.currency !== e.currency) throw new LedgerError({ code: "price_reference_currency_mismatch", instrumentId: e.instrumentId });
  }
}

type Series = { bars: { date: string; close: number }[]; splits: string[] };
const PIVOT = "USD";
const text = (close: number) => close.toFixed(6).replace(/\.?0+$/, "");

/** Load closes and exchange rates from the existing price cache. Never fetches; no cache means no price. */
export async function cachedPrices(log: LoggedEntry[], until: string): Promise<PriceLookup> {
  const read = async (ref: InstrumentInput): Promise<Series | null> => {
    try {
      const r = await readCachedPrices(store => store.read(ref, undefined, undefined, 1500), [ref]) as
        { bars?: { date: string; close: number }[]; actions?: { date: string; kind: string }[] };
      return r.bars ? { bars: r.bars.filter(b => b.date <= until),
        splits: (r.actions ?? []).filter(a => a.kind === "split").map(a => a.date) } : null;
    } catch { return null; /* An unavailable cache is a missing price, shown as such. */ }
  };

  const instruments = new Map<string, EntryOf<"instrument">>(), currencies = new Set<string>();
  for (const { entry: e } of effective(log)) {
    if (e.type === "instrument") instruments.set(e.instrumentId, e);
    if (e.type === "portfolio") currencies.add(e.baseCurrency);
    if ("currency" in e) currencies.add(e.currency);
    if (e.type === "snapshot") for (const c of e.cash) currencies.add(c.currency);
    if (e.type === "fx") currencies.add(e.sellCurrency).add(e.buyCurrency);
  }
  const closes = new Map<string, Series>(), perPivot = new Map<string, Map<string, number>>();
  for (const i of instruments.values()) if (i.priceRef) {
    const series = await read(i.priceRef);
    if (series) closes.set(i.instrumentId, series);
  }
  if (currencies.size > 1) for (const c of currencies) if (c !== PIVOT) {
    const series = await read({ market: "FX", symbol: PIVOT + c });
    if (series) perPivot.set(c, new Map(series.bars.map(b => [b.date, b.close])));
  }

  return {
    price(i, asOf) {
      const c = closes.get(i.instrumentId), bar = c?.bars.filter(b => b.date <= asOf).at(-1);
      // The provider restates closes from before a split, so they no longer match the quantity held then.
      if (!bar || c!.splits.some(d => d > bar.date)) return null;
      return { date: bar.date, price: text(bar.close), source: "ios_price_cache" };
    },
    // Crosses go through USD, both legs from the same day; the provider's direct THB crosses are unreliable.
    rate(from, to, asOf) {
      const a = perPivot.get(from), b = perPivot.get(to);
      if (from !== PIVOT && !a || to !== PIVOT && !b) return null;
      const date = [...(a ?? b)!.keys()].filter(d => d <= asOf && (!a || a.has(d)) && (!b || b.has(d))).at(-1);
      if (!date) return null;
      const leg = (m?: Map<string, number>) => new D(m ? text(m.get(date)!) : 1);
      return { date, rate: leg(b).div(leg(a)), source: "ios_price_cache" };
    },
  };
}
