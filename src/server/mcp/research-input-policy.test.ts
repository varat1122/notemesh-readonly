import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolveResearchInputPolicy, assessDeclaredPdfReadingCoverage, type DeclaredPdfReadingPage } from "../research-input-policy";

const page = (n: number): DeclaredPdfReadingPage => ({page:n, pageReview:"reviewed", text:"reviewed", tables:"reviewed", figures:"absent", footnotes:"reviewed", assumptions:"reviewed", disclosures:"absent"});
const base = {pageCount:2, inspectionMethod:"synthetic metadata fixture", inspectionDate:"2026-11-29"};

describe("operator research policy", () => {
  it("does not infer intent when unset or invalid and never echoes arbitrary configuration", () => {
    expect(resolveResearchInputPolicy(undefined).profileStatus).toBe("unconfigured");
    const invalid = resolveResearchInputPolicy("untrusted config text");
    expect(invalid.profileStatus).toBe("invalid_configuration");
    expect(JSON.stringify(invalid)).not.toContain("untrusted config text");
    expect(invalid.ownerIntentRecorded).toBe(false);
  });
  it("records intended use but never converts it into publisher clearance or authority", () => {
    const p = resolveResearchInputPolicy("personal_noncommercial");
    expect(p.ownerIntentRecorded).toBe(true);
    expect(p.samePurposeIntentConfirmation).toBe("not_repeated_by_default");
    expect(p.storage.originalArchiveAuthorizedByThisRecord).toBe(false);
    expect(p.evidenceBoundary.overridesSourceRestrictions).toBe(false);
    expect(p.evidenceBoundary.grantsWriteAccess).toBe(false);
    expect(p.reading.hostReadingVerified).toBe(false);
  });
  it("reports explicit missing pages and unresolved visual components without original archive", () => {
    const p = assessDeclaredPdfReadingCoverage({...base,readingManifest:[{...page(1),figures:"unknown"}]});
    expect(p.status).toBe("coverage_incomplete");
    expect(p.missingPages).toEqual([2]);
    expect(p.unresolved).toEqual([{page:1,component:"figures",state:"unknown"}]);
  });
  it("a complete declaration remains unverified", () => {
    const p = assessDeclaredPdfReadingCoverage({...base,readingManifest:[page(1),page(2)]});
    expect(p.status).toBe("declared_manifest_complete_not_verified");
    expect(p.hostReadingVerified).toBe(false);
    expect(p.byteReadbackVerified).toBe(false);
    expect(p.writePerformed).toBe(false);
    expect(p.originalAttachment).toBeNull();
  });
  it("rejects duplicate/out-of-range pages and invalid dates", () => {
    expect(() => assessDeclaredPdfReadingCoverage({...base,readingManifest:[page(1),page(1)]})).toThrow("PDF_DECLARED_PAGE_NUMBER_INVALID_OR_DUPLICATE");
    expect(() => assessDeclaredPdfReadingCoverage({...base,readingManifest:[page(3)]})).toThrow("PDF_DECLARED_PAGE_NUMBER_INVALID_OR_DUPLICATE");
    expect(() => assessDeclaredPdfReadingCoverage({...base,inspectionDate:"2026-02-30",readingManifest:[]})).toThrow("PDF_DECLARED_INSPECTION_PROVENANCE_REQUIRED");
  });
});

let root: string;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "notemesh-research-policy-"));
  vi.stubEnv("DATA_DIR", root);
  vi.stubEnv("IOS_RESEARCH_PDF_PROFILE", "personal_noncommercial");
  vi.resetModules();
});
afterEach(() => {
  fs.rmSync(root,{recursive:true,force:true});
  vi.unstubAllEnvs();
});

describe("existing MCP research endpoints", () => {
  it("returns the runtime policy from the real context tool and supports metadata-only coverage without raw PDF", async () => {
    const {Client} = await import("@modelcontextprotocol/sdk/client/index.js");
    const {InMemoryTransport} = await import("@modelcontextprotocol/sdk/inMemory.js");
    const {createMcpServer} = await import("./server");
    const [ct,st] = InMemoryTransport.createLinkedPair();
    const server = createMcpServer({read:true,write:false,label:"research-policy-test"});
    const client = new Client({name:"research-policy-test",version:"1.0"});
    try {
      await Promise.all([server.connect(st),client.connect(ct)]);
      const context = await client.callTool({name:"investment_context_pack",arguments:{question:"Synthetic broker research context",focus:"broker"}});
      expect(context.isError).not.toBe(true);
      const parsed = JSON.parse((context as {content:Array<{text:string}>}).content[0].text);
      expect(parsed.researchInputPolicy).toEqual(resolveResearchInputPolicy("personal_noncommercial"));
      expect(parsed.status).toBe("retrieval_only_not_verified");
      const writeback = await client.callTool({name:"plan_investment_writeback",arguments:{
        domain:"company",entities:["TEST"],topic:"Synthetic model update",inputFormat:"pdf",
        sourceKind:"broker_research",extractedText:"Forecast USD 2.10. Footnote 1: constant FX.",
      }});
      expect(writeback.isError).not.toBe(true);
      const plan=JSON.parse((writeback as {content:Array<{text:string}>}).content[0].text);
      expect(plan.researchInputPolicy).toEqual(parsed.researchInputPolicy);
      expect(plan.sourceCapture.verifiedOriginalByteSha256).toBeNull();
      const args = {pageCount:2,pages:[],readingManifest:[page(1),page(2)],extractionEngine:base.inspectionMethod,extractionDate:base.inspectionDate,documentLabel:"Synthetic fixture"};
      const coverage = await client.callTool({name:"plan_pdf_extraction_coverage",arguments:args});
      expect(coverage.isError).not.toBe(true);
      const p = JSON.parse((coverage as {content:Array<{text:string}>}).content[0].text);
      expect(p.status).toBe("declared_manifest_complete_not_verified");
      expect(p.byteReadbackVerified).toBe(false);
      expect(p.hostReadingVerified).toBe(false);
      expect(p.writePerformed).toBe(false);
      const {createHash}=await import("node:crypto");
      const {storeUserAttachment}=await import("../user-attachment-vault");
      const bytes=Buffer.from("%PDF-1.7\nSynthetic archive compatibility fixture\n%%EOF");
      const byteDigest=createHash("sha256").update(bytes).digest("hex");
      vi.stubEnv("IOS_PDF_RETAIN_ORIGINAL_SHA256",byteDigest);
      vi.stubEnv("SAFE_EDIT_ENABLED","1");
      vi.stubEnv("SAFE_EDIT_SINGLE_WRITER","1");
      fs.mkdirSync(path.join(root,"vault"),{recursive:true});
      const receipt=storeUserAttachment({base64:bytes.toString("base64"),contentType:"application/pdf"});
      expect(receipt.representation).toBe("original");
      const archived=await client.callTool({name:"plan_pdf_extraction_coverage",arguments:{
        pageCount:1,documentLabel:"Synthetic public issuer",attachmentSha256:byteDigest,
        pages:[{page:1,text:"Selected estimates",tables:"none_reported",figures:"none_reported",footnotes:"extracted"}],
        extractionEngine:base.inspectionMethod,extractionDate:base.inspectionDate,
      }});
      expect(archived.isError).not.toBe(true);
      expect(JSON.parse((archived as {content:Array<{text:string}>}).content[0].text)).toMatchObject({
        status:"manifest_complete_not_content_verified",originalAttachment:{sha256:byteDigest,byteReadbackVerified:true},
        extractionMatchesOriginalVerified:false,
      });
      const mixed = await client.callTool({name:"plan_pdf_extraction_coverage",arguments:{...args,attachmentSha256:"a".repeat(64)}});
      expect(mixed.isError).toBe(true);
      const legacyNoArchive = await client.callTool({name:"plan_pdf_extraction_coverage",arguments:{pageCount:2,pages:[],extractionEngine:base.inspectionMethod,extractionDate:base.inspectionDate,documentLabel:"Synthetic fixture"}});
      expect(legacyNoArchive.isError).toBe(true);
      const noRead = createMcpServer({read:false,write:false,label:"no-read-test"}) as unknown as {_registeredTools:Record<string,unknown>};
      expect(Object.keys(noRead._registeredTools)).not.toContain("investment_context_pack");
      expect(Object.keys(noRead._registeredTools)).not.toContain("plan_pdf_extraction_coverage");
    } finally {
      await client.close().catch(()=>{});
      await server.close().catch(()=>{});
    }
  });
});
