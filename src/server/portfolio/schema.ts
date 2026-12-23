import { z } from "zod";

// Money, quantity, price and FX cross every boundary as decimal strings. null
// means unknown; "0" means confirmed zero. The two are never interchangeable.
const decimal = z.string().regex(/^-?\d{1,18}(\.\d{1,12})?$/, "Use a plain decimal string, without commas or exponent");
const nonNegative = decimal.refine(v => !v.startsWith("-"), "Must not be negative");
const positive = nonNegative.refine(v => /[1-9]/.test(v), "Must be greater than zero");
const currency = z.string().regex(/^[A-Z]{3}$/, "Use an ISO 4217 code");
const id = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9:._-]{0,63}$/);
const text = z.string().trim().min(1).max(200);
export const isoDay = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(v => {
  const d = new Date(`${v}T00:00:00Z`);
  return Number.isFinite(d.getTime()) && d.toISOString().slice(0, 10) === v;
}, "Use a real calendar date: YYYY-MM-DD");

const source = z.object({
  kind: z.enum(["owner_declared", "broker_statement", "broker_confirmation", "market_data", "synthetic"]),
  ref: z.string().max(500).optional().describe("Where the figure can be checked: file, page, row or message"),
  externalId: z.string().min(1).max(200).optional().describe("Broker execution/event ID; unique per account and entry type"),
}).strict();

const dated = { date: isoDay, source, note: z.string().max(1000).optional() };

export const entrySchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("portfolio"), label: text, baseCurrency: currency, mode: z.enum(["REAL", "DEMO"]),
    legacyCapitalBase: positive.optional().describe("Fixed capital base of the owner's historical metric, in base currency") }).strict(),
  z.object({ type: z.literal("account"), accountId: id, label: text, broker: text.optional() }).strict(),
  z.object({ type: z.literal("instrument"), instrumentId: id, name: text,
    assetType: z.enum(["equity", "etf", "dr", "adr", "fund", "bond", "structured", "other"]), currency,
    // Units priced per quantity: 0.01 for a bond quoted per 100 of face.
    multiplier: positive.optional(),
    issuer: text.optional().describe("Economic issuer. A DR/ADR names the underlying company so exposures combine"),
    exposureCurrency: currency.optional().describe("Economic currency when it differs from the trading currency"),
    sector: text.optional(), country: text.optional(),
    priceRef: z.object({ market: z.enum(["US", "TH", "HK", "JP"]), symbol: z.string().min(1).max(20) }).strict().optional()
      .describe("Exact listing in the IOS price cache. Never point a DR/ADR at its underlying"),
  }).strict(),
  z.object({ type: z.literal("snapshot"), ...dated, accountId: id,
    positions: z.array(z.object({ instrumentId: id, quantity: positive, cost: nonNegative.nullable().describe("Total remaining cost in the instrument currency"),
      price: nonNegative.nullable().optional() }).strict()).max(500),
    cash: z.array(z.object({ currency, settled: decimal.nullable(), receivable: nonNegative.nullable(), payable: nonNegative.nullable(),
      liability: nonNegative.nullable(), lineAvailable: nonNegative.nullable() }).strict()).max(20),
  }).strict(),
  z.object({ type: z.literal("trade"), ...dated, accountId: id, instrumentId: id, side: z.enum(["buy", "sell"]), quantity: positive,
    price: nonNegative, fee: nonNegative, tax: nonNegative, settleDate: isoDay }).strict(),
  z.object({ type: z.literal("cash"), ...dated, accountId: id, currency, amount: positive, instrumentId: id.optional(),
    kind: z.enum(["deposit", "withdrawal", "dividend", "interest", "fee", "tax", "borrow", "repay"]) }).strict(),
  z.object({ type: z.literal("transfer"), ...dated, accountId: id, toAccountId: id, currency, amount: positive }).strict(),
  z.object({ type: z.literal("fx"), ...dated, accountId: id, sellCurrency: currency, sellAmount: positive, buyCurrency: currency, buyAmount: positive }).strict(),
  z.object({ type: z.literal("split"), ...dated, instrumentId: id, from: positive, to: positive }).strict(),
  z.object({ type: z.literal("mark"), ...dated, instrumentId: id, price: nonNegative }).strict(),
  z.object({ type: z.literal("fx_rate"), ...dated, base: currency, quote: currency, rate: positive.describe("Units of quote per 1 base") }).strict(),
  z.object({ type: z.literal("void"), seq: z.number().int().min(2).describe("Entry being withdrawn; it stays in the log"), reason: z.string().trim().min(3).max(1000) }).strict(),
]);

export type Entry = z.infer<typeof entrySchema>;
export type EntryOf<T extends Entry["type"]> = Extract<Entry, { type: T }>;
export type LoggedEntry = { seq: number; entry: Entry };
export const portfolioId = id;
