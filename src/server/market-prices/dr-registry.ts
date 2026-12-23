import { z } from "zod";
import { PriceError } from "./model.ts";
import { SEALED_DR_REGISTRY } from "./dr-registry.data.ts";
import { openDrRegistry } from "./dr-registry-seal.ts";

// The list comes from the owner's private workbook and this repository is public, so dr-registry.data.ts holds it
// encrypted and the server has the key. Both come from fair-dr-artifact/build.mjs. Every list gets a new key.
const units = z.string().regex(/^\d{1,9}(\.\d{1,6})?$/).refine(v => Number(v) > 0);
const registrySchema = z.object({
  source: z.string().min(1),
  /** When these ratios were read. The date each took effect is unknown. */
  observedAt: z.iso.datetime(),
  drs: z.array(z.tuple([
    z.string().regex(/^[A-Z0-9-]{1,20}$/), // DR symbol on SET
    z.string().min(1), // issuer
    z.string().min(1), // underlying as exchange:code
    z.string().min(1), // underlying name
    z.string().regex(/^[A-Z0-9-]{1,15}(\.[A-Z]{1,2})?$/), // underlying at the quote provider
    z.string().regex(/^[A-Z]{3}$/), // underlying currency
    units, units, // DR units : underlying units
  ])).min(1).max(2000),
}).refine(r => new Set(r.drs.map(d => d[0])).size === r.drs.length, "duplicate DR");

export interface DrTerms {
  symbol: string; issuer: string; underlying: string; underlyingName: string; providerSymbol: string;
  currency: string; drUnits: string; underlyingUnits: string;
}
export interface DrRegistry { source: string; observedAt: string; drs: DrTerms[] }

let cached: { key: string; registry: DrRegistry } | undefined;
export function drRegistry(): DrRegistry {
  const key = process.env.FAIR_DR_REGISTRY_KEY ?? "";
  if (cached?.key === key) return cached.registry;
  try {
    const { source, observedAt, drs } = registrySchema.parse(JSON.parse(openDrRegistry(SEALED_DR_REGISTRY, key)));
    const registry = { source, observedAt, drs: drs.map(([symbol, issuer, underlying, underlyingName, providerSymbol, currency, drUnits, underlyingUnits]) =>
      ({ symbol, issuer, underlying, underlyingName, providerSymbol, currency, drUnits, underlyingUnits })) };
    cached = { key, registry };
    return registry;
  } catch { throw new PriceError("invalid_dr_registry"); }
}

/** Every word must appear in the symbol, issuer, underlying code or name. Symbol matches come first. */
export function searchDrs(query: string, limit: number): { total: number; drs: DrTerms[] } {
  const words = query.toUpperCase().split(/\s+/).filter(Boolean);
  const found = drRegistry().drs.filter(d => {
    const text = `${d.symbol} ${d.issuer} ${d.underlying} ${d.underlyingName}`.toUpperCase();
    return words.every(w => text.includes(w));
  });
  const rank = (d: DrTerms) => d.symbol.startsWith(words[0] ?? "") ? 0 : 1;
  return { total: found.length, drs: found.sort((a, b) => rank(a) - rank(b) || a.symbol.localeCompare(b.symbol)).slice(0, limit) };
}
