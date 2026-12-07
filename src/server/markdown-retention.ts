/** Operator admission for exact received derived Markdown, never a publisher license. */
export function assertMarkdownRetention(digest: string) {
  const entries = (process.env.IOS_MD_RETAIN_DERIVED_SHA256 ?? "").split(",").map(x => x.trim());
  if (!/^[a-f0-9]{64}$/.test(digest) || entries.some(x => !/^[a-f0-9]{64}$/.test(x)) ||
      !entries.includes(digest)) throw Error("MD_RETENTION_NOT_AUTHORIZED_FOR_EXACT_DERIVED_BYTES");
}

export function legacyMarkdownDigest(digest:string) {
  try { assertMarkdownRetention(digest); return true; }
  catch { return false; }
}
