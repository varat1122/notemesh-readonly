import { readCachedPrices } from "../market-prices/backend";
import { instrument } from "../market-prices/model";
import { LedgerError, type PriceLookup } from "./engine";
import type { Entry, EntryOf } from "./schema";

/** A price reference must name a listing the cache supports, in the instrument's own currency. */
export function assertPriceRefs(entries: Entry[]): void {
  for (const e of entries) if (e.type === "instrument" && e.priceRef) {
    let listing;
    try { listing = instrument(e.priceRef); } catch { throw new LedgerError({ code: "invalid_price_reference", instrumentId: e.instrumentId }); }
    if (listing.currency !== e.currency) throw new LedgerError({ code: "price_reference_currency_mismatch", instrumentId: e.instrumentId });
  }
}

/** Load closes from the existing price cache. Never fetches; no cache means no price. */
export async function cachedPrices(instruments: EntryOf<"instrument">[], until: string): Promise<PriceLookup> {
  const closes = new Map<string, { bars: { date: string; close: number }[]; splits: string[] }>();
  for (const i of instruments) if (i.priceRef) {
    const ref = i.priceRef;
    try {
      const r = await readCachedPrices(store => store.read(ref, undefined, undefined, 1500), [ref]) as
        { bars?: { date: string; close: number }[]; actions?: { date: string; kind: string }[] };
      if (r.bars) closes.set(i.instrumentId, { bars: r.bars.filter(b => b.date <= until),
        splits: (r.actions ?? []).filter(a => a.kind === "split").map(a => a.date) });
    } catch { /* An unavailable cache is a missing price, shown as such. */ }
  }
  return (i, asOf) => {
    const c = closes.get(i.instrumentId), bar = c?.bars.filter(b => b.date <= asOf).at(-1);
    // The provider restates closes from before a split, so they no longer match the quantity held then.
    if (!bar || c!.splits.some(d => d > bar.date)) return null;
    return { date: bar.date, price: bar.close.toFixed(6).replace(/\.?0+$/, ""), source: "ios_price_cache" };
  };
}
