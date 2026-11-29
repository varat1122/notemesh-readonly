import { assertResearchSelection, refuse } from "../../scripts/research-selection.cjs";
export { assertResearchSelection, ResearchSelectionError } from "../../scripts/research-selection.cjs";
import { z } from "zod";

export const exclusionCategories = ["analyst_contact", "licensed_recipient", "personalized_watermark", "administrative"] as const;
export const exclusionRanges = z.array(z.object({
  start: z.number().int().nonnegative(), end: z.number().int().positive(),
  category: z.enum(exclusionCategories),
}).strict()).max(256).describe("Optional classified spans in the submitted source text. Half-open UTF-16 offsets. Prefer supplying already selected investment content.");
export type ExclusionRanges = z.infer<typeof exclusionRanges>;

export function selectText(text: string, ranges: ExclusionRanges | undefined): string {
  if (!ranges?.length) return text;
  let start = 0;
  const pieces: string[] = [];
  const splitsCharacter = (i: number) => /[\uD800-\uDBFF]/.test(text.charAt(i - 1)) && /[\uDC00-\uDFFF]/.test(text.charAt(i));
  for (const span of exclusionRanges.parse(ranges).sort((a, b) => a.start - b.start)) {
    if (span.start < start || span.start >= span.end || span.end > text.length ||
        splitsCharacter(span.start) || splitsCharacter(span.end)) throw Error("INVALID_RESEARCH_SELECTION_RANGE");
    pieces.push(text.slice(start, span.start));
    start = span.end;
  }
  pieces.push(text.slice(start));
  // Adjacent exclusions can also reconnect two originally separate tokens.
  // Ask for a clean extract rather than guessing a separator or a number.
  const surviving = pieces.filter(piece => piece.length > 0);
  for (let i = 1; i < surviving.length; i++) {
    if (/\S$/u.test(surviving[i - 1]) && /^\S/u.test(surviving[i]))
      throw Error("AMBIGUOUS_RESEARCH_SELECTION_BOUNDARY");
  }
  const selected = surviving.join("");
  if (!selected.trim()) throw Error("NO_SELECTED_INVESTMENT_TEXT");
  return selected;
}

/** Catch a classified recipient/watermark repeated in a typed field, title or link.
 * Compare whole classified values and recognizable labelled identifiers in memory. */
export function assertNoExcludedReferences(selected: unknown, source: string, ranges?: ExclusionRanges) {
  if (!ranges?.length) return;
  const strings: string[] = [];
  function collect(value: unknown) {
    if (typeof value === "string") strings.push(value.normalize("NFKC").toLowerCase());
    else if (value && typeof value === "object") Object.values(value).forEach(collect);
  }
  collect(selected);
  for (const span of ranges) {
    const removed = source.slice(span.start, span.end).trim().normalize("NFKC").toLowerCase();
    const candidates = [removed];
    if (span.category === "licensed_recipient" || span.category === "personalized_watermark") {
      for (const line of removed.split(/\r?\n/)) {
        const match = /(?:licensed to|recipient(?: name| id)?|watermark|exclusive use of|authorized user)\s*[:=–-]?\s+([^<>|;]+)/i.exec(line);
        if (match) candidates.push(match[1].trim());
      }
    }
    if (candidates.some(value => value.length >= 3 && strings.some(field => field.includes(value)))) refuse(span.category);
  }
}

export function selectedWriteback<T extends {extractedText: string; excludedRanges?: ExclusionRanges}>(input: T) {
  const {excludedRanges: ranges, ...rest} = input;
  const selected = {...rest, extractedText: selectText(input.extractedText, ranges)};
  assertResearchSelection(selected);
  assertNoExcludedReferences(selected,input.extractedText,ranges);
  return selected;
}

export function isResearchPath(relative: string): boolean {
  return /^(?:00_Inbox\/ChatGPT|10_Knowledge\/(?:Company Research|Industry and Concepts|Macro and Markets))(?:\/|$)/i.test(relative);
}
