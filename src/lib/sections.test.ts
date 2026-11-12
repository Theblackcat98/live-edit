import { describe, expect, it } from 'vitest'
import {
  findBlock,
  findSection,
  indexSections,
  isSectionId,
  renderOutline,
  sectionAtLine,
} from './sections'

// --- fixtures -------------------------------------------------------------------

/**
 * The representative V2 note — mirrors scripts/spike-v2-serving.mjs's NOTE
 * (H1 title + preamble, three sections, 3/3/2 bullets). Splitting on '\n'
 * gives 21 lines: content ends at line 20 and the trailing newline is line 21.
 * Real section spans: sec_0 = 1-3, sec_1 = 5-9, sec_2 = 11-15, sec_3 = 17-20.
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

// --- section splitting -----------------------------------------------------------

describe('indexSections on the spike note', () => {
  const index = indexSections(NOTE)

  it('splits into sec_0 preamble plus one section per H2', () => {
    expect(index.sections.map((section) => section.id)).toEqual(['sec_0', 'sec_1', 'sec_2', 'sec_3'])
  })

  it('carries heading-stripped titles and raw heading sources', () => {
    expect(index.sections.map((section) => section.title)).toEqual([
      '# Project Launch Plan', // sec_0's title is the first non-empty line, marks included
      'Timeline & Milestones',
      'Risks',
      'Open Questions',
    ])
    expect(index.sections.map((section) => section.headingSource)).toEqual([
      '# Project Launch Plan',
      '## Timeline & Milestones',
      '## Risks',
      '## Open Questions',
    ])
  })

  it('computes 1-based inclusive ranges ending at each section\u2019s last non-blank line', () => {
    expect(index.sections.map((section) => [section.startLine, section.endLine])).toEqual([
      [1, 3],
      [5, 9],
      [11, 15],
      [17, 20],
    ])
  })

  it('counts bullets per section (sec_0 has none)', () => {
    expect(index.sections.map((section) => section.bulletCount)).toEqual([0, 3, 3, 2])
  })

  it('numbers non-blank blocks b1..bN per section, blanks skipped', () => {
    expect(index.sections.map((section) => section.blockIds)).toEqual([
      ['b1', 'b2'], // H1 heading + owner paragraph
      ['b1', 'b2'], // heading + 3-item list
      ['b1', 'b2'],
      ['b1', 'b2'],
    ])
  })

  it('maps block ids to section, span and parseMarkdown kind', () => {
    const list = index.blocks.find((block) => block.sectionId === 'sec_2' && block.id === 'b2')
    expect(list).toEqual({ id: 'b2', sectionId: 'sec_2', startLine: 13, endLine: 15, kind: 'list' })
    expect(findBlock(index, 'b1')).toEqual({
      id: 'b1',
      sectionId: 'sec_0', // ids repeat across sections; findBlock takes the first in document order
      startLine: 1,
      endLine: 1,
      kind: 'heading',
    })
    expect(findBlock(index, 'nope')).toBeNull()
  })
})

// --- lookup helpers ---------------------------------------------------------------

describe('sectionAtLine / findSection', () => {
  const index = indexSections(NOTE)

  it('resolves lines inside a section span', () => {
    expect(sectionAtLine(index, 1)?.id).toBe('sec_0')
    expect(sectionAtLine(index, 3)?.id).toBe('sec_0')
    expect(sectionAtLine(index, 7)?.id).toBe('sec_1')
    expect(sectionAtLine(index, 14)?.id).toBe('sec_2')
    expect(sectionAtLine(index, 20)?.id).toBe('sec_3')
  })

  it('returns null on blank separator lines and out-of-range lines', () => {
    expect(sectionAtLine(index, 4)).toBeNull()
    expect(sectionAtLine(index, 10)).toBeNull()
    expect(sectionAtLine(index, 16)).toBeNull()
    expect(sectionAtLine(index, 21)).toBeNull() // trailing newline line
    expect(sectionAtLine(index, 0)).toBeNull()
    expect(sectionAtLine(index, 99)).toBeNull()
  })

  it('finds sections by id and rejects unknown ids', () => {
    expect(findSection(index, 'sec_2')?.title).toBe('Risks')
    expect(findSection(index, 'sec_4')).toBeNull()
    expect(findSection(index, 'Risks')).toBeNull()
  })
})

// --- outline rendering ------------------------------------------------------------

describe('renderOutline', () => {
  it('renders the router packet outline byte-exact', () => {
    const outline = renderOutline(indexSections(NOTE), NOTE)
    expect(outline).toBe(
      [
        '- sec_0: # Project Launch Plan (lines 1-3, 2 lines)',
        '- sec_1: ## Timeline & Milestones (lines 5-9, 3 bullets)',
        '- sec_2: ## Risks (lines 11-15, 3 bullets)',
        '- sec_3: ## Open Questions (lines 17-20, 2 bullets)',
      ].join('\n'),
    )
  })

  it('renders an empty outline for an empty note', () => {
    expect(renderOutline(indexSections(''), '')).toBe('')
  })
})

// --- edge cases ---------------------------------------------------------------------

describe('indexSections edge cases', () => {
  it('indexes nothing for an empty note', () => {
    expect(indexSections('')).toEqual({ sections: [], blocks: [] })
  })

  it('gives a headingless note a single sec_0 spanning the content', () => {
    const note = 'Just some prose.\n\nSecond paragraph.\n'
    const index = indexSections(note)
    expect(index.sections).toHaveLength(1)
    expect(index.sections[0]).toMatchObject({
      id: 'sec_0',
      title: 'Just some prose.',
      headingSource: 'Just some prose.',
      startLine: 1,
      endLine: 3,
      bulletCount: 0,
    })
    expect(renderOutline(index, note)).toBe('- sec_0: Just some prose. (lines 1-3, 2 lines)')
  })

  it('does not split on H4+ headings — they stay inside their section', () => {
    const note = '## Alpha\n\nintro\n\n#### deep dive\n\nmore text\n'
    const index = indexSections(note)
    expect(index.sections).toHaveLength(1)
    expect(index.sections[0]).toMatchObject({ id: 'sec_0', title: 'Alpha', startLine: 1, endLine: 7 })
    expect(index.sections[0].blockIds).toEqual(['b1', 'b2', 'b3', 'b4'])
  })

  it('absorbs the opening H1 into sec_0 but a later H1 opens the next section', () => {
    const note = '# Top\n\nintro line\n\n# Next Zone\n\nbody line\n'
    const index = indexSections(note)
    expect(index.sections.map((section) => section.id)).toEqual(['sec_0', 'sec_1'])
    expect(index.sections[0]).toMatchObject({ headingSource: '# Top', startLine: 1, endLine: 3 })
    expect(index.sections[1]).toMatchObject({
      title: 'Next Zone',
      headingSource: '# Next Zone',
      startLine: 5,
      endLine: 7,
    })
    expect(renderOutline(index, note)).toBe(
      ['- sec_0: # Top (lines 1-3, 2 lines)', '- sec_1: # Next Zone (lines 5-7, 2 lines)'].join('\n'),
    )
  })

  it('still indexes a heading-only section by its heading line', () => {
    const note = '## Solo\n'
    const index = indexSections(note)
    expect(index.sections).toHaveLength(1)
    expect(index.sections[0]).toMatchObject({ id: 'sec_0', startLine: 1, endLine: 1, bulletCount: 0 })
    expect(renderOutline(index, note)).toBe('- sec_0: ## Solo (lines 1-1, 1 line)')
  })

  it('truncates the sec_0 title to 60 chars', () => {
    const note = `${'x'.repeat(80)}\n`
    expect(indexSections(note).sections[0].title).toBe('x'.repeat(60))
  })
})

describe('isSectionId', () => {
  it('accepts exactly sec_<digits>', () => {
    expect(isSectionId('sec_0')).toBe(true)
    expect(isSectionId('sec_12')).toBe(true)
    expect(isSectionId('sec_')).toBe(false)
    expect(isSectionId('sec_x')).toBe(false)
    expect(isSectionId('SEC_1')).toBe(false)
    expect(isSectionId('Risks')).toBe(false)
    expect(isSectionId('')).toBe(false)
  })
})
