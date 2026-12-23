// Pure Fair DR arithmetic and eligibility. No network, clock, storage or environment access, and no imports,
// so fair-dr-artifact/build.mjs can give the web page exactly this code.

/** One observed price. `price` is a plain decimal string; `quoteAt` is the source's own time, never the fetch time. */
export interface Quote { price: string; quoteAt: string | null }
export interface FairDrInput {
  drUnits: string; underlyingUnits: string;
  /** Last DR trade, THB. */
  dr: Quote | null;
  /** Latest underlying trade in its own currency, any session. */
  underlying: Quote | null;
  /** Last completed regular close of the underlying; null while its regular session is open. */
  underlyingClose: Quote | null;
  usdThb: Quote | null;
  /** Units of the underlying's currency per 1 USD; "USD" when it already trades in USD. */
  usdLocal: Quote | null | "USD";
  /** Evaluation time. */
  now: string;
}
export type Reason =
  | "DR_MISSING" | "UNDERLYING_MISSING" | "FX_MISSING" | "RATIO_INVALID" | "TIME_UNKNOWN" | "TIME_IN_FUTURE"
  | "UNDERLYING_OLD" | "DR_OLD" | "FX_OLD" | "DR_OLDER_THAN_UNDERLYING" | "RATIO_SUSPECT" | "MARKET_OPEN" | "PROVIDER_NOT_CERTIFIED";

/** Versioned limits. Yahoo quotes are delayed differently per exchange, hence the alignment allowance. */
export const FAIR_DR_POLICY = {
  version: "fair-dr-1.0.0",
  oldHours: { underlying: 96, dr: 96, fx: 72 },
  alignmentMinutes: 20,
  futureMinutes: 2,
  /** A gap this large is a split or ratio change until shown otherwise, not a premium. */
  suspectPct: 40,
} as const;

export interface FairValue {
  /** Four decimals for display. */
  fairThb: string | null;
  /** Unrounded (18 decimals, truncated). */
  fairThbRaw: string | null;
  /** DR price against fair. Null unless the DR traded after, or together with, the underlying quote. */
  premiumPct: string | null;
  /** How far the last DR price is from fair when it is too early to call that a premium. */
  gapFromLastDrPct: string | null;
  reasons: Reason[];
}
export interface FairDrResult {
  policyVersion: string; evaluatedAt: string;
  strict: { premiumPct: null; reasons: Reason[] };
  indicative: FairValue; reference: FairValue;
}

type Ratio = readonly [bigint, bigint];
/** Exact value of a positive decimal string, or null for anything else (zero, sign, NaN, text). */
export function positive(value: string): Ratio | null {
  if (!/^\d{1,15}(\.\d{1,18})?$/.test(value)) return null;
  const [whole, fraction = ""] = value.split(".");
  const n = BigInt(whole + fraction);
  return n > 0n ? [n, 10n ** BigInt(fraction.length)] : null;
}
/** Round half away from zero. Never returns "-0.00". */
export function fixed([n, d]: Ratio, places: number): string {
  const sign = n < 0n ? -1n : 1n;
  const scaled = (2n * sign * n * 10n ** BigInt(places) + d) / (2n * d);
  const digits = scaled.toString().padStart(places + 1, "0");
  return (sign < 0n && scaled ? "-" : "") + digits.slice(0, digits.length - places) + (places ? "." + digits.slice(-places) : "");
}
function truncated([n, d]: Ratio): string {
  const digits = (n * 10n ** 18n / d).toString().padStart(19, "0");
  return `${digits.slice(0, -18)}.${digits.slice(-18)}`.replace(/\.?0+$/, "");
}

/** THB value of one DR: underlying price x THB per local unit x underlying units / DR units. */
export function unitFair(underlying: string, usdThb: string, usdLocal: string, drUnits: string, underlyingUnits: string): Ratio | null {
  const [u, thb, local, dr, units] = [underlying, usdThb, usdLocal, drUnits, underlyingUnits].map(positive);
  return u && thb && local && dr && units
    ? [u[0] * thb[0] * local[1] * units[0] * dr[1], u[1] * thb[1] * local[0] * units[1] * dr[0]] : null;
}
/** (price / fair - 1) x 100, exact. */
export function premium(price: string, fair: Ratio): Ratio | null {
  const p = positive(price);
  return p && [100n * (p[0] * fair[1] - fair[0] * p[1]), p[1] * fair[0]];
}

const HOUR = 3_600_000;
function evaluate(input: FairDrInput, underlying: Quote | null, missing: Reason): FairValue {
  const now = Date.parse(input.now), reasons = new Set<Reason>();
  const none = () => ({ fairThb: null, fairThbRaw: null, premiumPct: null, gapFromLastDrPct: null, reasons: [...reasons] });
  if (!positive(input.drUnits) || !positive(input.underlyingUnits)) reasons.add("RATIO_INVALID");
  if (!input.dr || !positive(input.dr.price)) reasons.add("DR_MISSING");
  if (!underlying || !positive(underlying.price)) reasons.add(missing);
  const local = input.usdLocal === "USD" ? { price: "1", quoteAt: input.usdThb?.quoteAt ?? null } : input.usdLocal;
  if (!input.usdThb || !local || !positive(input.usdThb.price) || !positive(local.price)) reasons.add("FX_MISSING");
  const age = (quote: Quote | null, limit: number, old: Reason) => {
    if (!quote) return;
    const at = quote.quoteAt === null ? NaN : Date.parse(quote.quoteAt);
    if (Number.isNaN(at)) reasons.add("TIME_UNKNOWN");
    else if (at - now > FAIR_DR_POLICY.futureMinutes * 60_000) reasons.add("TIME_IN_FUTURE");
    else if (now - at > limit * HOUR) reasons.add(old);
  };
  age(input.dr, FAIR_DR_POLICY.oldHours.dr, "DR_OLD");
  age(underlying, FAIR_DR_POLICY.oldHours.underlying, "UNDERLYING_OLD");
  age(input.usdThb, FAIR_DR_POLICY.oldHours.fx, "FX_OLD");
  age(local, FAIR_DR_POLICY.oldHours.fx, "FX_OLD");
  if (reasons.has("TIME_IN_FUTURE") || !underlying || !input.usdThb || !local) return none();
  const fair = unitFair(underlying.price, input.usdThb.price, local.price, input.drUnits, input.underlyingUnits);
  if (!fair) return none();
  const gap = input.dr && premium(input.dr.price, fair);
  if (gap) {
    const size = gap[0] < 0n ? -gap[0] : gap[0];
    if (size > BigInt(FAIR_DR_POLICY.suspectPct) * gap[1]) { reasons.add("RATIO_SUSPECT"); return none(); }
    // A DR trade from before the underlying moved says nothing about today's premium.
    if (input.dr!.quoteAt && underlying.quoteAt &&
      Date.parse(underlying.quoteAt) - Date.parse(input.dr!.quoteAt) > FAIR_DR_POLICY.alignmentMinutes * 60_000) reasons.add("DR_OLDER_THAN_UNDERLYING");
  }
  const comparable = !["DR_OLDER_THAN_UNDERLYING", "DR_OLD", "UNDERLYING_OLD", "FX_OLD", "TIME_UNKNOWN"].some(r => reasons.has(r as Reason));
  const pct = gap && fixed(gap, 2);
  return { fairThb: fixed(fair, 4), fairThbRaw: truncated(fair), premiumPct: comparable ? pct : null,
    gapFromLastDrPct: comparable ? null : pct, reasons: [...reasons] };
}

/**
 * Three outputs that must not be mixed: `strict` stays null because no certified real-time source is connected;
 * `indicative` uses the latest trade of each leg, whose times differ; `reference` uses the last regular close.
 */
export function fairDr(input: FairDrInput): FairDrResult {
  return { policyVersion: FAIR_DR_POLICY.version, evaluatedAt: input.now,
    strict: { premiumPct: null, reasons: ["PROVIDER_NOT_CERTIFIED"] },
    indicative: evaluate(input, input.underlying, "UNDERLYING_MISSING"),
    reference: evaluate(input, input.underlyingClose, input.underlying ? "MARKET_OPEN" : "UNDERLYING_MISSING") };
}
