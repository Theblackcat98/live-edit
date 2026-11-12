import { splitLines } from './doc'
import { findSection, indexSections } from './sections'

/**
 * The V2 Stage 3 fuzzy anchor resolver.
 *
 * The 1.7B worker quotes note text as `find_text`, and small models drift —
 * a bullet char flips, whitespace reflows, a letter drops. resolveAnchor maps
 * that quote back onto an absolute 1-based line span inside the requested
 * section using a strict 4-tier cascade, cheapest and most trustworthy first:
 *
 *   1. exact substring of the section's raw text, unique;
 *   2. whitespace/bullet-normalized substring, unique;
 *   3. ellipsis span — `prefix ... suffix` matches the unique normalized span
 *      starting with prefix and ending with suffix;
 *   4. sliding-window Levenshtein over candidate line spans, accepted only
 *      with similarity ≥ ANCHOR_MIN_SIMILARITY and a margin of at least
 *      ANCHOR_MIN_MARGIN over the best window anchored on a different line.
 *
 * Ambiguity is a stop, never a fall-through: a tier that matches more than
 * one span returns `ambiguous` immediately, because fuzzy-retrying a span we
 * already cannot disambiguate is how the wrong bullet gets edited. Tiers
 * otherwise run in order and the first tier that finds exactly one span wins.
 *
 * All matching is scoped to the section's line range (from indexSections —
 * sec ids are Stage 0's). Candidate spans are consecutive-line substrings of
 * 1..(findText line count + 2) lines anchored at each section line, so a
 * match can cover at most ANCHOR_SPAN_LINE_DRIFT more lines than the quote.
 *
 * Pure module: no I/O, no model calls, deterministic.
 */

export interface AnchorResolution {
  status: 'resolved' | 'unresolved'
  /** The tier that produced the outcome (1–4), or null before matching started. */
  tier: 1 | 2 | 3 | 4 | null
  /** Absolute 1-based note lines of the resolved span; 0/0 whenever unresolved. */
  startLine: number
  endLine: number
  /** The raw note text of the resolved span (lines joined by \n); '' when unresolved. */
  matchedText: string
  /** Tier 4 only: best-window similarity (and, for no-margin, the runner-up gap). */
  similarity?: number
  margin?: number
  reason?: AnchorUnresolvedReason
}

export type AnchorUnresolvedReason =
  | 'empty-find-text'
  | 'section-not-found'
  | 'not-found'
  | 'ambiguous'
  | 'low-similarity'
  | 'no-margin'

/** Tier 4 acceptance floor: similarity = 1 − distance/max(len) (calibration belongs to a spike). */
export const ANCHOR_MIN_SIMILARITY = 0.88
/** Tier 4 separation floor: best must beat the best differently-anchored window by this much. */
export const ANCHOR_MIN_MARGIN = 0.12
/** A candidate span may exceed the quoted line count by at most this many lines. */
export const ANCHOR_SPAN_LINE_DRIFT = 2
/** Minimum trimmed length of each side of a tier 3 ellipsis split. */
export const ANCHOR_ELLIPSIS_MIN_CHARS = 3

/**
 * Resolves `findText` to a line span within section `sectionId` of `note`.
 * Never throws: every failure is a typed unresolved result P3 can log and
 * route back to the worker as retry feedback.
 */
export function resolveAnchor(note: string, sectionId: string, findText: string): AnchorResolution {
  const query = findText.trim()
  if (!query) {
    return unresolved(null, 0, 0, '', 'empty-find-text')
  }

  const section = findSection(indexSections(note), sectionId)
  if (!section) {
    return unresolved(null, 0, 0, '', 'section-not-found')
  }

  const sectionLines = splitLines(note).slice(section.startLine - 1, section.endLine)
  const sectionText = sectionLines.join('\n')
  const maxSpanLines = query.split('\n').length + ANCHOR_SPAN_LINE_DRIFT

  // Tier 1 — exact raw substring, unique. Ambiguity here stops the cascade.
  const rawHits = occurrences(sectionText, query)
  if (rawHits.length > 1) {
    return unresolved(1, 0, 0, '', 'ambiguous')
  }
  if (rawHits.length === 1) {
    return resolved(1, sectionLines, section.startLine, rawHits[0], query.length)
  }

  // Tier 2 — whitespace/bullet-normalized comparison, still substring-exact.
  const normSectionLines = sectionLines.map(normalizeMatchLine)
  const normSectionText = normSectionLines.join('\n')
  const normQuery = normalizeMatchLine(query)
  const normHits = occurrences(normSectionText, normQuery)
  if (normHits.length > 1) {
    return unresolved(2, 0, 0, '', 'ambiguous')
  }
  if (normHits.length === 1) {
    return resolvedByNormOffset(2, sectionLines, normSectionLines, section.startLine, normHits[0], normQuery.length)
  }

  // Tier 3 — ellipsis span: unique normalized span with the given start/end.
  const ellipsis = splitEllipsis(query)
  if (ellipsis) {
    const prefix = normalizeMatchLine(ellipsis.prefix)
    const suffix = normalizeMatchLine(ellipsis.suffix)
    const hits = spanCandidates(sectionLines, maxSpanLines).filter(
      (span) => normalizeMatchLine(span.text).startsWith(prefix) && normalizeMatchLine(span.text).endsWith(suffix),
    )
    if (hits.length > 1) {
      return unresolved(3, 0, 0, '', 'ambiguous')
    }
    if (hits.length === 1) {
      const hit = hits[0]
      return resolved(3, sectionLines, section.startLine, hit.offset, hit.text.length)
    }
  }

  // Tier 4 — sliding-window normalized Levenshtein with a uniqueness margin.
  const windows = spanCandidates(sectionLines, maxSpanLines).map((span) => ({
    ...span,
    similarity: similarity(normalizeMatchLine(span.text), normQuery),
  }))
  if (windows.length === 0) {
    return unresolved(4, 0, 0, '', 'not-found')
  }
  let best = windows[0]
  for (const window of windows) {
    if (window.similarity > best.similarity) best = window
  }
  // The runner-up only counts when it sits on a different anchor line —
  // windows that share the best's start line are the same spot at other
  // lengths, not competing locations.
  let secondBest = 0
  for (const window of windows) {
    if (window.start !== best.start && window.similarity > secondBest) secondBest = window.similarity
  }
  const roundedSimilarity = round3(best.similarity)
  const roundedMargin = round3(best.similarity - secondBest)
  if (best.similarity < ANCHOR_MIN_SIMILARITY) {
    return { ...unresolved(4, 0, 0, '', 'low-similarity'), similarity: roundedSimilarity }
  }
  if (best.similarity - secondBest < ANCHOR_MIN_MARGIN) {
    return {
      ...unresolved(4, 0, 0, '', 'no-margin'),
      similarity: roundedSimilarity,
      margin: roundedMargin,
    }
  }
  return {
    status: 'resolved',
    tier: 4,
    startLine: section.startLine + best.start,
    endLine: section.startLine + best.start + best.lineCount - 1,
    matchedText: best.text,
    similarity: roundedSimilarity,
    margin: roundedMargin,
  }
}

// --- tier machinery -------------------------------------------------------------

interface LineSpan {
  /** 0-based start line within the section's line array. */
  start: number
  lineCount: number
  /** Char offset of the span inside the section text (lines joined by \n). */
  offset: number
  text: string
}

/** Every consecutive-line span of 1..maxLines, anchored at each section line. */
function spanCandidates(sectionLines: string[], maxLines: number): LineSpan[] {
  const spans: LineSpan[] = []
  let offset = 0
  for (let start = 0; start < sectionLines.length; start += 1) {
    // Every span anchored here begins at this line's start offset — only the
    // span's end moves with its length.
    for (let count = 1; count <= maxLines && start + count <= sectionLines.length; count += 1) {
      const text = sectionLines.slice(start, start + count).join('\n')
      spans.push({ start, lineCount: count, offset, text })
    }
    offset += sectionLines[start].length + 1
  }
  return spans
}

/** Resolves a tier 1/3 hit given its [offset, offset+length) inside the section text. */
function resolved(
  tier: 1 | 3,
  sectionLines: string[],
  sectionStartLine: number,
  offset: number,
  length: number,
): AnchorResolution {
  const startLine = sectionStartLine + lineAtOffset(sectionLines, offset)
  const endLine = sectionStartLine + lineAtOffset(sectionLines, offset + length - 1)
  return {
    status: 'resolved',
    tier,
    startLine,
    endLine,
    matchedText: sectionLines.slice(startLine - sectionStartLine, endLine - sectionStartLine + 1).join('\n'),
  }
}

/** Same, for tier 2: offsets live in the normalized text, lines map 1:1 per line. */
function resolvedByNormOffset(
  tier: 2,
  sectionLines: string[],
  normSectionLines: string[],
  sectionStartLine: number,
  offset: number,
  length: number,
): AnchorResolution {
  const startLine = sectionStartLine + lineAtOffset(normSectionLines, offset)
  const endLine = sectionStartLine + lineAtOffset(normSectionLines, offset + length - 1)
  return {
    status: 'resolved',
    tier,
    startLine,
    endLine,
    matchedText: sectionLines.slice(startLine - sectionStartLine, endLine - sectionStartLine + 1).join('\n'),
  }
}

/** The 0-based line index holding char offset `offset` (per-line arrays keep a 1:1 line map). */
function lineAtOffset(lines: string[], offset: number): number {
  let consumed = 0
  for (let index = 0; index < lines.length; index += 1) {
    const next = consumed + lines[index].length
    if (offset <= next) return index
    consumed = next + 1 // the newline that joins lines
  }
  return lines.length - 1
}

/** All start offsets of `needle` in `haystack` (plain substrings, no regex escaping issues). */
function occurrences(haystack: string, needle: string): number[] {
  const hits: number[] = []
  if (!needle) return hits
  let from = 0
  for (;;) {
    const at = haystack.indexOf(needle, from)
    if (at === -1) return hits
    hits.push(at)
    from = at + 1
  }
}

/**
 * The shared match normalization (tier 2+): collapse whitespace runs to one
 * space, trim, and normalize list bullets (`- `, `* `, `+ ` → `- `), per line
 * so the newline structure survives for line mapping. Deliberately NOT
 * case- or punctuation-folding — smart/straight quote drift is fuzzy-tier
 * work (tier 4), not an exact-normalized match.
 */
function normalizeMatchLine(text: string): string {
  return text
    .split('\n')
    .map((line) => {
      const collapsed = line.replace(/\s+/g, ' ').trim()
      return collapsed.replace(/^[*+]\s+/, '- ')
    })
    .join('\n')
}

/** Splits at the first `...`/`…` when both sides clear ANCHOR_ELLIPSIS_MIN_CHARS, else null. */
function splitEllipsis(text: string): { prefix: string; suffix: string } | null {
  const dotAt = text.indexOf('...')
  const ellipsisAt = text.indexOf('…')
  const at = dotAt === -1 ? ellipsisAt : ellipsisAt === -1 ? dotAt : Math.min(dotAt, ellipsisAt)
  if (at === -1) return null
  const sepLen = at === dotAt ? 3 : 1
  const prefix = text.slice(0, at).trim()
  const suffix = text.slice(at + sepLen).trim()
  if (prefix.length < ANCHOR_ELLIPSIS_MIN_CHARS || suffix.length < ANCHOR_ELLIPSIS_MIN_CHARS) return null
  return { prefix, suffix }
}

/** Normalized similarity in [0,1]: 1 − Levenshtein distance / max(lengths). */
function similarity(a: string, b: string): number {
  const distance = levenshtein(a, b)
  const longest = Math.max(a.length, b.length)
  if (longest === 0) return 1
  return 1 - distance / longest
}

/** Classic two-row O(n·m) DP — note sections are small, this is plenty. */
function levenshtein(a: string, b: string): number {
  if (a === b) return 0
  if (a.length === 0) return b.length
  if (b.length === 0) return a.length
  let previous = new Array<number>(b.length + 1)
  let current = new Array<number>(b.length + 1)
  for (let j = 0; j <= b.length; j += 1) previous[j] = j
  for (let i = 1; i <= a.length; i += 1) {
    current[0] = i
    for (let j = 1; j <= b.length; j += 1) {
      const substitution = previous[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)
      current[j] = Math.min(previous[j] + 1, current[j - 1] + 1, substitution)
    }
    ;[previous, current] = [current, previous]
  }
  return previous[b.length]
}

function round3(value: number): number {
  return Math.round(value * 1000) / 1000
}

function unresolved(
  tier: 1 | 2 | 3 | 4 | null,
  startLine: number,
  endLine: number,
  matchedText: string,
  reason: AnchorUnresolvedReason,
): AnchorResolution {
  return { status: 'unresolved', tier, startLine, endLine, matchedText, reason }
}
