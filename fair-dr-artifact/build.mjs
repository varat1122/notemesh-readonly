// node fair-dr-artifact/build.mjs <registry.csv> <observedAt ISO time> <source> [DR symbol...]
// Writes, beside this file (all ignored by Git):
//   fair-dr.js     the server's calculation with its types removed, so the page and the server run the same code
//   registry.json  the DR list for the page
//   registry.key   the value of the server variable FAIR_DR_REGISTRY_KEY for this list
//   snapshot.json  quotes for the named DRs, requested from the provider now; skipped when none are named
// Also replaces src/server/market-prices/dr-registry.data.ts, the same list encrypted with that key. Commit it.
// CSV columns: symbol,issuer,underlying,underlyingName,providerSymbol,currency,drUnits,underlyingUnits
import fs from "node:fs";
import { randomBytes } from "node:crypto";
import ts from "typescript";
const [csv, observedAt, source, ...symbols] = process.argv.slice(2);
const out = (name, text) => fs.writeFileSync(new URL(name, import.meta.url), text);
const { outputText } = ts.transpileModule(fs.readFileSync(new URL("../src/server/market-prices/fair-dr.ts", import.meta.url), "utf8"),
  { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } });
out("fair-dr.js", outputText);
const [header, ...lines] = fs.readFileSync(csv, "utf8").trim().split(/\r?\n/);
if (header !== "symbol,issuer,underlying,underlyingName,providerSymbol,currency,drUnits,underlyingUnits" || lines.some(l => l.includes('"') || l.split(",").length !== 8))
  throw new Error("Unexpected CSV columns. Values must not contain commas or quotes.");
const registry = JSON.stringify({ source, observedAt, drs: lines.map(l => l.split(",")) });
const { sealDrRegistry } = await import("../src/server/market-prices/dr-registry-seal.ts");
const key = randomBytes(32).toString("hex");
out("../src/server/market-prices/dr-registry.data.ts", `// Written by fair-dr-artifact/build.mjs. Encrypted; see dr-registry.ts.\nexport const SEALED_DR_REGISTRY = "${sealDrRegistry(registry, key)}";\n`);
process.env.FAIR_DR_REGISTRY_KEY = key;
const { fairDrQuotes } = await import("../src/server/market-prices/quotes.ts");
const { drRegistry } = await import("../src/server/market-prices/dr-registry.ts");
console.log(`${drRegistry().drs.length} DRs read back from the encrypted list`);
out("registry.json", registry);
out("registry.key", key);
if (symbols.length) {
  const snapshot = await fairDrQuotes(symbols);
  out("snapshot.json", JSON.stringify(snapshot));
  for (const r of snapshot.results) console.log(r.symbol, JSON.stringify(r.error ?? { ...r.errors, ...r.fair.indicative }));
}
