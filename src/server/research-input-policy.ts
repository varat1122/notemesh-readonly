/** Operator-configured research intent and a metadata-only reading coverage check.
 * This contract is server data, not note text, a publisher license, or a write grant.
 * It never opens a PDF, verifies its contents, or changes any protected record.
 */
export const PDF_RESEARCH_PROFILE_ENV = "IOS_RESEARCH_PDF_PROFILE";
export const PDF_RESEARCH_COMPONENT_STATES = ["reviewed", "absent", "not_reviewed", "unknown"] as const;
export const PDF_PAGE_REVIEW_STATES = ["reviewed", "not_reviewed", "unknown"] as const;

export function resolveResearchInputPolicy(configuredProfile: string | undefined) {
  const personal = configuredProfile === "personal_noncommercial";
  return {
    schemaVersion: 2,
    policyId: "pdf-research-input",
    origin: "operator_runtime_configuration",
    profileStatus: personal ? "configured" : configuredProfile === undefined ? "unconfigured" : "invalid_configuration",
    ownerDeclaredPurpose: personal ? "personal_noncommercial_research" : "unspecified",
    ownerIntentRecorded: personal,
    samePurposeIntentConfirmation: personal ? "not_repeated_by_default" : "not_recorded",
    reading: {
      target: "all_accessible_permitted_pages",
      components: ["text", "tables", "figures", "footnotes", "assumptions", "disclosures"],
      separateAttribution: ["broker_view", "issuer_statement", "independent_analysis"],
      reportUnreadPagesAndUnresolvedComponents: true,
      generalRedistributionNoticeAloneIsAnalysisHold: false,
      sourceSpecificRestrictionsRemainApplicable: true,
      hostReadingVerified: false,
    },
    storage: {
      separateDerivedResearchFromOriginalBytes: true,
      selection: "Select investment material and minimum attribution before submitting. Keep estimates, vintage, methodology, conflicts, footnotes, page locators and necessary professional attribution.",
      exclude: ["analyst contacts and directories", "licensed recipient identities", "personalized watermarks", "irrelevant administrative data"],
      excludeFromLinksAndMetadata: true,
      unresolved: "Omit the ambiguous identifying detail, retain the permitted investment evidence and describe the gap without repeating private values.",
      deterministicChecksAreNotSemanticVerification: true,
      rawPdfRetention: "separate digest-specific operator approval",
      originalArchiveIsNotPrerequisiteForPermittedAnalysis: true,
      publisherEntitlementIndependentlyVerified: false,
      originalArchiveAuthorizedByThisRecord: false,
      redistributionAuthorizedByThisRecord: false,
    },
    evidenceBoundary: {
      ownerDeclarationIsNotPublisherConsent: true,
      grantsWriteAccess: false,
      overridesSourceRestrictions: false,
      changesVerificationTier: false,
    },
  } as const;
}

type ComponentState = typeof PDF_RESEARCH_COMPONENT_STATES[number];
type PageState = typeof PDF_PAGE_REVIEW_STATES[number];
export type DeclaredPdfReadingPage = {
  page: number;
  pageReview: PageState;
  text: ComponentState;
  tables: ComponentState;
  figures: ComponentState;
  footnotes: ComponentState;
  disclosures: ComponentState;
  assumptions?: ComponentState;
};
const components = ["text", "tables", "figures", "footnotes", "assumptions", "disclosures"] as const;

/** Validates only caller-supplied coverage metadata. No original text or bytes
 * are required. A complete declaration is never proof of reading or OCR.
 */
export function assessDeclaredPdfReadingCoverage(input: {
  pageCount: number;
  readingManifest: DeclaredPdfReadingPage[];
  inspectionMethod: string;
  inspectionDate: string;
}) {
  if (!Number.isInteger(input.pageCount) || input.pageCount < 1 || input.pageCount > 2000)
    throw new Error("PDF_DECLARED_PAGE_COUNT_OUT_OF_RANGE");
  if (!input.inspectionMethod.trim() || input.inspectionMethod.length > 120 ||
      !/^\d{4}-\d{2}-\d{2}$/.test(input.inspectionDate) ||
      Number.isNaN(Date.parse(input.inspectionDate)) ||
      new Date(input.inspectionDate + "T00:00:00Z").toISOString().slice(0, 10) !== input.inspectionDate)
    throw new Error("PDF_DECLARED_INSPECTION_PROVENANCE_REQUIRED");
  if (input.readingManifest.length > input.pageCount)
    throw new Error("PDF_DECLARED_PAGE_COUNT_INCONSISTENT");
  const seen = new Set<number>();
  const unresolved: Array<{ page: number; component: "pageReview" | typeof components[number]; state: string }> = [];
  for (const page of input.readingManifest) {
    if (!Number.isInteger(page.page) || page.page < 1 || page.page > input.pageCount || seen.has(page.page))
      throw new Error("PDF_DECLARED_PAGE_NUMBER_INVALID_OR_DUPLICATE");
    seen.add(page.page);
    if (!PDF_PAGE_REVIEW_STATES.includes(page.pageReview)) throw new Error("PDF_DECLARED_INVALID_PAGE_REVIEW");
    if (page.pageReview !== "reviewed") unresolved.push({page: page.page, component: "pageReview", state: page.pageReview});
    for (const component of components) {
      const state = page[component] ?? "unknown";
      if (!PDF_RESEARCH_COMPONENT_STATES.includes(state)) throw new Error("PDF_DECLARED_INVALID_COMPONENT_STATE");
      if (state !== "reviewed" && state !== "absent") unresolved.push({page: page.page, component, state});
    }
  }
  const missingPages = Array.from({length: input.pageCount}, (_, i) => i + 1).filter(page => !seen.has(page));
  unresolved.sort((a,b) => a.page-b.page || a.component.localeCompare(b.component));
  const complete = missingPages.length === 0 && unresolved.length === 0;
  return {
    coverageMode: "declared_reading_metadata_only",
    status: complete ? "declared_manifest_complete_not_verified" : "coverage_incomplete",
    pageCount: input.pageCount,
    submittedPageCount: seen.size,
    missingPages,
    unresolved,
    declarationComplete: complete,
    originalAttachment: null,
    byteReadbackVerified: false,
    extractionMatchesOriginalVerified: false,
    visualInterpretationVerified: false,
    hostReadingVerified: false,
    publisherVerified: false,
    originalArchiveChecked: false,
    writePerformed: false,
    protectedNotesTouched: false,
  } as const;
}
