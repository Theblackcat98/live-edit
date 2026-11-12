import { describe, expect, it } from 'vitest'
import { buildWindowedDiff, renderWindowedDiff } from './windowedDiff'

// --- fixtures -------------------------------------------------------------------

/**
 * The representative V2 note — mirrors scripts/spike-v2-serving.mjs's NOTE.
 * Sections: sec_0 = 1-3, sec_1 = 5-9, sec_2 = 11-15 (## Risks), sec_3 = 17-20.
 * Splitting on '\n' yields 21 lines (content ends at 20, trailing newline is 21).
 */
const NOTE = `# Project Launch Plan

Owner: Nick. This note tracks the Q4 launch.

## Timeline & Milestones

- Finalize vendor contracts by Nov 20
- Dry run of the onboarding flow Dec 1
- Public launch Dec 15

## Risks

- API rate limits under peak load
- Vendor delays could slip Q4
- Hiring timeline for frontend lead

## Open Questions

- Who owns QA signoff?
- Do we need a beta cohort?
`

// Some expected rows end in '| ' — the trailing space before an empty line's
// text is load-bearing renderer output; do not trim.
const INSERT_AFTER = NOTE.replace(
  '- API rate limits under peak load\n',
  '- API rate limits under peak load\n- Conference venue availability during Dec 15 launch\n',
)
const REMOVE_VENDOR = NOTE.replace('- Vendor delays could slip Q4\n', '')
const REPLACE_VENDOR = NOTE.replace(
  '- Vendor delays could slip Q4',
  '- Vendor delays could slip into Q1',
)

describe('buildWindowedDiff — hunks', () => {
  it('renders a pure insertion as a single hunk with 5 lines of context', () => {
    const diff = buildWindowedDiff(NOTE, INSERT_AFTER)
    expect(diff.hunks).toHaveLength(1)
    expect(diff.hunks[0].sectionId).toBe('sec_2')
    expect(diff.hunks[0].sectionHeading).toBe('## Risks')
    expect(diff.hunks[0].lines.map((line) => [line.marker, line.lineNo])).toEqual([
      [' ', 9],
      [' ', 10],
      [' ', 11],
      [' ', 12],
      [' ', 13],
      ['+', 14], // after-side number: the new line is line 14 of the edited note
      [' ', 14], // before-side number: unchanged neighbours keep their before numbering
      [' ', 15],
      [' ', 16],
      [' ', 17],
      [' ', 18],
    ])
  })

  it('renders a pure deletion as one hunk, no + lines', () => {
    const diff = buildWindowedDiff(NOTE, REMOVE_VENDOR)
    expect(diff.hunks).toHaveLength(1)
    const markers = diff.hunks[0].lines.map((line) => line.marker)
    expect(markers.filter((marker) => marker === '-')).toEqual(['-'])
    expect(markers.filter((marker) => marker === '+')).toEqual([])
    expect(diff.hunks[0].sectionId).toBe('sec_2')
  })

  it('renders a replacement as - lines then + lines in one hunk', () => {
    const diff = buildWindowedDiff(NOTE, REPLACE_VENDOR)
    expect(diff.hunks).toHaveLength(1)
    const changed = diff.hunks[0].lines.filter((line) => line.marker !== ' ')
    expect(changed).toEqual([
      { marker: '-', lineNo: 14, text: '- Vendor delays could slip Q4' },
      { marker: '+', lineNo: 14, text: '- Vendor delays could slip into Q1' },
    ])
  })

  it('leaves identical notes with no hunks', () => {
    const diff = buildWindowedDiff(NOTE, NOTE)
    expect(diff.hunks).toEqual([])
  })

  it('merges changes within 2 * contextLines of each other into one hunk', () => {
    const before = 'alpha\nbeta\ngamma\ndelta\nepsilon\nzeta\neta'
    const merged = buildWindowedDiff(
      before,
      before.replace('gamma', 'GAMMA').replace('zeta', 'ZETA'),
      1,
    )
    expect(merged.hunks).toHaveLength(1) // gap of 2 unchanged lines = 2 * ctx → merge
    expect(merged.hunks[0].sectionId).toBeNull() // no heading anywhere above the changes
    expect(merged.hunks[0].lines.map((line) => line.text)).toEqual([
      'beta',
      'gamma',
      'GAMMA',
      'delta',
      'epsilon',
      'zeta',
      'ZETA',
      'eta', // trailing context of the merged window
    ])

    const split = buildWindowedDiff(
      before,
      before.replace('gamma', 'GAMMA').replace('\neta', '\nETA'),
      1,
    )
    expect(split.hunks).toHaveLength(2) // gap of 3 unchanged lines > 2 * ctx → separate hunks
  })

  it('keeps unscoped hunks sectionless on a headingless note', () => {
    const before = 'alpha\nbeta\ngamma\ndelta\nepsilon\nzeta\neta'
    const diff = buildWindowedDiff(before, before.replace('gamma', 'GAMMA').replace('\neta', '\nETA'), 1)
    expect(diff.hunks.map((hunk) => hunk.sectionId)).toEqual([null, null])
    expect(diff.hunks.map((hunk) => hunk.sectionHeading)).toEqual([null, null])
  })

  it('attributes an insertion at the very top of a headed note to sec_0', () => {
    const after = `New preamble line\n${NOTE}`
    const diff = buildWindowedDiff(NOTE, after)
    expect(diff.hunks).toHaveLength(1)
    expect(diff.hunks[0].sectionId).toBe('sec_0')
    expect(diff.hunks[0].sectionHeading).toBe('# Project Launch Plan')
    // The added line numbers from the after side; its context neighbour still
    // reads 1 on the before side — mixed-side numbering by design.
    expect(diff.hunks[0].lines.slice(0, 2).map((line) => [line.marker, line.lineNo])).toEqual([
      ['+', 1],
      [' ', 1],
    ])
  })
})

describe('buildWindowedDiff — stats', () => {
  it('counts an insertion: added 1, removed 0, net delta = inserted bytes', () => {
    const { stats } = buildWindowedDiff(NOTE, INSERT_AFTER)
    expect(stats.linesRemoved).toBe(0)
    expect(stats.linesAdded).toBe(1)
    expect(stats.netCharDelta).toBe(INSERT_AFTER.length - NOTE.length)
    expect(stats.totalLinesAfter).toBe(22)
    expect(stats.removedRatio).toBe(0)
  })

  it('computes removal stats: ratio to 3 decimals, negative delta', () => {
    const { stats } = buildWindowedDiff(NOTE, REMOVE_VENDOR)
    expect(stats.linesRemoved).toBe(1)
    expect(stats.linesAdded).toBe(0)
    expect(stats.netCharDelta).toBe(-(('- Vendor delays could slip Q4\n').length))
    expect(stats.totalLinesAfter).toBe(20)
    expect(stats.removedRatio).toBe(0.048) // 1 / 21 lines before
  })

  it('reports zeros for identical notes', () => {
    const { stats } = buildWindowedDiff(NOTE, NOTE)
    expect(stats).toEqual({
      linesRemoved: 0,
      linesAdded: 0,
      netCharDelta: 0,
      totalLinesAfter: 21,
      removedRatio: 0,
    })
  })
})

describe('renderWindowedDiff', () => {
  it('renders the critic packet byte-exact for the spike\u2019s faithful-insert shape', () => {
    const rendered = renderWindowedDiff(buildWindowedDiff(NOTE, INSERT_AFTER))
    expect(rendered).toBe(
      [
        '=== Section sec_2: ## Risks ===',
        '    9 | - Public launch Dec 15',
        '   10 | ',
        '   11 | ## Risks',
        '   12 | ',
        '   13 | - API rate limits under peak load',
        '+  14 | - Conference venue availability during Dec 15 launch',
        '   14 | - Vendor delays could slip Q4',
        '   15 | - Hiring timeline for frontend lead',
        '   16 | ',
        '   17 | ## Open Questions',
        '   18 | ',
        '',
        'Change Stats:',
        `- Lines removed: 0 | Lines added: 1 | Net character delta: +${INSERT_AFTER.length - NOTE.length} chars (Note total: 22 lines)`,
      ].join('\n'),
    )
  })

  it('renders deletions with - markers and a negative delta', () => {
    const rendered = renderWindowedDiff(buildWindowedDiff(NOTE, REMOVE_VENDOR))
    expect(rendered.split('\n')).toContain('-  14 | - Vendor delays could slip Q4')
    expect(rendered).toContain(
      `- Lines removed: 1 | Lines added: 0 | Net character delta: ${REMOVE_VENDOR.length - NOTE.length} chars (Note total: 20 lines)`,
    )
  })

  it('renders +0 for a zero-character delta', () => {
    const before = '# T\n\n- a\n- b\n- c\n'
    const after = '# T\n\n- a\n- B\n- c\n'
    expect(after.length).toBe(before.length)
    const rendered = renderWindowedDiff(buildWindowedDiff(before, after))
    expect(rendered).toBe(
      [
        '=== Section sec_0: # T ===',
        '    1 | # T',
        '    2 | ',
        '    3 | - a',
        '-   4 | - b',
        '+   4 | - B',
        '    5 | - c',
        '    6 | ',
        '',
        'Change Stats:',
        '- Lines removed: 1 | Lines added: 1 | Net character delta: +0 chars (Note total: 6 lines)',
      ].join('\n'),
    )
  })

  it('separates hunks with a blank line and omits headers for unscoped hunks', () => {
    const before = 'alpha\nbeta\ngamma\ndelta\nepsilon\nzeta\neta'
    const rendered = renderWindowedDiff(
      buildWindowedDiff(before, before.replace('gamma', 'GAMMA').replace('\neta', '\nETA'), 1),
    )
    expect(rendered).toBe(
      [
        '    2 | beta',
        '-   3 | gamma',
        '+   3 | GAMMA',
        '    4 | delta',
        '',
        '    6 | zeta',
        '-   7 | eta',
        '+   7 | ETA',
        '',
        'Change Stats:',
        '- Lines removed: 2 | Lines added: 2 | Net character delta: +0 chars (Note total: 7 lines)',
      ].join('\n'),
    )
  })

  it('renders the stats block alone when nothing changed', () => {
    expect(renderWindowedDiff(buildWindowedDiff(NOTE, NOTE))).toBe(
      'Change Stats:\n- Lines removed: 0 | Lines added: 0 | Net character delta: +0 chars (Note total: 21 lines)',
    )
  })
})
