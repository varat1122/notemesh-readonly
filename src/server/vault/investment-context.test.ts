import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

let root: string;
let vault: string;
beforeEach(() => {
  root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),"investment-context-")));
  vault=path.join(root,"vault");
  fs.mkdirSync(vault,{recursive:true});
  process.env.DATA_DIR=root;
  process.env.ENCRYPTION_KEY??=Buffer.alloc(32,3).toString("base64");
  vi.resetModules();
});
afterEach(()=>{fs.rmSync(root,{recursive:true,force:true});delete process.env.DATA_DIR;});
async function fixture(){
  const { reindexPath }=await import("./indexer");
  const add=(p:string,raw:string)=>{
    const abs=path.join(vault,p);fs.mkdirSync(path.dirname(abs),{recursive:true});
    fs.writeFileSync(abs,raw);reindexPath(p);
  };
  add("10_Knowledge/Research Methods/Investment OS - Evidence and Update Rules.md",
    "# Evidence and Update Rules\n\nNVDA events must distinguish reported earnings from archived analysis.");
  add("08_Daily_Weekly/Research Indexes/00_Investment_Evolution_Master.md",
    "# Investment Evolution Master\n\nNVDA timeline history and valuation methodology.");
  add("01_Companies/NVDA.md","# NVDA\n\nNVDA business description and Data Center infrastructure.");
  add("05_Thesis/NVDA - Current Thesis.md",
    "---\nverification: not_reverified\nstatus: draft_from_archived_evidence\n---\n# NVDA Thesis\n\nNVDA draft risks and catalysts, not owner endorsed.");
  add("05_Thesis/NVDA - Evidence Register.md",
    "---\nverification: not_reverified\n---\n# Evidence Register\n\nNVDA prior claims; " +
    Array.from({length:24},(_,i)=>"Source claim chronology "+i+".").join("\n") +
    "\n## ข้อขัดแย้งที่ต้องอ่านร่วมกัน\nCustomer monetization not independently verified; GPU competitors and margin pressure.");
  add("08_Daily_Weekly/Research Indexes/Company Evolution - NVDA.md",
    "# NVDA Evolution\n\nNVDA earnings event and margin progression.");
  add("08_Daily_Weekly/Research Indexes/Primary Evidence - NVDA FY27Q2.md",
    "---\nverification: verified_against_primary\nevent_date: 2026-08-26\npublished_at: 2026-08-26\n---\n# NVDA Earnings\n\nNVDA FY27Q2 company revenue, not analyst consensus.");
  add("02_Industries_Themes/AI Infrastructure.md",
    "# AI Infrastructure\n\nNVDA GPU industry demand and capacity tradeoffs.");
  for(let n=0;n<12;n++)add("07_Sources/ChatGPT/Entries/Archive-"+n+".md",
    "# Chat quote NVDA\n\nNVDA revenue rumor duplicate NVDA rumors.");
  const {buildInvestmentContextPack}=await import("./investment-context");
  return buildInvestmentContextPack;
}
async function addExtra(p:string,raw:string){
  const abs=path.join(vault,p);
  fs.mkdirSync(path.dirname(abs),{recursive:true});
  fs.writeFileSync(abs,raw);
  const {reindexPath}=await import("./indexer");
  reindexPath(p);
}
describe("investment context retrieval",()=>{
  it("reads issuer, draft thesis, evidence, industry and company timeline before archive duplicates",async()=>{
    const build=await fixture();
    const p=build({question:"NVDA earnings and GPU capacity risk",issuers:["NVDA"],focus:"earnings",maxNotes:11,maxChars:12000});
    const paths=p.items.map(x=>x.path);
    expect(p.status).toBe("retrieval_only_not_verified");
    expect(paths).toContain("05_Thesis/NVDA - Current Thesis.md");
    expect(paths).toContain("05_Thesis/NVDA - Evidence Register.md");
    expect(paths).toContain("08_Daily_Weekly/Research Indexes/Primary Evidence - NVDA FY27Q2.md");
    expect(paths).toContain("08_Daily_Weekly/Research Indexes/Company Evolution - NVDA.md");
    expect(paths.filter(x=>x.startsWith("07_Sources/ChatGPT/"))).toHaveLength(0);
    expect(p.items.find(x=>x.role==="thesis")?.declaredVerification).toBe("not_reverified");
    expect(p.items.find(x=>x.role==="thesis")?.schemaCompatibility.role).toBe("thesis");
    expect(p.items.find(x=>x.role==="thesis")?.schemaCompatibility.canAutoUpdateThesis).toBe(false);
    expect(p.items.find(x=>x.role==="source")?.schemaCompatibility.declaredVerification).toBe("verified_against_primary");
  });
  it("returns counter-evidence passage with its own source line pointer, not just a flattering lead excerpt",async()=>{
    const build=await fixture();
    const p=build({question:"NVDA earnings",issuers:["NVDA"],maxNotes:11,maxChars:12000});
    const evidence=p.items.find(x=>x.role==="evidence_register");
    expect(evidence).toBeDefined();
    expect(evidence?.counterEvidenceExcerptIncluded).toBe(true);
    expect(evidence?.excerpt).toContain("Counter-evidence / risk section: source lines");
    expect(evidence?.excerpt).toContain("Customer monetization not independently verified");
  });
  it("stays within requested excerpt and note caps even when many archives match",async()=>{
    const build=await fixture();
    const p=build({question:"NVDA GPU",issuers:["NVDA"],maxNotes:5,maxChars:4500});
    expect(p.selected).toBeLessThanOrEqual(5);
    expect(p.excerptChars).toBeLessThanOrEqual(4500);
    expect(p.omitted.length).toBeGreaterThan(0);
  });
  it("marks absent required roles rather than silently inventing thesis or sources",async()=>{
    const build=await fixture();
    const p=build({question:"ZZZZ company earnings",issuers:["ZZZZ"],maxNotes:10});
    expect(p.incomplete.some(x=>x.includes("ZZZZ"))).toBe(true);
    expect(p.incomplete.some(x=>x.includes("No Current Thesis"))).toBe(true);
  });
  it("never promotes an archived verification flag to independently verified facts",async()=>{
    const build=await fixture();
    const p=build({question:"NVDA earnings",issuers:["NVDA"]});
    expect(p.warnings.join(" ")).toContain("not");
    expect(p.items.find(x=>x.role==="thesis")?.declaredVerification).toBe("not_reverified");
    expect(p.items.find(x=>x.role==="source")?.declaredVerification).toBe("verified_against_primary");
  });
  it("distinguishes issuer JPM from broker JPM and rejects another issuer's timeline",async()=>{
    const build=await fixture();
    await addExtra("08_Daily_Weekly/Research Indexes/Company Evolution - AAPL.md",
      "# AAPL evolution\nJPM broker research on consumer devices, not JPMorgan bank earnings.");
    await addExtra("10_Knowledge/Industry and Concepts/JPM Hardware Model.md",
      "# JPM Hardware Model\nJPM technology research on optical networking and cloud hardware.");
    await addExtra("10_Knowledge/Company Research/JPM - Bank Credit Losses.md",
      "# JPM bank credit risk\nJPMorgan banking, bank lending credit losses and earnings.");
    await addExtra("10_Knowledge/Company Research/ASML - JPM Q3 Preview.md",
      "# ASML semiconductor estimates\nJPM research Q3 preview on ASML chip equipment; not JPM bank results.");
    const p=build({question:"JPM banking loan growth and credit losses",
      issuers:["JPM"],industry:"banking",focus:"earnings",maxNotes:12});
    const paths=p.items.map(x=>x.path);
    expect(paths).toContain("10_Knowledge/Company Research/JPM - Bank Credit Losses.md");
    expect(paths).not.toContain("08_Daily_Weekly/Research Indexes/Company Evolution - AAPL.md");
    expect(paths).not.toContain("10_Knowledge/Industry and Concepts/JPM Hardware Model.md");
    expect(paths).not.toContain("10_Knowledge/Company Research/ASML - JPM Q3 Preview.md");
    expect(p.incomplete).toContain("No Current Thesis selected; owner-endorsed thesis is unknown.");
  });
  it("anchors a country macro query and does not request a company Current Thesis",async()=>{
    const build=await fixture();
    await addExtra("10_Knowledge/Macro and Markets/2026-10 - Vietnam GDP.md",
      "# Vietnam GDP macro growth\nVietnam policy, GDP and central bank liquidity.");
    await addExtra("10_Knowledge/Macro and Markets/2026-10 - US CMBS.md",
      "# US CMBS macro\nUnited States property debt and GDP liquidity.");
    await addExtra("01_Companies/NVO.md",
      "# NVO company\nHealthcare developments and incidental Vietnam mention.");
    const p=build({question:"Vietnam GDP economic growth and central bank liquidity",
      industry:"Vietnam macro and markets",focus:"macro",maxNotes:12});
    const paths=p.items.map(x=>x.path);
    expect(paths).toContain("10_Knowledge/Macro and Markets/2026-10 - Vietnam GDP.md");
    expect(paths).not.toContain("10_Knowledge/Macro and Markets/2026-10 - US CMBS.md");
    expect(paths).not.toContain("01_Companies/NVO.md");
    expect(p.incomplete.some(x=>x.includes("Current Thesis")||x.includes("Evidence Register"))).toBe(false);
  });
  it("excludes incidental country mentions in Japan and US-Russia headlines and surfaces missing macro primary-source evidence",async()=>{
    const build=await fixture();
    await addExtra("10_Knowledge/Macro and Markets/2026-10-04 - Japan BOJ forecast.md",
      "# Japan monetary outlook\nJapan interest-rate forecast; Vietnam is mentioned once in a broader ASEAN note.");
    await addExtra("10_Knowledge/Macro and Markets/2026-10-04 - US-Russia oil deal.md",
      "# US Russia crude\nTrade pact news; Vietnam is incidental, not the main economic topic.");
    await addExtra("10_Knowledge/Macro and Markets/2026-10-03 - Vietnam GDP Q3.md",
      "# Vietnam GDP third quarter\nHistorical Vietnam macro commentary, without an original official primary source URL.");
    const p=build({question:"Vietnam GDP third quarter economic growth and bank liquidity",
      industry:"Vietnam macro and markets",focus:"macro",maxNotes:10});
    const paths=p.items.map(x=>x.path);
    expect(paths).toContain("10_Knowledge/Macro and Markets/2026-10-03 - Vietnam GDP Q3.md");
    expect(paths).not.toContain("10_Knowledge/Macro and Markets/2026-10-04 - Japan BOJ forecast.md");
    expect(paths).not.toContain("10_Knowledge/Macro and Markets/2026-10-04 - US-Russia oil deal.md");
    expect(p.incomplete.some(x=>x.includes("primary macro/statistical"))).toBe(true);
  });
  it("recognizes a country-scoped original primary statistical note without claiming its figures were reverified",async()=>{
    const build=await fixture();
    await addExtra("10_Knowledge/Macro and Markets/2026-10-07 - Vietnam official GDP 2026Q3.md",
      `---
domain: macro
country: Vietnam
source_type: primary
source_url: https://www.nso.gov.vn/official-gdp
verification: not_reverified
published_at: 2026-10-07
---
# Vietnam original GDP quarterly statistics
Official-file source candidate (no verified numeric facts in this synthetic test).`);
    await addExtra("10_Knowledge/Macro and Markets/2026-10-08 - Vietnam GDP Bot recap.md",
      "# Vietnam GDP commentary\nVietnam GDP growth Q3 2026 official release repost commentary without source verification.");
    const p=build({question:"Vietnam GDP 2026Q3 official release",industry:"Vietnam macro and markets",focus:"macro",maxNotes:10});
    expect(p.items.some(x=>x.path==="10_Knowledge/Macro and Markets/2026-10-07 - Vietnam official GDP 2026Q3.md")).toBe(true);
    const paths=p.items.map(x=>x.path);
    expect(paths.indexOf("10_Knowledge/Macro and Markets/2026-10-07 - Vietnam official GDP 2026Q3.md"))
      .toBeLessThan(paths.indexOf("10_Knowledge/Macro and Markets/2026-10-08 - Vietnam GDP Bot recap.md"));
    expect(p.incomplete.some(x=>x.includes("primary macro/statistical"))).toBe(false);
    expect(p.status).toBe("retrieval_only_not_verified");
    expect(p.items.find(x=>x.path.includes("official GDP"))?.declaredVerification).toBe("not_reverified");
  });
  it("rejects absent research question",async()=>{
    const build=await fixture();
    expect(()=>build({question:"  "})).toThrow(/Question/);
  });
});


describe("legacy Company Index routing across both retained Vault locations", () => {
  it("retrieves a canonical older history index and never falsely reports it missing", async () => {
    const build=await fixture();
    const legacy="10_Knowledge/Indexes/Company - NVDA.md";
    await addExtra(legacy,"# Company - NVDA\\n\\nArchived historical NVIDIA source-linked events; not new issuer verification.");
    const p=build({question:"NVDA historical investment research", issuers:["NVDA"], maxNotes:16});
    expect(p.items.map(x=>x.path)).toContain(legacy);
    expect(p.incomplete.some(x=>x.includes("No legacy Company Index found for NVDA"))).toBe(false);
    expect(p.incomplete).not.toContain("08_Daily_Weekly/Research Indexes/Company - NVDA.md");
    // Old navigation must not be mistaken for independently verified primary evidence.
    expect(p.items.find(x=>x.path===legacy)?.role).toBe("research");
    expect(p.items.find(x=>x.path===legacy)?.schemaCompatibility.canAutoUpdateThesis).toBe(false);
  });
  it("preserves discoverability of both indexes if both coexist without bulk moving history", async () => {
    const build=await fixture();
    const newer="08_Daily_Weekly/Research Indexes/Company - NVDA.md";
    const older="10_Knowledge/Indexes/Company - NVDA.md";
    await addExtra(newer,"# Newer navigational view NVDA\\nExisting source note links.");
    await addExtra(older,"# Older navigational view NVDA\\nHistorical chat event links.");
    const p=build({question:"NVDA historic company events", issuers:["NVDA"],maxNotes:16});
    expect(p.items.map(x=>x.path)).toContain(newer);
    expect(p.items.map(x=>x.path)).toContain(older);
    expect(p.incomplete.some(x=>x.includes("No legacy Company Index"))).toBe(false);
  });
});


describe("old event retrieval for safe new-input reconciliation", () => {
  it("prefers the original CRWD × CLEAR archived analysis over generic CRWD recaps", async () => {
    const build=await fixture();
    await addExtra("01_Companies/CRWD.md", "# CRWD\nCrowdStrike enterprise cybersecurity.");
    const eventPath="10_Knowledge/Company Research/2026-08-31 - CrowdStrike × CLEAR - Stock160726-190.md";
    await addExtra(eventPath, [
      "---", "type: knowledge_note", "company: [CRWD]", "verification: not_reverified",
      "source_records:", "  - 07_Sources/ChatGPT/Entries/Stock 160726/Stock 160726 - 0190.md",
      "---", "# CrowdStrike × CLEAR biometric identity partnership",
      "CRWD x CLEAR archived user conversation, not issuer verified."
    ].join("\n"));
    await addExtra("10_Knowledge/Company Research/CRWD - Generic software recap.md",
      "# CRWD software overview\nHistoric CRWD AI security growth overview; no CLEAR partnership.");
    await addExtra("10_Knowledge/Company Research/ASML - CLEAR wafer process.md",
      "# ASML CLEAR wafer process\nASML source unrelated to CRWD security.");
    const p=build({
      question:"CRWD CrowdStrike CLEAR biometric identity partnership Stock160726 190",
      issuers:["CRWD"],maxNotes:14,maxChars:14000
    });
    const paths=p.items.map(x=>x.path);
    expect(paths).toContain(eventPath);
    expect(paths).not.toContain("10_Knowledge/Company Research/ASML - CLEAR wafer process.md");
    const event=p.items.find(x=>x.path===eventPath);
    expect(event?.declaredVerification).toBe("not_reverified");
    expect(event?.schemaCompatibility.canAutoUpdateThesis).toBe(false);
  });
});


describe("multi-issuer archived research matching", () => {
  it("retains a jointly tagged INTC/CRWD archived security event for the CRWD question", async () => {
    const build=await fixture();
    const target="10_Knowledge/Company Research/2026-09-02 - INTC × CRWD security.md";
    await addExtra(target, [
      "---", "company: [INTC, CRWD]", "verification: not_reverified", "---",
      "# Intel INTC and CRWD security",
      "CRWD silicon and cloud security discussion from archived chat, not issuer verified."
    ].join("\n"));
    const p=build({question:"CRWD INTC silicon security historical event",issuers:["CRWD"],maxNotes:14});
    expect(p.items.map(x=>x.path)).toContain(target);
    expect(p.items.find(x=>x.path===target)?.declaredVerification).toBe("not_reverified");
  });
});


describe("bounded canonical Timeline → Industry retrieval",()=>{
  it("selects the exact linked existing Industry even when issuer question lacks sector terms",async()=>{
    const build=await fixture();
    await addExtra("08_Daily_Weekly/Research Indexes/Company Evolution - NVDA.md",
      "# NVDA Evolution\nNVDA earnings\n[[02_Industries_Themes/AI Infrastructure|AI Infrastructure]]");
    const pack=build({question:"NVDA company cash conversion and valuation risk",issuers:["NVDA"],maxNotes:12,maxChars:16000});
    expect(pack.items.map(x=>x.path)).toContain("02_Industries_Themes/AI Infrastructure.md");
    expect(pack.items.find(x=>x.path==="02_Industries_Themes/AI Infrastructure.md")?.role).toBe("industry");
    expect(pack.incomplete.some(x=>x.includes("No industry/TAM"))).toBe(false);
  });
  it("ignores incidental co-mention and a nonexistent/noncanonical Industry link",async()=>{
    const build=await fixture();
    await addExtra("02_Industries_Themes/Unrelated Banking.md",
      "# Unrelated Banking\nLegacy banking note also says NVDA but is not linked from NVIDIA's Timeline.");
    await addExtra("08_Daily_Weekly/Research Indexes/Company Evolution - NVDA.md",
      "# NVDA\n[[02_Industries_Themes/AI Infrastructure]]\n[[02_Industries_Themes/Nonexistent Concept]]");
    const pack=build({question:"NVDA operating cash generation",issuers:["NVDA"],maxNotes:12,maxChars:16000});
    expect(pack.items.map(x=>x.path)).toContain("02_Industries_Themes/AI Infrastructure.md");
    expect(pack.items.map(x=>x.path)).not.toContain("02_Industries_Themes/Unrelated Banking.md");
    expect(pack.items.map(x=>x.path)).not.toContain("02_Industries_Themes/Nonexistent Concept.md");
  });
  it("honors caller's explicitly supplied different industry scope over inherited Timeline link",async()=>{
    const build=await fixture();
    await addExtra("08_Daily_Weekly/Research Indexes/Company Evolution - NVDA.md",
      "# NVDA Evolution\n[[02_Industries_Themes/AI Infrastructure]]");
    await addExtra("02_Industries_Themes/Optical.md","# Optical research\nNo direct NVIDIA AI infrastructure connection asserted.");
    const pack=build({question:"NVDA optical packaging supply",issuers:["NVDA"],industry:"Optical",maxNotes:12,maxChars:16000});
    expect(pack.items.map(x=>x.path)).not.toContain("02_Industries_Themes/AI Infrastructure.md");
  });
});


// KME targeted remediation (IOS-ORCH-RI-001). Minimal sanitized fixtures that
// mirror the observed MU/BE/AMD/AMZN omissions: canonical Source/Review shapes
// follow the canonical writeback renderer; no private corpus is used. The
// enhanced read-only mode is opt-in; internal planners keep legacy selection.
describe("KME targeted remediation (enhanced read-only context pack)",()=>{
  const ENH={coverage:"enhanced"} as const;
  const Y=(o:Record<string,unknown>)=>["---",...Object.entries(o).map(([k,v])=>`${k}: ${JSON.stringify(v)}`),"---"].join("\n");
  const intake=(id:string)=>`00_Inbox/ChatGPT/Investment Intake - ${id}.md`;
  const reviewAt=(t:string,id:string)=>`10_Knowledge/Company Research/Investment Review - ${t} - ${id}.md`;
  const source=(id:string,text:string[])=>[Y({type:"investment_source_intake",source_type:"user_supplied",
    verification:"not_reverified",status:"user_input_not_publisher_verified",intake_id:id,source_url:null,
    event_date:null,published_at:null}),"",`# Attributed User Source — ${id}`,"",`Source token: InvestmentIntake${id.slice(3)}`,"",
    "## Selected user-supplied investment text (original language)","","~~~text",...text,"~~~","","## Evidence boundary","",
    "The submitted text and attribution are preserved, but issuer/broker authenticity and claim truth were not independently verified by this receipt.",""].join("\n");
  const review=(t:string,id:string,o:{event?:string|null;analysis:string[];counter?:string[];links?:string[];sourcePath?:string;hubs?:string[]})=>[
    Y({type:"investment_research_review",source_type:"chatgpt_analysis",verification:"not_reverified",
      status:"analyst_review_not_user_endorsed",intake_id:id,event_date:o.event??null,published_at:null,review_scope:"company",
      company_hubs:o.hubs??[`01_Companies/${t}.md`],original_source_path:o.sourcePath??intake(id)}),"",
    `# Investment Review — ${t} — ${id}`,"",`Source token: InvestmentIntake${id.slice(3)}`,"","## Source provenance","",
    `- Selected source record: [[${(o.sourcePath??intake(id)).replace(/\.md$/,"")}]]`,
    "- Original publication/source authentication: not verified by this workflow",
    `- Event date: ${o.event??"unknown"}; publication date: unknown`,"",
    "## Research analysis (AI interpretation; not approved Thesis)","",...o.analysis,"",
    ...(o.counter?["## Counter-evidence / ความเสี่ยง","",...o.counter,""]:[]),
    "## Canonical knowledge links","",...(o.links??[`01_Companies/${t}`]).map(l=>`- [[${l}]]`),"",
    "## Ingestion safety","","- Linked companies are not independent new events or verified customer/supplier relationships.",""].join("\n");
  // Long navigation pages: realistic index/master notes that consume budget.
  const navigation=(title:string,t:string,words:string,n=14)=>[`# ${title}`,"",...Array.from({length:n},(_,i)=>
    `- 2026-${String(1+i%9).padStart(2,"0")}-1${i%9} [[10_Knowledge/Company Research/Pointer ${t} ${i}]] ${t} ${words} historical navigation pointer ${i}; see linked note for content, not evidence itself.`)].join("\n");
  async function kmeVault(){
    const {reindexPath}=await import("./indexer");
    const add=(p:string,raw:string)=>{const abs=path.join(vault,p);fs.mkdirSync(path.dirname(abs),{recursive:true});fs.writeFileSync(abs,raw);reindexPath(p);};
    add("10_Knowledge/Research Methods/Investment OS - Evidence and Update Rules.md",
      navigation("Evidence and Update Rules","rules","source chronology trust duplicate family",10));
    add("08_Daily_Weekly/Research Indexes/00_Investment_Evolution_Master.md",
      navigation("Investment Evolution Master","master","company timeline valuation methodology",14));
    const {buildInvestmentContextPack}=await import("./investment-context");
    return {add,build:buildInvestmentContextPack};
  }
  const issuerNavigation=(add:(p:string,r:string)=>void,t:string,words:string)=>{
    add(`01_Companies/${t}.md`,navigation(t,t,words,12));
    add(`08_Daily_Weekly/Research Indexes/Company Evolution - ${t}.md`,navigation(`${t} Evolution`,t,words,12));
    add(`08_Daily_Weekly/Research Indexes/Company - ${t}.md`,navigation(`Company - ${t}`,t,words,16));
    add(`10_Knowledge/Indexes/Company - ${t}.md`,navigation(`Company - ${t} (older)`,t,words,16));
  };
  const pointers=(p:{incomplete:string[]})=>p.incomplete.join("\n");

  it("BE: a new issuer canonical Review is not displaced by navigation; its Source is selected or an actionable pointer",async()=>{
    const {add,build}=await kmeVault();
    const words="Bloom Energy SpaceX fuel cell permit GW order backlog";
    issuerNavigation(add,"BE",words);
    add("08_Daily_Weekly/Research Indexes/Primary Evidence - BE FY26Q3 2026-11-06.md",[Y({verification:"verified_against_primary",
      event_date:"2026-11-06",published_at:"2026-11-06"}),"# BE FY26Q3 results","","| Metric | Value |","|---|---|","| Revenue | $0.52bn |",
      "| Product backlog | not disclosed |","",navigation("Related","BE",words,6)].join("\n"));
    add("10_Knowledge/Company Research/2026-08-15 - BE - SpaceX permit chatter.md",[Y({company:["BE"],verification:"not_reverified"}),
      "# Old BE SpaceX permit chatter","","Historic social chatter about BE SpaceX permit, no primary record."].join("\n"));
    const id="IN-91F61BA7362DE321";
    add(intake(id),source(id,["Repost: SpaceX filed a proposed 4.3 GW fuel cell permit naming Bloom Energy (BE) at a data center site."]));
    add(reviewAt("BE",id),review("BE",id,{event:"2026-12-01",
      analysis:["BE Bloom Energy SpaceX 4.3 GW fuel cell permit: material if converted to orders; permit size implies large potential GW backlog.",
        "Order conversion timing, pricing and margin are unknown; Source is a user social repost, not a primary permit record."],
      counter:["A proposed permit is not a firm order: no signed contract, delivery schedule or revenue recognition is evidenced."]}));
    const p=build({question:"BE Bloom Energy SpaceX 4.3 GW fuel cell proposed permit versus firm order backlog",issuers:["BE"],maxNotes:8,maxChars:12000},ENH);
    const paths=p.items.map(x=>x.path);
    expect(paths).toContain(reviewAt("BE",id));
    expect(paths.includes(intake(id))||pointers(p).includes(intake(id))).toBe(true);
    const r=p.items.find(x=>x.path===reviewAt("BE",id))!;
    expect(r.excerpt).toContain("not a firm order");
    expect(r.counterEvidenceExcerptIncluded).toBe(true);
    expect(r.declaredVerification).toBe("not_reverified");
    expect(r.score).toBeLessThan(110);
    expect(p.selected).toBeLessThanOrEqual(8);
    expect(p.excerptChars).toBeLessThanOrEqual(12000);
    expect(p.items.filter(x=>x.role==="research"&&x.path.startsWith("10_Knowledge/Company Research/")).every(x=>/BE/.test(x.path))).toBe(true);
  },60_000);

  it("AMD: a source-only intake is discoverable without a Review, an explicit industry hint keeps exact-issuer history, nothing is promoted",async()=>{
    const {add,build}=await kmeVault();
    issuerNavigation(add,"AMD","data center GPU revenue guidance");
    add("02_Industries_Themes/AI Infrastructure.md","# AI Infrastructure\n\nAI accelerator demand and AMD NVDA GPU capacity.");
    add("08_Daily_Weekly/Research Indexes/Primary Evidence - AMD Q2 2026 SEC10Q.md",[Y({verification:"verified_against_primary",
      event_date:"2026-08-05",published_at:"2026-08-05"}),"# AMD Q2 2026 10-Q","","| Metric | Value |","|---|---|","| Revenue | $8.9bn |","| OCF | $1.6bn |"].join("\n"));
    const q2="10_Knowledge/Company Research/2026-08-06 - AMD - Q2 cash conversion and FCF.md";
    add(q2,[Y({company:["AMD"],verification:"not_reverified"}),"# AMD Q2 cash conversion",
      "","AMD Q2 2026 operating cash flow, free cash flow and working capital; guidance revenue growth discussed."].join("\n"));
    const q3="IN-4769C4CCBA852F4C";
    add(intake(q3),source(q3,Array.from({length:40},(_,i)=>i%4===0?
      "AMD Q3 2026 reconstructed corpus: data center revenue growth, MI GPU ramp and server CPU share; guidance for 2027 revenue growth above 80%.":
      `Line ${i}: AMD Q3 2026 data center commentary and guidance detail ${i}.`)));
    const nvda="IN-AAAAAAAAAAAAAAAA";
    add(intake(nvda),source(nvda,["NVDA Q3 data center GPU guidance; AMD and other GPU competitors mentioned only in passing for 2027 revenue growth."]));
    add(reviewAt("NVDA",nvda),review("NVDA",nvda,{analysis:["NVDA GPU data center guidance; AMD competition is a co-mention, not AMD evidence."]}));
    const question="AMD Q3 2026 data center GPU revenue guidance 2027 growth server CPU";
    const req={question,issuers:["AMD"],industry:"AI Infrastructure",focus:"earnings" as const,maxNotes:10,maxChars:14000};
    const p=build(req,ENH);
    const paths=p.items.map(x=>x.path);
    expect(paths).toContain(q2);
    expect(paths).not.toContain(intake(q3));
    expect(pointers(p)).toContain(intake(q3));
    expect(pointers(p)).toMatch(/issuer attribution not established/i);
    expect(paths).not.toContain(reviewAt("NVDA",nvda));
    expect(paths).not.toContain(intake(nvda));
    expect(pointers(p)).not.toContain(intake(nvda));
    // Once an AMD canonical Review links that historical Source, lineage attributes it.
    const cf="IN-CF53DB5F533F3497";
    await addExtra(intake(cf),source(cf,["UBS conference: AMD CFO reiterated >80% company revenue growth for 2027 and server doubling."]));
    await addExtra(reviewAt("AMD",cf),review("AMD",cf,{event:"2026-12-01",
      analysis:["AMD conference commentary confirms prior Q3 guidance; confirmation, not a new guidance increase."],
      links:["01_Companies/AMD",intake(q3).replace(/\.md$/,"")]}));
    const linked=build(req,ENH);
    const item=linked.items.find(x=>x.path===intake(q3));
    expect(item).toBeDefined();
    expect(item?.role).toBe("research");
    expect(item?.declaredVerification).toBe("not_reverified");
    expect(item?.declaredEventDate).toBeNull();
    expect(item?.declaredPublishedAt).toBeNull();
    expect(item?.schemaCompatibility.canAutoUpdateThesis).toBe(false);
    expect(linked.items.map(x=>x.path)).toContain(reviewAt("AMD",cf));
  },60_000);

  it("AMZN: the material canonical baseline Review is selected beside the stale Q2 primary record with declared chronology only",async()=>{
    const {add,build}=await kmeVault();
    issuerNavigation(add,"AMZN","AWS Ergo Trainium capacity inference cash conversion");
    add("03_Concepts/Custom ASIC.md","# Custom ASIC\n\nAMZN Trainium custom silicon for AWS inference; concept hub.");
    const q2="08_Daily_Weekly/Research Indexes/Primary Evidence - AMZN Q2 2026-07-31.md";
    add(q2,[Y({verification:"verified_against_primary",event_date:"2026-07-30",published_at:"2026-07-30"}),"# AMZN Q2 2026",
      "","| Metric | Value |","|---|---|","| AWS revenue | $40.1bn |","| TTM FCF | -$7.604bn |"].join("\n"));
    const base="IN-1B7D17A3D292D805",cap="IN-9E57B6E1B635FDFE";
    add(intake(base),source(base,["AMZN 2 Nov: AWS capacity commitments and Trainium inference ramp; cash conversion pressure from CapEx."]));
    add(reviewAt("AMZN",base),review("AMZN",base,{event:"2026-11-02",
      analysis:["AMZN AWS capacity baseline: Trainium inference capacity and Ergo-style model monetization depend on utilization.",
        "AWS revenue growth and segment margin support the capacity plan; paid conversion is unproven."],
      counter:["Cash conversion risk: consolidated TTM FCF turned negative as CapEx rose; incremental ROIC is unproven."],
      links:["01_Companies/AMZN","03_Concepts/Custom ASIC"]}));
    add(intake(cap),source(cap,["Attributed: AMZN capacity commitments for AWS inference clusters."]));
    add(reviewAt("AMZN",cap),review("AMZN",cap,{analysis:["AMZN AWS capacity commitments are attributed, not issuer verified."]}));
    const p=build({question:"AMZN Ergo AWS Trainium inference capacity monetization cash conversion",issuers:["AMZN"],maxNotes:7,maxChars:12000},ENH);
    const paths=p.items.map(x=>x.path);
    expect(paths).toContain(reviewAt("AMZN",base));
    expect(paths).toContain(q2);
    const r=p.items.find(x=>x.path===reviewAt("AMZN",base))!;
    expect(r.declaredEventDate).toBe("2026-11-02");
    expect(p.items.find(x=>x.path===q2)?.declaredEventDate).toBe("2026-07-30");
    expect(r.excerpt).toMatch(/Cash conversion risk/);
    expect(r.counterEvidenceExcerptIncluded).toBe(true);
    expect(paths.includes(intake(base))||pointers(p).includes(intake(base))).toBe(true);
    expect(JSON.stringify(p)).not.toMatch(/\blatest\b/i);
  },60_000);

  it("MU: substantive numeric passage beats a link-only tail, legacy same-submission pair counts once, empty counter heading is not complete",async()=>{
    const {add,build}=await kmeVault();
    issuerNavigation(add,"MU","HBM DRAM NAND pricing supply capacity contracts");
    const primary="08_Daily_Weekly/Research Indexes/Primary Evidence - MU FY26Q4 2026-09-30.md";
    add(primary,[Y({type:"primary_evidence",company:"MU",verification:"verified_against_primary",event_date:"2026-09-30",
      published_at:"2026-09-30",period_end:"2026-09-03",received_at:"2026-10-17",source_sha256:null,dedup:"source_verified_dedup_pending"}),
      "# MU FY26Q4 primary evidence","","## Source-backed claims","",
      "| Claim | Value | Basis |","|---|---|---|","| Revenue | $54.229bn | GAAP |","| Gross margin | 86.8% | GAAP |",
      "| Net income | $37.70bn | GAAP |","| Operating cash flow | $43.97bn | GAAP |","| Net capital expenditures | $10.77bn | reported |",
      "| FY27Q1 revenue guidance | $61.5bn ± $1.5bn | guidance |","","## Verification scope","","Six selected fields checked against the issuer release.",
      "","## Price-in","","Price-in unassessed; no valuation conclusion.","","## Related links","",
      "- [[01_Companies/MU]] Micron MU history thesis HBM DRAM NAND pricing supply capacity contracts",
      "- [[05_Thesis/Research Maps/Memory - Supply to Cash Flow]] Micron MU demand HBM DRAM NAND pricing supply capacity contracts margins earnings cash flow CapEx ROIC",
      "- [[08_Daily_Weekly/Research Indexes/Company Evolution - MU]] Micron MU guidance versus actual counter-evidence corrections risks"].join("\n"));
    const g11="00_Inbox/ChatGPT/2026-10-25-2a9f33da693d52bdb923";
    const legacy=(n:string,role:string)=>[Y({type:"investment_review",source_type:"chatgpt_analysis",
      verification:"imported_analysis_not_reverified",event_key:"MU|G11_NAND_TECHNOLOGY_ROADMAP|2026-10-21|MICRON_TECH_WEBINAR",
      event_date:"2026-10-21",submission_sha256:"2a9f33da693d52bdb9233366481c418c0f9dac38e70f381a1dd201d462e54472"}),
      `# ${n} G11 NAND roadmap (${role})`,"","Micron G11 NAND targets >400 layers, ~2x areal density vs G9, up to 1.5x NAND-interface I/O and volume ramp 2H CY2027; targets, not shipments.",
      "Supply response from technology migration adds NAND bit supply before new fabs."].join("\n");
    add(`${g11}/N01.md`,legacy("N01","source intake"));
    add(`${g11}/N02.md`,legacy("N02","review"));
    const a="IN-32DA15B9A49C0B89",b="IN-BEB9518EA4759BB9";
    add(intake(b),source(b,["BofA-attributed: MU management says customers despec memory content due to shortage."]));
    add(reviewAt("MU",b),review("MU",b,{analysis:["MU BofA-attributed shortage framing; SCA and repurchase authorization context."],
      counter:["Alternative explanation: despeccing may reflect workload optimization or budget limits, not only shortage."]}));
    add(intake(a),source(a,["BofA-attributed MU management paraphrase; confirmation of prior shortage framing."]));
    add(reviewAt("MU",a),[review("MU",a,{analysis:["MU shortage-driven despeccing; partial thesis; confirmation of [[00_Inbox/ChatGPT/Investment Intake - IN-BEB9518EA4759BB9]], not independent."]})
      .replace("## Canonical knowledge links","## Counter-evidence\n\n## Canonical knowledge links")].join("\n"));
    const question="Micron Technology (MU): reconstruct historical business and investment thesis changes across fiscal quarters FY26 Q2/Q3/Q4 and latest stored evidence, demand HBM DRAM NAND pricing supply constraints capacity and contracts, revenue conversion margins earnings cash flow CapEx ROIC, guidance versus actual, counter-evidence corrections and risks.";
    const p=build({question,issuers:["MU"],industry:"Memory",focus:"thesis",maxNotes:12,maxChars:18000},ENH);
    const prim=p.items.find(x=>x.path===primary);
    expect(prim).toBeDefined();
    expect(prim!.excerpt).toContain("54.229");
    expect(prim!.excerpt).toContain("43.97");
    expect(prim!.excerpt).not.toMatch(/^---|verification: /m);
    const g=p.items.filter(x=>x.path.startsWith(g11+"/"));
    expect(g).toHaveLength(1);
    expect(g[0].declaredVerification).toBe("imported_analysis_not_reverified");
    expect([pointers(p),p.warnings.join("\n")].join("\n")).toMatch(/same (?:submission|source) family/i);
    const ra=p.items.find(x=>x.path===reviewAt("MU",a));
    if(ra){expect(ra.counterEvidenceExcerptIncluded).toBe(false);expect(pointers(p)).toContain(reviewAt("MU",a));}
    for(const it of p.items)if(it.counterEvidenceExcerptIncluded)
      expect(it.excerpt).toMatch(/(?:counter|ความเสี่ยง|risk)[^\n]*\n(?:\[[^\n]*\]\n)?(?:\s*\n)*[^\s#[][^\n]{8,}/i);
    expect(p.selected).toBeLessThanOrEqual(12);
    expect(p.excerptChars).toBeLessThanOrEqual(18000);
  },60_000);

  it("negative: mismatched or unknown intake links are reported, never attributed; read failure is not a bounded omission",async()=>{
    const {add,build}=await kmeVault();
    issuerNavigation(add,"BE","fuel cell permit");
    const r1="IN-BBBBBBBBBBBBBBBB",other="IN-CCCCCCCCCCCCCCCC";
    add(intake(other),source(other,["Unrelated intake text about BE fuel cell permit supply."]));
    add(reviewAt("BE",r1),review("BE",r1,{sourcePath:intake(other),analysis:["BE fuel cell permit review with a mismatched Source link."]}));
    const r2="IN-DDDDDDDDDDDDDDDD";
    add(reviewAt("BE",r2),review("BE",r2,{analysis:["BE fuel cell permit review whose Source is not indexed."]}));
    const r3="IN-EEEEEEEEEEEEEEEE";
    add(reviewAt("BE",r3),review("BE",r3,{analysis:["BE fuel cell permit review that vanished after indexing."]}));
    fs.rmSync(path.join(vault,reviewAt("BE",r3)));
    const p=build({question:"BE fuel cell permit review",issuers:["BE"],maxNotes:12,maxChars:16000},ENH);
    const text=pointers(p);
    expect(p.items.map(x=>x.path)).not.toContain(intake(other));
    expect(text).toMatch(/intake link mismatch/i);
    expect(text).toContain(intake(r2));
    expect(text).toMatch(/read failed/i);
    expect(text).toContain(reviewAt("BE",r3));
    expect(p.omitted).not.toContain(reviewAt("BE",r3));
  },60_000);

  it("negative: a clipped counter-evidence body is never flagged as included and the full note is pointed to",async()=>{
    const {add,build}=await kmeVault();
    issuerNavigation(add,"BE","fuel cell permit");
    const id="IN-FFFFFFFFFFFFFFFF";
    add(intake(id),source(id,["BE fuel cell permit repost."]));
    add(reviewAt("BE",id),review("BE",id,{analysis:Array.from({length:12},(_,i)=>`BE fuel cell permit analysis paragraph ${i} `+"detail ".repeat(25)),
      counter:["BE permit risk: "+"conversion uncertainty ".repeat(150)]}));
    const p=build({question:"BE fuel cell permit",issuers:["BE"],maxNotes:5,maxChars:4500},ENH);
    const r=p.items.find(x=>x.path===reviewAt("BE",id));
    expect(r).toBeDefined();
    expect(r!.counterEvidenceExcerptIncluded).toBe(false);
    expect(r!.truncated).toBe(true);
    expect(pointers(p)).toContain(reviewAt("BE",id));
    expect(p.excerptChars).toBeLessThanOrEqual(4500);
  },60_000);

  it("canonical Review outside saturated FTS windows is still discovered, and window saturation and omissions are disclosed",async()=>{
    const {add,build}=await kmeVault();
    issuerNavigation(add,"BE","fuel cell permit");
    for(let i=0;i<31;i++)add(`10_Knowledge/Company Research/2026-07-${String(1+i%28).padStart(2,"0")} - BE fuel cell permit note ${i}.md`,
      [Y({company:["BE"]}),`# BE fuel cell permit ${i}`,"","BE fuel cell permit SpaceX order note."].join("\n"));
    const id="IN-91F61BA7362DE321";
    add(intake(id),source(id,["SpaceX proposed fuel cell permit naming BE."]));
    add(reviewAt("BE",id),review("BE",id,{event:"2026-12-01",analysis:[...Array.from({length:30},(_,i)=>`Context paragraph ${i} about markets and power demand.`),
      "BE SpaceX fuel cell permit is a proposal; order conversion unproven."]}));
    const q={question:"BE SpaceX fuel cell permit order",issuers:["BE"],maxNotes:10,maxChars:12000};
    const p=build(q,ENH);
    expect(p.items.map(x=>x.path)).toContain(reviewAt("BE",id));
    expect(pointers(p)).toMatch(/search window saturated/i);
    expect(p.omitted.length).toBeLessThanOrEqual(15);
    expect(pointers(p)).toMatch(/candidates were omitted by note\/character\/quota bounds/i);
  },60_000);

  // Residual (Main Join 83da340): the actual legacy G11 notes declare no issuer
  // (no company/ticker/entity/event_key), are linked only from their own
  // Submission.md, and fall outside a crowded ticker window. Shape mirrored,
  // no real data copied.
  const g11Folder="00_Inbox/ChatGPT/2026-10-25-2a9f33da693d52bdb923";
  const addRealShapeG11=(add:(p:string,r:string)=>void)=>{
    const note=(n:string,role:string)=>[Y({type:"investment_review",status:"imported_analysis_not_reverified",
      source_type:"chatgpt_analysis",source_chat:"Micro251026",source_url:"https://example.invalid/webinar",
      event_date:"2026-10-21",submitted_at:"2026-10-25T08:32:00.532Z",submission_id:"2a9f33da693d52bdb9233366481c418c0f9dac38e70f381a1dd201d462e54472"}),
      `# ${n} G11 NAND roadmap (${role})`,"",...Array.from({length:8},(_,i)=>`Context line ${i} on memory roadmaps and wafer bonding economics.`),
      "Micron G11 NAND roadmap targets >400 layers, ~2x areal density vs G9 and a volume ramp in 2H CY2027; targets, not shipments.",
      "Technology migration can add NAND bit supply before new fabs (one mention of MU)."].join("\n");
    add(`${g11Folder}/N01.md`,note("N01","source"));
    add(`${g11Folder}/N02.md`,note("N02","review"));
    add(`${g11Folder}/Submission.md`,["# Submission 2a9f33da","",`- [[${g11Folder}/N01]]`,`- [[${g11Folder}/N02]]`,"","Micron G11 webinar submission bundle."].join("\n"));
  };
  const familyPointers=(p:{incomplete:string[]},folder:string)=>p.incomplete.filter(x=>x.includes(folder+"/"));

  it("residual: legacy Inbox family without issuer metadata is a bounded related pointer, not selected evidence, beyond a crowded ticker window",async()=>{
    const {add,build}=await kmeVault();
    issuerNavigation(add,"MU","HBM DRAM NAND pricing supply capacity contracts");
    for(let i=0;i<105;i++)add(`07_Sources/ChatGPT/Entries/MU crowd ${i}.md`,`# MU ${i}\n\nMU MU memory chatter ${i}.`);
    addRealShapeG11(add);
    // Another issuer's declared legacy note and an unrelated legacy folder never become pointers.
    add("00_Inbox/ChatGPT/2026-10-24-0000aaaa1111bbbb2222/N01.md",[Y({type:"investment_review",company:["SNDK"]}),
      "# SNDK NAND","","Micron and SanDisk NAND roadmap comparison; SNDK is the declared subject."].join("\n"));
    add("00_Inbox/ChatGPT/2026-10-23-3333cccc4444dddd5555/N01.md",[Y({type:"investment_review"}),
      "# Unrelated","","Weather and logistics note without issuer or memory terms."].join("\n"));
    const question="Micron Technology (MU): reconstruct historical business and investment thesis changes across fiscal quarters FY26 Q2/Q3/Q4 and latest stored evidence, demand HBM DRAM NAND pricing supply constraints capacity and contracts, revenue conversion margins earnings cash flow CapEx ROIC, guidance versus actual, counter-evidence corrections and risks.";
    const p=build({question,issuers:["MU"],industry:"Memory",focus:"thesis",maxNotes:12,maxChars:18000},ENH);
    expect(p.items.some(x=>x.path.startsWith(g11Folder+"/"))).toBe(false);
    const fam=familyPointers(p,g11Folder);
    expect(fam).toHaveLength(1);
    expect(fam[0]).toMatch(/attribution not established/i);
    expect(fam[0]).toMatch(/one origin, not independent/i);
    expect(fam[0]).toContain("N01.md");
    expect(fam[0]).toContain("N02.md");
    expect(pointers(p)).not.toContain("2026-10-24-0000aaaa1111bbbb2222");
    expect(pointers(p)).not.toContain("2026-10-23-3333cccc4444dddd5555");
    expect(pointers(p)).toMatch(/search window saturated[^\n]*\bMU\b/i);
    expect(p.selected).toBeLessThanOrEqual(12);
    expect(p.excerptChars).toBeLessThanOrEqual(18000);
  },60_000);

  it("residual: a verified hub alias finds the related legacy family when the question names only the ticker",async()=>{
    const {add,build}=await kmeVault();
    add("01_Companies/MU.md",[Y({aliases:["Micron Technology"]}),"# MU","","Memory company hub."].join("\n"));
    addRealShapeG11(add);
    const p=build({question:"MU NAND roadmap layers and bit supply response",issuers:["MU"],maxNotes:10,maxChars:12000},ENH);
    expect(p.items.some(x=>x.path.startsWith(g11Folder+"/"))).toBe(false);
    expect(familyPointers(p,g11Folder)).toHaveLength(1);
    const none=build({question:"NVDA NAND roadmap layers",issuers:["NVDA"],maxNotes:10,maxChars:12000},ENH);
    expect(familyPointers(none,g11Folder)).toHaveLength(0);
  },60_000);

  it("residual: generic issuer-note links and indexed/physical drift never assert issuer identity",async()=>{
    const {add,build}=await kmeVault();
    const unrelated="00_Inbox/ChatGPT/2026-11-01-aaaa0000bbbb1111cccc/N01.md";
    add(unrelated,[Y({type:"investment_review"}),"# Grid note","","Fuel cell grid interconnect queue commentary without a declared issuer."].join("\n"));
    add("01_Companies/BE.md",["# BE","","Bloom Energy hub.",`- see also [[${unrelated.replace(/\.md$/,"")}]]`].join("\n"));
    add("08_Daily_Weekly/Research Indexes/Company Evolution - BE.md","# BE Evolution\n\nBE fuel cell timeline.");
    const id="IN-1111111111111111";
    add(intake(id),source(id,["BE fuel cell permit repost for drift test."]));
    add(reviewAt("BE",id),review("BE",id,{analysis:["BE fuel cell permit review; drift test."]}));
    const legacyDeclared="00_Inbox/ChatGPT/2026-11-02-dddd2222eeee3333ffff/N01.md";
    add(legacyDeclared,[Y({type:"investment_review",company:["BE"]}),"# BE legacy","","BE fuel cell permit legacy analysis."].join("\n"));
    // Physical bytes change after indexing (no reindex): lineage must be re-read, not assumed.
    fs.writeFileSync(path.join(vault,intake(id)),source("IN-9999999999999999",["BE fuel cell permit repost, rewritten."]));
    fs.writeFileSync(path.join(vault,legacyDeclared),[Y({type:"investment_review"}),"# BE legacy","","BE fuel cell permit legacy analysis, issuer field removed."].join("\n"));
    const p=build({question:"BE fuel cell permit grid interconnect",issuers:["BE"],maxNotes:16,maxChars:18000},ENH);
    const paths=p.items.map(x=>x.path);
    expect(paths).toContain(reviewAt("BE",id));
    expect(paths).not.toContain(unrelated);
    expect(paths).not.toContain(intake(id));
    expect(paths).not.toContain(legacyDeclared);
    const text=pointers(p);
    expect(text).toMatch(new RegExp("link type unverified[^\\n]*"+unrelated.replace(/[.*+?^${}()|[\]\\]/g,"\\$&")));
    expect(text).toMatch(new RegExp("Attribution readback HOLD[^\\n]*"+intake(id).replace(/[.*+?^${}()|[\]\\]/g,"\\$&")));
    expect(text).toMatch(new RegExp("Attribution readback HOLD[^\\n]*"+legacyDeclared.replace(/[.*+?^${}()|[\]\\]/g,"\\$&")));
  },60_000);

  // Independent review findings on 6f5ed9a (P1 + three P2).
  const escapeRe=(x:string)=>x.replace(/[.*+?^${}()|[\]\\]/g,"\\$&");
  it("review P1: lineage is re-read from the CURRENT linking Review; vanished, unlinked or conflicting Reviews never vouch for a Source",async()=>{
    const {add,build}=await kmeVault();
    issuerNavigation(add,"AMD","data center guidance");
    const q3="IN-4769C4CCBA852F4C",cf="IN-CF53DB5F533F3497";
    add(intake(q3),source(q3,["AMD Q3 2026 data center guidance reconstructed corpus."]));
    add(intake(cf),source(cf,["AMD conference reiterated guidance."]));
    const linking={event:"2026-12-01",analysis:["AMD data center guidance confirmation review."],links:["01_Companies/AMD",intake(q3).replace(/\.md$/,"")]};
    add(reviewAt("AMD",cf),review("AMD",cf,linking));
    const gone="IN-2222222222222222";
    add(intake(gone),source(gone,["AMD data center guidance repost whose Review later vanished."]));
    add(reviewAt("AMD",gone),review("AMD",gone,{analysis:["AMD data center guidance review that will be deleted."]}));
    const wrong="IN-3333333333333333";
    add(intake(wrong),source(wrong,["NVDA data center guidance repost mentioning AMD."]));
    add(reviewAt("AMD",wrong),review("AMD",wrong,{hubs:["01_Companies/NVDA.md"],analysis:["AMD-named file whose declared hub is NVDA; data center guidance."]}));
    // After indexing: the linking Review keeps identical metadata but drops the
    // historical link; another Review vanishes. Index and Sources are unchanged.
    fs.writeFileSync(path.join(vault,reviewAt("AMD",cf)),review("AMD",cf,{...linking,links:["01_Companies/AMD"]}));
    fs.rmSync(path.join(vault,reviewAt("AMD",gone)));
    const p=build({question:"AMD Q3 2026 data center guidance review",issuers:["AMD"],maxNotes:16,maxChars:18000},ENH);
    const paths=p.items.map(x=>x.path),text=pointers(p);
    expect(paths).toContain(reviewAt("AMD",cf));
    for(const x of [intake(q3),intake(gone),reviewAt("AMD",wrong),intake(wrong)])expect(paths).not.toContain(x);
    expect(text).toMatch(new RegExp("Attribution readback HOLD \\(linking Review [^\\n]*no longer links this Source[^\\n]*"+escapeRe(intake(q3))));
    expect(text).toMatch(new RegExp("Attribution readback HOLD \\(linking Review [^\\n]*"+escapeRe(intake(gone))));
    expect(text).toMatch(new RegExp("declares a different issuer than its filename subject AMD: "+escapeRe(reviewAt("AMD",wrong))));
    for(const line of p.incomplete.filter(x=>/Linked Source|Indexed issuer evidence|Further indexed issuer evidence/.test(x)))
      for(const x of [intake(q3),intake(gone),reviewAt("AMD",wrong),intake(wrong)])expect(line).not.toContain(x);
  },60_000);

  it("review P2: late residual search and term-scoring failures are reported, distinct from no matches",async()=>{
    const {add,build}=await kmeVault();
    addRealShapeG11(add);
    const {db}=await import("../db");
    const proto=Object.getPrototypeOf(db()) as {prepare:(sql:string)=>unknown};
    const original=proto.prepare;
    proto.prepare=function(this:unknown,sql:string){
      if(/ORDER BY rank LIMIT|notes\.path IN \(/.test(sql))throw new Error("injected FTS failure");
      return original.call(this,sql);
    };
    let p:ReturnType<typeof build>;
    try{
      p=build({question:"Micron Technology (MU): NAND roadmap layers bit supply response capacity pricing contracts margins cash flow guidance risks",
        issuers:["MU"],maxNotes:10,maxChars:12000},ENH);
    }finally{proto.prepare=original;}
    const text=pointers(p);
    expect(text).toMatch(/Related legacy Inbox search failed for MU \(operational failure, not a search with no matches\)/);
    expect(text).toMatch(/Search failed on terms:[^\n]*relevance/);
    expect(text).toMatch(/Ordinary lexical discovery searched only the first 10 question terms[^\n]*up to 24 material terms/);
    // The failed name/topic search contributes nothing; a family pointer may
    // still come from the (successful) ticker window, and must say so.
    for(const line of familyPointers(p,g11Folder))expect(line).toMatch(/: ticker term lexical match only/);
  },60_000);

  it("review P2: a family pointer never lists a member, or its date, that declares another issuer",async()=>{
    const {add,build}=await kmeVault();
    addRealShapeG11(add);
    add(`${g11Folder}/N03.md`,[Y({type:"investment_review",company:["SNDK"],event_date:"2026-09-01"}),
      "# SNDK NAND note","","Micron and SanDisk NAND roadmap comparison; SNDK is the declared subject."].join("\n"));
    const p=build({question:"Micron Technology (MU): NAND roadmap layers and bit supply response",issuers:["MU"],maxNotes:10,maxChars:12000},ENH);
    const fam=familyPointers(p,g11Folder);
    expect(fam).toHaveLength(1);
    expect(fam[0]).toContain("N01.md");
    expect(fam[0]).not.toContain("N03.md");
    expect(fam[0]).not.toContain("2026-09-01");
    expect(fam[0]).toMatch(/1 member\(s\) declaring another issuer excluded/);
    expect(p.items.some(x=>x.path.startsWith(g11Folder+"/"))).toBe(false);
  },60_000);

  it("review P2: a link-only risk section never sets counterEvidenceExcerptIncluded",async()=>{
    const {add,build}=await kmeVault();
    issuerNavigation(add,"BE","fuel cell permit");
    const id="IN-4444444444444444";
    add(intake(id),source(id,["BE fuel cell permit repost."]));
    add(reviewAt("BE",id),review("BE",id,{analysis:["BE fuel cell permit analysis with a pointer-only risk section."],
      counter:["- [[10_Knowledge/Company Research/BE bear case]]","https://example.invalid/bear-case"]}));
    const p=build({question:"BE fuel cell permit risk",issuers:["BE"],maxNotes:10,maxChars:12000},ENH);
    const r=p.items.find(x=>x.path===reviewAt("BE",id));
    expect(r).toBeDefined();
    expect(r!.excerpt).toContain("BE bear case");
    expect(r!.counterEvidenceExcerptIncluded).toBe(false);
    expect(pointers(p)).toMatch(new RegExp("contains only links[^\\n]*"+escapeRe(reviewAt("BE",id))));
  },60_000);

  // Final residuals on af3e0dc: P1 (link proof; every canonical Review route) and P2-c (reference links).
  it("residual P1: only a live wiki link resolving to exactly this Source proves lineage; code, escaped, commented or ambiguous links hold",async()=>{
    const {add,build}=await kmeVault();
    const id="IN-5555555555555555",[live,code,esc,cmt,amb]=["01","02","03","04","05"].map(n=>`IN-55555555555555${n}`);
    add(intake(id),source(id,["AMD MI400 rack guidance repost."]));
    for(const s of [live,code,esc,cmt,amb])add(intake(s),source(s,[`AMD MI400 rack guidance earlier repost ${s}.`]));
    add(`00_Inbox/ChatGPT/Repost archive/Investment Intake - ${amb}.md`,"# Copy\n\nArchived copy with the same file name.");
    const stem=(s:string)=>intake(s).replace(/\.md$/,"");
    const linking={event:"2026-12-01",analysis:["AMD MI400 rack guidance review citing earlier reposts."],
      links:["01_Companies/AMD",stem(live),stem(code),stem(esc),stem(cmt),`Investment Intake - ${amb}`]};
    add(reviewAt("AMD",id),review("AMD",id,linking));
    // After indexing, same metadata: three historical links survive only as
    // syntax examples (inline code, escaped, HTML comment); the index is stale.
    fs.writeFileSync(path.join(vault,reviewAt("AMD",id)),review("AMD",id,{...linking,
      links:["01_Companies/AMD",stem(live),`Investment Intake - ${amb}`],
      analysis:[...linking.analysis,"Syntax example: `[["+stem(code)+"]]`",`Escaped example: \\[[${stem(esc)}]]`,`<!-- [[${stem(cmt)}]] -->`]}));
    const p=build({question:"AMD MI400 rack guidance review",issuers:["AMD"],maxNotes:16,maxChars:18000},ENH);
    const paths=p.items.map(x=>x.path),text=pointers(p);
    expect(paths).toContain(reviewAt("AMD",id));
    expect(paths).toContain(intake(live));
    for(const s of [code,esc,cmt,amb]){
      expect(paths).not.toContain(intake(s));
      expect(text).toMatch(new RegExp("Attribution readback HOLD \\(linking Review [^\\n]*no longer links this Source[^\\n]*"+escapeRe(intake(s))));
    }
  },60_000);

  it("residual P1: a canonical Review beyond the bounded discovery set enters through lexical search only with a consistent current subject",async()=>{
    const {add,build}=await kmeVault();
    // Non-canonical notes under the Review prefix fill the bounded discovery window.
    for(let i=0;i<24;i++)add(`10_Knowledge/Company Research/Investment Review - AMD - A${String(i).padStart(2,"0")}.md`,`# Filler ${i}\n\nUnrelated placeholder note ${i}.`);
    const [ok,conflict,drift]=["IN-7777777777777771","IN-7777777777777772","IN-7777777777777773"];
    add(reviewAt("AMD",ok),review("AMD",ok,{analysis:["AMD chiplet packaging yield ramp; substrate capacity, consistent review."]}));
    add(reviewAt("AMD",conflict),review("AMD",conflict,{hubs:["01_Companies/NVDA.md"],analysis:["AMD-named file whose declared hub is NVDA; chiplet packaging yield ramp."]}));
    const later={analysis:["AMD chiplet packaging yield ramp; review later re-pointed."]};
    add(reviewAt("AMD",drift),review("AMD",drift,later));
    fs.writeFileSync(path.join(vault,reviewAt("AMD",drift)),review("AMD",drift,{...later,hubs:["01_Companies/NVDA.md"]}));
    const p=build({question:"AMD chiplet packaging yield ramp",issuers:["AMD"],maxNotes:16,maxChars:18000},ENH);
    const paths=p.items.map(x=>x.path),text=pointers(p);
    expect(text).toMatch(/Issuer canonical Review discovery reached its bound \(24\) for AMD/);
    expect(paths).toContain(reviewAt("AMD",ok));
    expect(paths).not.toContain(reviewAt("AMD",conflict));
    expect(paths).not.toContain(reviewAt("AMD",drift));
    expect(text).toMatch(new RegExp("declares a different issuer than its filename subject AMD: "+escapeRe(reviewAt("AMD",conflict))));
    expect(text).toMatch(new RegExp("Attribution readback HOLD [^\\n]*"+escapeRe(reviewAt("AMD",drift))));
  },60_000);

  it("remaining P1: declared metadata never routes a canonical Review named for another issuer into the requested issuer scope",async()=>{
    const {add,build}=await kmeVault();
    const [own,other]=["IN-8888888888888881","IN-8888888888888882"];
    add(reviewAt("AMD",own),review("AMD",own,{analysis:["AMD Helios rack interconnect roadmap; consistent AMD review."]}));
    // Filename subject NVDA; indexed metadata names AMD (company and hub).
    add(reviewAt("NVDA",other),review("NVDA",other,{hubs:["01_Companies/AMD.md"],
      analysis:["AMD Helios rack interconnect roadmap versus NVDA NVLink; AMD Helios rack interconnect detail."]}).replace("---\n","---\ncompany: \"AMD\"\n"));
    const p=build({question:"AMD Helios rack interconnect roadmap",issuers:["AMD"],maxNotes:16,maxChars:18000},ENH);
    const paths=p.items.map(x=>x.path);
    expect(paths).toContain(reviewAt("AMD",own));
    expect(paths).not.toContain(reviewAt("NVDA",other));
    expect(pointers(p)).toMatch(new RegExp("filename subject NVDA is outside the requested issuers[^\\n]*"+escapeRe(reviewAt("NVDA",other))));
  },60_000);

  it("residual P2-c: reference-style links and definitions are link-only; substantive risk text beside a reference link still counts",async()=>{
    const {add,build}=await kmeVault();
    const [refOnly,real]=["IN-6666666666666661","IN-6666666666666662"];
    const refNote=review("BE",refOnly,{analysis:["BE fuel cell permit analysis; its risk section holds reference links only."],
      counter:["- [Bear case][risk-note]","- [Downside memo][]","- [risk-note]","","[risk-note]: 10_Knowledge/Company Research/BE bear case.md","[downside memo]: https://example.invalid/memo \"Downside memo\""]});
    add(reviewAt("BE",refOnly),refNote);
    add(reviewAt("BE",real),review("BE",real,{analysis:["BE fuel cell permit analysis with a substantive risk section."],
      counter:["- Permit delays could push 40% of 2027 deployments into 2028; see [Bear case][risk-note].","","[risk-note]: 10_Knowledge/Company Research/BE bear case.md"]}));
    const p=build({question:"BE fuel cell permit risk",issuers:["BE"],maxNotes:10,maxChars:12000},ENH);
    const a=p.items.find(x=>x.path===reviewAt("BE",refOnly)),b=p.items.find(x=>x.path===reviewAt("BE",real));
    expect(a).toBeDefined();expect(b).toBeDefined();
    expect(a!.excerpt).toContain("[Bear case][risk-note]");
    expect(a!.counterEvidenceExcerptIncluded).toBe(false);
    const heading=refNote.split("\n").indexOf("## Counter-evidence / ความเสี่ยง")+1;
    expect(pointers(p)).toContain(`contains only links, no substantive text (coverage incomplete; follow the linked notes): ${reviewAt("BE",refOnly)} (source line ${heading})`);
    expect(b!.counterEvidenceExcerptIncluded).toBe(true);
    expect(b!.excerpt).toContain("Permit delays could push 40% of 2027 deployments into 2028");
  },60_000);

  it("enhanced mode keeps macro country isolation and draft trust labels",async()=>{
    const build=await fixture();
    await addExtra("10_Knowledge/Macro and Markets/2026-10 - Vietnam GDP.md","# Vietnam GDP macro growth\nVietnam policy, GDP and central bank liquidity.");
    await addExtra("10_Knowledge/Macro and Markets/2026-10 - US CMBS.md","# US CMBS macro\nUnited States property debt and GDP liquidity.");
    await addExtra("01_Companies/NVO.md","# NVO company\nHealthcare developments and incidental Vietnam mention.");
    const m=(build as any)({question:"Vietnam GDP economic growth and central bank liquidity",industry:"Vietnam macro and markets",focus:"macro",maxNotes:12},ENH);
    const paths=m.items.map((x:{path:string})=>x.path);
    expect(paths).toContain("10_Knowledge/Macro and Markets/2026-10 - Vietnam GDP.md");
    expect(paths).not.toContain("10_Knowledge/Macro and Markets/2026-10 - US CMBS.md");
    expect(paths).not.toContain("01_Companies/NVO.md");
    const n=(build as any)({question:"NVDA earnings",issuers:["NVDA"]},ENH);
    expect(n.items.find((x:{role:string})=>x.role==="thesis")?.declaredVerification).toBe("not_reverified");
    expect(n.items.find((x:{role:string})=>x.role==="thesis")?.schemaCompatibility.canAutoUpdateThesis).toBe(false);
    expect(n.status).toBe("retrieval_only_not_verified");
  },60_000);
});
