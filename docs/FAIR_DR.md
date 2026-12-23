# Fair DR

Values a Thai depositary receipt (DR) from its underlying share: `underlying price x THB per local unit x underlying units / DR units`.

| Part | Where |
|---|---|
| Arithmetic and eligibility (pure, exact fractions) | `src/server/market-prices/fair-dr.ts` |
| DR list and conversion ratios | `dr-registry.data.ts` (encrypted), read by `dr-registry.ts` with `FAIR_DR_REGISTRY_KEY` |
| On-demand quotes | `quotes.ts` |
| MCP tools `search_dr`, `get_fair_dr` | `src/server/mcp/price-tools.ts` |
| Web page (a Claude artifact) | `fair-dr-artifact/` |

The tools appear only when `MARKET_PRICES_ENABLED=1` and `FAIR_DR_REGISTRY_KEY` are both set. They need the existing `vault:read` scope and write nothing: daily history stays in the price cache ([Daily market prices](MARKET_PRICES.md)), and a quote fetched here is never stored.

## Three outputs that must not be mixed

- `indicative`: the latest trade of each leg, including the underlying's pre-market and after-hours. The legs have different times.
- `reference`: the underlying's last regular close. Null while its market is open.
- `strict`: always null. A certified real-time source with a known licence would be needed.

`premiumPct` is given only when the DR traded at or after the underlying quote (20 minutes' allowance for different provider delays) and no leg is old. Otherwise the same distance is in `gapFromLastDrPct`, because a DR price from before the underlying moved is not a premium. `reasons` says why a number is missing or qualified. The limits are in `FAIR_DR_POLICY`; change its version when they change.

A gap above 40% returns no numbers and `RATIO_SUSPECT`. This is what a share split with an old ratio looks like. Smaller ratio changes are not detected.

A holding is always valued with the observed DR price, never with its fair value.

## Conversion ratios

This repository is public and the list comes from a private workbook, so the list is committed encrypted (AES-256-GCM) and only the server has the key. Build both from a CSV with the columns named in `fair-dr-artifact/build.mjs`:

```sh
node fair-dr-artifact/build.mjs registry.csv 2026-01-31T03:00:00Z "where the ratios were read"
```

This replaces `dr-registry.data.ts` and writes its new key to the ignored `fair-dr-artifact/registry.key`. Set `FAIR_DR_REGISTRY_KEY` to that key without redeploying, then merge the new file: a list and key that do not belong together return `invalid_dr_registry`.

`observedAt` is when the ratios were read, not when they took effect. Keep each dated CSV: it is the ratio history. THB per local unit is always derived from `USDTHB` and `USD<local>`.

## Provider

Quotes come from the same unofficial Yahoo chart channel as the daily cache, for personal use. At most 10 DRs a call, three requests at a time, one-minute reuse. After HTTP 401, 403 or 429 the server asks for nothing more for an hour.
