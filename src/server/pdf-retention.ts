export type PdfRepresentation = "original" | "redacted_derivative";

/** Retention decisions are pinned to bytes and representation by the operator.
 * Never infer rights or successful redaction by inspecting arbitrary PDF data. */
export function assertPdfRetention(digest: string, representation: PdfRepresentation) {
  const name = representation === "original" ? "IOS_PDF_RETAIN_ORIGINAL_SHA256" : "IOS_PDF_RETAIN_DERIVATIVE_SHA256";
  const allowed = (process.env[name] ?? "").split(",").map(entry => entry.trim());
  if (!allowed.includes(digest)) throw Error("PDF_RETENTION_NOT_AUTHORIZED_FOR_BYTES_AND_REPRESENTATION");
}
