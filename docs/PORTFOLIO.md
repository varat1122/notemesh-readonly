# Investment OS — Portfolio ledger

The canonical portfolio record and its calculations, served at `/api/portfolio`
as an MCP endpoint. Claude, the Portfolio Artifact and ChatGPT are clients of
this one ledger. It places no orders and moves no money.

**Status: disabled by default.** Merging this code changes no behaviour until
the flags below are set. Real holdings need a second flag.

| Variable | Effect |
|---|---|
| `PORTFOLIO_ENABLED=1` | Endpoint and OAuth scopes appear. DEMO portfolios only |
| `PORTFOLIO_REAL_ENABLED=1` | Also allows recording to REAL portfolios |

## Access

| Scope | Allows |
|---|---|
| `portfolio:read` | List, view, performance, raw entries, operation status |
| `portfolio:write` | Prepare and commit entries (with `portfolio:read`) |

Tokens need fresh consent. A JWT must be issued for `/api/portfolio` exactly.
API keys are refused. Vault scopes grant nothing here and portfolio scopes grant
nothing in the vault. Existing grants are not widened.

## Storage

`DATA_DIR/portfolio/portfolio.sqlite`, outside the vault, on the existing volume
and so inside its backups. A restore has not been rehearsed. One table holds an
append-only log per portfolio; triggers refuse updates and deletes. A mistake is
corrected by a `void` entry with a reason plus a new entry, so the original stays
readable. No balance is stored: `src/server/portfolio/engine.ts` derives all.

## Recording

1. `portfolio_prepare` validates entries and returns the before/after view. The
   ledger is unchanged.
2. The owner reviews the preview.
3. `portfolio_commit` takes the operation ID, payload hash and expected revision.
   It fails with `revision_conflict` if anything was recorded in between.
4. The receipt is the proof of a save. If a response is lost, repeat the commit
   or call `portfolio_operation`; both return the first receipt.

A broker event with an `externalId` is recorded once. The same ID with different
content is refused. An identical entry without an ID is only a warning, because
two equal fills can be real.

## Calculation policy

Every result carries its method label. Changing a rule means a new label.

- Amounts are decimal strings, calculated with 40 digits. `null` is unknown and
  spreads: a missing price, FX rate or cash figure makes NAV `null`.
- NAV = securities + settled cash + receivables − payables − liabilities. Buying
  power and line available are never part of NAV.
- A snapshot is the end-of-day state of one account and replaces derived state.
  Entries dated on or before it are not applied again. A disagreement is reported
  as a difference and never turned into trades.
- Trades count from trade date. Settlement moves payable/receivable into cash and
  does not change NAV.
- Cost is weighted average per account, buy fees and taxes included. Realised and
  unrealised P&L are in the instrument currency; base-currency figures translate
  them at the valuation rate, so currency gain is not separated.
- A DR trades in its own currency and is never multiplied by FX. `issuer` and
  `exposureCurrency` carry its economic exposure.
- Exchange rates come from recorded `fx_rate` entries and the price cache, newest
  first; a recorded rate wins on the same day. Cache rates between two non-USD
  currencies go through USD, with both legs from the same day. The view lists each
  rate used with its date and source.
- A price or rate older than 7 days is flagged. A price from before a split is not used.
- TWR links sub-periods at each deposit or withdrawal, taken at end of day, and
  needs a complete, fresh valuation on each of those dates. XIRR is withheld when
  the cash flows change sign more than once. Neither is given across an
  unexplained snapshot difference.
- `legacyNetProfit` is the owner's historical "Market Value + Line Available −
  capital base". It is separate from NAV and P&L. The capital base is fixed. Line
  available is entered as reported, is never filled in from cash, and what it
  contains is not defined in the vault records.

## Not implemented

Virtual sub-portfolios, file import, lot-level cost, DR ratio data, corporate
actions other than splits, benchmark and attribution, risk limits, and a vault
projection.

## Portfolio Artifact

`portfolio-artifact/` holds the source of the owner's page in Claude. It has two
sources, switched by hand: synthetic data calculated in the page with this same
engine, and the server ledger, read and written through the viewer's own
`IOS Portfolio` connector (`/api/portfolio`). The page stores nothing it reads
from the server, records only after a preview and a confirmation, and settles a
lost reply with `portfolio_operation`. After changing `engine.ts`, run
`node portfolio-artifact/build.mjs` and republish.
