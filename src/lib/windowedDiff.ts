import { splitLines } from './doc'
import { indexSections, sectionAtLine } from './sections'

/**
 * The V2 critic's windowed context diff (Stage 4 packet; P4 consumes).
 *
 * Builds a plain line-based LCS diff between the before/after notes and packs
 * the changed regions into hunks padded with unchanged context — the format
 * validated live in docs/spikes/V2-serving.md §B, where d1 answers its four
 * joint questions over `=== Section … ===` windows plus a `Change Stats:`
 * footer. Each line carries its 1-based number on the side it exists on:
 * unchanged and removed lines are numbered from `before`, added lines from
 * `after` (so an inserted line and the context line after it can both read 14).
 *
 * Hunk policy: changes whose separating unchanged runs are within
 * 2 * contextLines of each other merge into one hunk — the standard
 * `diff -U N` rule, so each change keeps its full context without windows
 * overlapping. Hunk attribution uses the before-side anchor line of the
 * change: the governing section is the nearest one opened by an ATX heading
 * at or above that line (indexSections' sec ids), and null when no heading
 * exists above — a headingless note's changes are unscoped, as are insertions
 * at the very top of a note with no context line to anchor to.
 *
 * Pure module: O(n·m) DP over the note lines (notes are small), no I/O.
 */

export interface DiffLine {
  marker: ' ' | '-' | '+'
  /** 1-based: before-side for ' '/'-', after-side for '+', null only if unknown. */
  lineNo: number | null
  text: string
}

export interface DiffHunk {
  /** Governing section id in the before note, or null when no heading is in scope. */
  sectionId: string | null
  /** That section's heading as written (e.g. "## Risks"), or null alongside sectionId. */
  sectionHeading: string | null
  lines: DiffLine[]
}

export interface DiffStats {
  linesRemoved: number
  linesAdded: number
  /** after.length − before.length over the whole notes, characters. */
  netCharDelta: number
  totalLinesAfter: number
  /** linesRemoved / totalLinesBefore, rounded to 3 decimals. */
  removedRatio: number
}

export interface WindowedDiff {
  hunks: DiffHunk[]
  stats: DiffStats
}

/** Context lines shown around each change (the spike's "5 unchanged context lines"). */
export const DEFAULT_DIFF_CONTEXT_LINES = 5

/**
 * Diffs `before` → `after` and packs changed regions into context-padded,
 * merged hunks with section attribution. Deterministic: ties in the LCS
 * backtrack prefer deletion, so a replacement renders as its `-` lines
 * followed by its `+` lines, matching the spike's critic fixtures.
 */
export function buildWindowedDiff(before: string, after: string, contextLines = DEFAULT_DIFF_CONTEXT_LINES): WindowedDiff {
  const ctx = Math.max(0, Math.floor(contextLines))
  const beforeLines = splitLines(before)
  const afterLines = splitLines(after)

  const entries = diffEntries(beforeLines, afterLines)
  const runs = changedRuns(entries)
  const hunks: DiffHunk[] = []
  let index = 0
  while (index < runs.length) {
    // Merge runs whose unchanged gap is within 2*ctx: the two context pads
    // then cover (or overlap) the gap exactly, so nothing is lost.
    let [groupStart, groupEnd] = runs[index]
    let next = index + 1
    while (next < runs.length && runs[next][0] - groupEnd - 1 <= 2 * ctx) {
      groupEnd = runs[next][1]
      next += 1
    }
    index = next

    const lo = Math.max(0, groupStart - ctx)
    const hi = Math.min(entries.length - 1, groupEnd + ctx)
    const lines: DiffLine[] = []
    for (let i = lo; i <= hi; i += 1) {
      const entry = entries[i]
      lines.push({
        marker: entry.marker,
        lineNo: entry.marker === '+' ? entry.afterLine : entry.beforeLine,
        text: entry.text,
      })
    }

    // Attribution anchor: the first changed line that exists in `before`
    // (deletion or replacement). For a pure insertion the change sits between
    // before-lines, so anchor at the unchanged line just above it — not at
    // the hunk's first context line, which can reach back into the previous
    // section. A hunk with no numbered line at all anchors nowhere.
    let anchorLine: number | null = null
    for (let i = groupStart; i <= groupEnd && anchorLine === null; i += 1) {
      anchorLine = entries[i].marker === '+' ? null : entries[i].beforeLine
    }
    if (anchorLine === null && groupStart > 0 && entries[groupStart - 1].marker === ' ') {
      anchorLine = entries[groupStart - 1].beforeLine
    }
    if (anchorLine === null) {
      for (let i = lo; i <= hi && anchorLine === null; i += 1) {
        anchorLine = entries[i].marker === '+' ? null : entries[i].beforeLine
      }
    }
    const section = anchorLine === null ? null : governingSection(beforeLines, anchorLine)
    hunks.push({
      sectionId: section?.id ?? null,
      sectionHeading: section?.headingSource ?? null,
      lines,
    })
  }

  let linesRemoved = 0
  let linesAdded = 0
  for (const entry of entries) {
    if (entry.marker === '-') linesRemoved += 1
    if (entry.marker === '+') linesAdded += 1
  }

  return {
    hunks,
    stats: {
      linesRemoved,
      linesAdded,
      netCharDelta: after.length - before.length,
      totalLinesAfter: afterLines.length,
      removedRatio: beforeLines.length === 0 ? 0 : round3(linesRemoved / beforeLines.length),
    },
  }
}

/**
 * The human-readable critic packet text — byte-stable format from
 * docs/spikes/V2-serving.md §B: per hunk an optional
 * `=== Section <id>: <heading> ===` header, lines rendered as
 * `<marker><right-aligned lineNo> | <text>` on a fixed 5-column gutter
 * (2-char marker `- `/`+ `/two spaces, then the line number right-aligned in
 * 3 — reproducing the spike rows `   10 | ## Risks` / `-  11 | - API …` for
 * every number up to 999, and widening naturally beyond), hunks separated by
 * a blank line, and a trailing `Change Stats:` block with the sign-explicit
 * character delta (0 renders as `+0`).
 */
export function renderWindowedDiff(diff: WindowedDiff): string {
  const blocks = diff.hunks.map((hunk) => {
    const lines = hunk.lines.map(
      (line) => `${line.marker === ' ' ? '  ' : `${line.marker} `}${(line.lineNo ?? '').toString().padStart(3)} | ${line.text}`,
    )
    if (hunk.sectionId !== null) {
      lines.unshift(`=== Section ${hunk.sectionId}: ${hunk.sectionHeading ?? ''} ===`)
    }
    return lines.join('\n')
  })
  const s = diff.stats
  const delta = s.netCharDelta >= 0 ? `+${s.netCharDelta}` : `${s.netCharDelta}`
  const statsBlock = [
    'Change Stats:',
    `- Lines removed: ${s.linesRemoved} | Lines added: ${s.linesAdded} | Net character delta: ${delta} chars (Note total: ${s.totalLinesAfter} lines)`,
  ].join('\n')
  return [...blocks, statsBlock].join('\n\n')
}

// --- diff machinery ---------------------------------------------------------------

interface DiffEntry {
  marker: ' ' | '-' | '+'
  beforeLine: number | null
  afterLine: number | null
  text: string
}

/** LCS edit script, rebuilt forwards from a suffix DP with deletion-first ties. */
function diffEntries(beforeLines: string[], afterLines: string[]): DiffEntry[] {
  const n = beforeLines.length
  const m = afterLines.length
  // lcs[i][j] = LCS length of beforeLines[i..] vs afterLines[j..]
  const lcs: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0))
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      lcs[i][j] =
        beforeLines[i] === afterLines[j]
          ? lcs[i + 1][j + 1] + 1
          : Math.max(lcs[i + 1][j], lcs[i][j + 1])
    }
  }

  const entries: DiffEntry[] = []
  let i = 0
  let j = 0
  while (i < n && j < m) {
    if (beforeLines[i] === afterLines[j]) {
      entries.push({ marker: ' ', beforeLine: i + 1, afterLine: j + 1, text: beforeLines[i] })
      i += 1
      j += 1
    } else if (lcs[i + 1][j] >= lcs[i][j + 1]) {
      entries.push({ marker: '-', beforeLine: i + 1, afterLine: null, text: beforeLines[i] })
      i += 1
    } else {
      entries.push({ marker: '+', beforeLine: null, afterLine: j + 1, text: afterLines[j] })
      j += 1
    }
  }
  while (i < n) {
    entries.push({ marker: '-', beforeLine: i + 1, afterLine: null, text: beforeLines[i] })
    i += 1
  }
  while (j < m) {
    entries.push({ marker: '+', beforeLine: null, afterLine: j + 1, text: afterLines[j] })
    j += 1
  }
  return entries
}

/** Maximal runs of adjacent changed entries as [start, end] index pairs. */
function changedRuns(entries: DiffEntry[]): [number, number][] {
  const runs: [number, number][] = []
  let start = -1
  for (let i = 0; i < entries.length; i += 1) {
    if (entries[i].marker === ' ') {
      if (start !== -1) runs.push([start, i - 1])
      start = -1
    } else if (start === -1) {
      start = i
    }
  }
  if (start !== -1) runs.push([start, entries.length - 1])
  return runs
}

/**
 * The governing section for a before-side line: walk up to the nearest ATX
 * heading and return the section containing it (windowedDiff deliberately
 * re-derives this from the note, so P4 needs no index plumbing). A headingless
 * note — or a note whose changes sit above every heading — has no governing
 * section, and the hunk stays unscoped (sectionId null).
 */
function governingSection(beforeLines: string[], line: number): { id: string; headingSource: string } | null {
  const index = indexSections(beforeLines.join('\n'))
  for (let candidate = line; candidate >= 1; candidate -= 1) {
    if (/^#{1,6}\s/.test(beforeLines[candidate - 1] ?? '')) {
      const section = sectionAtLine(index, candidate)
      if (section) return { id: section.id, headingSource: section.headingSource }
    }
  }
  return null
}

function round3(value: number): number {
  return Math.round(value * 1000) / 1000
}
