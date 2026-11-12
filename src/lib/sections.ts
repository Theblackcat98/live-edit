import { parseMarkdown, splitLines, type MarkdownBlock } from './doc'

/**
 * The V2 Stage 0 section/block indexer (architecture: router-first pipeline).
 *
 * Splits a note into router-addressable sections: sec_0 is the document's
 * preamble/title zone (everything before the first H2/H3 heading, including
 * an H1 title line), and every other H1/H2/H3 ATX heading opens the next
 * section (H4–H6 are content, never splitters). Sections carry 1-based
 * inclusive line ranges ending at their last non-blank line — the blank
 * separators between sections belong to no section, so a change landing on
 * such a line resolves to no section (windowedDiff reports sectionId null).
 * Heading-only sections are still indexed (the heading line is the span).
 *
 * Within each section, the non-blank parseMarkdown blocks (kinds heading /
 * paragraph / list / table / quote / code / math / hr) get per-section ids
 * b1..bN (blank blocks are skipped) so packets can cite blocks the same way
 * they cite sections. renderOutline renders the one-line-per-section summary
 * that feeds the router packet in P2; its format is load-bearing — see the
 * function doc before changing it.
 *
 * Pure module: no I/O, no model calls — everything derives from `parseMarkdown`
 * in doc.ts, never re-parsed here.
 */

export interface SectionInfo {
  /** Insertion-order id: sec_0, sec_1, … (0-based over indexed sections). */
  id: string
  /**
   * Heading text without the ## marks (e.g. "Risks"). sec_0's title is its
   * first non-empty line trimmed to ≤ 60 chars, or '(preamble)' if it has none.
   */
  title: string
  /** The heading as it appears in the note (e.g. "## Risks"); sec_0's is its first non-empty line. */
  headingSource: string
  /** 1-based inclusive; sec_0 starts at line 1, heading sections at the heading line. */
  startLine: number
  /** Last non-blank line of the section (blank separators belong to no section). */
  endLine: number
  /** Total list items across the section's list blocks (ordered ones count too). */
  bulletCount: number
  /** The section's non-blank block ids, in document order (b1..bN, per-section numbering). */
  blockIds: string[]
}

export type BlockKind = Exclude<MarkdownBlock['kind'], 'blank'>

export interface BlockInfo {
  /** Per-section id: b1..bN, unique within a section, reused across sections. */
  id: string
  /** The section this block belongs to (a sec_* id). */
  sectionId: string
  startLine: number
  endLine: number
  /** parseMarkdown block kind (heading/paragraph/list/table/quote/code/math/hr). */
  kind: BlockKind
}

export interface SectionIndex {
  sections: SectionInfo[]
  /** Every indexed non-blank block, flat, in document order. */
  blocks: BlockInfo[]
}

/** True for exactly the section ids this module mints (`sec_<digits>`). */
export function isSectionId(value: string): boolean {
  return /^sec_\d+$/.test(value)
}

/** Max chars kept of sec_0's first-line title (the router packet stays compact). */
export const SECTION_TITLE_MAX_CHARS = 60

/**
 * Indexes the note's sections and blocks. Sections with no content lines are
 * not indexed: an empty note yields `{ sections: [], blocks: [] }`, and a note
 * whose first heading sits on line 1 (no preamble) makes that heading's
 * section sec_0.
 */
export function indexSections(note: string): SectionIndex {
  const lines = splitLines(note)
  const blocks = parseMarkdown(note)

  // Openers: every H1/H2/H3 except the document's first heading when it is an
  // H1 — that one is the title line and stays inside sec_0.
  const openerLines: number[] = []
  let seenHeading = false
  for (const block of blocks) {
    if (block.kind !== 'heading' || block.level > 3) continue
    if (!seenHeading && block.level === 1) {
      seenHeading = true
      continue
    }
    seenHeading = true
    openerLines.push(block.line)
  }

  const rawSpans: { start: number; end: number; heading: HeadingBlock | null }[] = []
  const bounds = [...openerLines, lines.length + 1]
  rawSpans.push({ start: 1, end: bounds[0] - 1, heading: null })
  openerLines.forEach((start, i) => {
    rawSpans.push({ start, end: bounds[i + 1] - 1, heading: headingBlockAt(blocks, start) })
  })

  const sections: SectionInfo[] = []
  const blockInfos: BlockInfo[] = []
  for (const span of rawSpans) {
    let endLine = span.end
    while (endLine >= span.start && lines[endLine - 1].trim() === '') endLine -= 1
    if (endLine < span.start) continue // no content lines: nothing to index

    const id = `sec_${sections.length}`
    const headingSource = span.heading
      ? span.heading.raw.trim()
      : firstNonEmptyLine(lines, span.start, span.end) ?? '(preamble)'
    const title = span.heading
      ? span.heading.title
      : headingSource === '(preamble)'
        ? headingSource
        : headingSource.slice(0, SECTION_TITLE_MAX_CHARS).trimEnd()

    const sectionBlocks = blocks.filter(
      (block): block is Extract<MarkdownBlock, { kind: BlockKind }> =>
        block.kind !== 'blank' && block.line >= span.start && block.line <= endLine,
    )
    const blockIds = sectionBlocks.map((_, i) => `b${i + 1}`)
    const bulletCount = sectionBlocks.reduce(
      (total, block) => (block.kind === 'list' ? total + block.items.length : total),
      0,
    )

    sectionBlocks.forEach((block, i) => {
      blockInfos.push({ id: blockIds[i], sectionId: id, startLine: block.line, endLine: block.endLine, kind: block.kind })
    })
    sections.push({ id, title, headingSource, startLine: span.start, endLine, bulletCount, blockIds })
  }

  return { sections, blocks: blockInfos }
}

type HeadingBlock = Extract<MarkdownBlock, { kind: 'heading' }>

function headingBlockAt(blocks: MarkdownBlock[], line: number): HeadingBlock | null {
  const found = blocks.find((block) => block.kind === 'heading' && block.line === line)
  return found?.kind === 'heading' ? found : null
}

function firstNonEmptyLine(lines: string[], start: number, end: number): string | null {
  for (let index = start; index <= end; index += 1) {
    const line = lines[index - 1]
    if (line.trim() !== '') return line.trim()
  }
  return null
}

/** The section whose [startLine, endLine] contains `line`; null in the gaps or out of range. */
export function sectionAtLine(index: SectionIndex, line: number): SectionInfo | null {
  return index.sections.find((section) => line >= section.startLine && line <= section.endLine) ?? null
}

/** The section with the given id, or null for unknown ids. */
export function findSection(index: SectionIndex, id: string): SectionInfo | null {
  return index.sections.find((section) => section.id === id) ?? null
}

/**
 * The block with the given id. Block ids are unique per section but reused
 * across sections, so this returns the first match in document order; callers
 * that need a specific section's block should read `section.blockIds` and
 * filter `index.blocks` by sectionId.
 */
export function findBlock(index: SectionIndex, id: string): BlockInfo | null {
  return index.blocks.find((block) => block.id === id) ?? null
}

/**
 * The router packet's outline, one line per section, in the exact stable
 * format P2 consumes — e.g.
 * `- sec_2: ## Risks (lines 11-15, 3 bullets)`. A section with no bullets
 * reports its non-blank line count instead (`… 2 lines)`). Byte-stable: tests
 * pin it exactly, so any change here is a pipeline-wide contract change.
 */
export function renderOutline(index: SectionIndex, note: string): string {
  const lines = splitLines(note)
  return index.sections
    .map((section) => {
      let nonBlank = 0
      for (let line = section.startLine; line <= section.endLine; line += 1) {
        if (lines[line - 1].trim() !== '') nonBlank += 1
      }
      const size =
        section.bulletCount > 0
          ? `${section.bulletCount} ${section.bulletCount === 1 ? 'bullet' : 'bullets'}`
          : `${nonBlank} ${nonBlank === 1 ? 'line' : 'lines'}`
      return `- ${section.id}: ${section.headingSource} (lines ${section.startLine}-${section.endLine}, ${size})`
    })
    .join('\n')
}
