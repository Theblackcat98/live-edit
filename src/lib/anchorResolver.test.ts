import { describe, expect, it } from 'vitest'
import { resolveAnchor } from './anchorResolver'

// --- fixtures -------------------------------------------------------------------

/**
 * The representative V2 note — mirrors scripts/spike-v2-serving.mjs's NOTE.
 * Sections resolve as: sec_0 = lines 1-3 (preamble/title), sec_1 = 5-9
 * (Timeline), sec_2 = 11-15 (Risks), sec_3 = 17-20 (Open Questions).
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

/**
 * No blank lines between heading and bullets, so no near-identical
 * blank-anchored windows can shadow the true tier 4 window — margins here
 * come from the content alone.
 */
const NEAR_DUPLICATES = `## Reminders
- Send the venue booking reminder on Monday morning
- Send the vendor booking reminder on Monday morning
`

/** Smart quotes in the note; the worker quotes them back straight (tier 4 drift). */
const SMART_QUOTES = `## Slogans
- The banner reads “Ship it” beside the main stage entrance
`

// --- tier 1: exact ------------------------------------------------------------------

describe('tier 1 — exact raw match', () => {
  it('resolves a unique verbatim bullet to its absolute line', () => {
    const result = resolveAnchor(NOTE, 'sec_2', '- Vendor delays could slip Q4')
    expect(result).toEqual({
      status: 'resolved',
      tier: 1,
      startLine: 14,
      endLine: 14,
      matchedText: '- Vendor delays could slip Q4',
    })
    expect(result.similarity).toBeUndefined()
  })

  it('resolves a mid-line quote to the line containing it', () => {
    const result = resolveAnchor(NOTE, 'sec_2', 'Vendor delays could slip')
    expect(result.status).toBe('resolved')
    expect(result.tier).toBe(1)
    expect(result.startLine).toBe(14)
    expect(result.endLine).toBe(14)
    expect(result.matchedText).toBe('- Vendor delays could slip Q4')
  })

  it('resolves a multi-line quote to the covering span', () => {
    const result = resolveAnchor(NOTE, 'sec_2', '- API rate limits under peak load\n- Vendor delays could slip Q4')
    expect(result.status).toBe('resolved')
    expect(result.tier).toBe(1)
    expect(result.startLine).toBe(13)
    expect(result.endLine).toBe(14)
    expect(result.matchedText).toBe('- API rate limits under peak load\n- Vendor delays could slip Q4')
  })

  it('resolves in the preamble section too', () => {
    const result = resolveAnchor(NOTE, 'sec_0', '# Project Launch Plan')
    expect(result.status).toBe('resolved')
    expect(result.tier).toBe(1)
    expect(result.startLine).toBe(1)
    expect(result.endLine).toBe(1)
  })

  it('stops as ambiguous on a duplicate match instead of falling through', () => {
    const dupes = '## Dupes\n\n- alpha one\n- alpha one\n'
    const result = resolveAnchor(dupes, 'sec_0', '- alpha one')
    expect(result.status).toBe('unresolved')
    expect(result.tier).toBe(1)
    expect(result.reason).toBe('ambiguous')
    expect(result.startLine).toBe(0)
  })
})

// --- tier 2: normalized ----------------------------------------------------------------

describe('tier 2 — whitespace/bullet-normalized match', () => {
  it('resolves bullet-char drift (* vs -) at tier 2, not tier 4', () => {
    const result = resolveAnchor(NOTE, 'sec_1', '* Finalize vendor contracts by Nov 20')
    expect(result.status).toBe('resolved')
    expect(result.tier).toBe(2)
    expect(result.startLine).toBe(7)
    expect(result.endLine).toBe(7)
    expect(result.matchedText).toBe('- Finalize vendor contracts by Nov 20')
    expect(result.similarity).toBeUndefined() // exact after normalization — no fuzzy score
  })

  it('resolves whitespace reflow at tier 2', () => {
    const result = resolveAnchor(NOTE, 'sec_1', '-   Finalize   vendor  contracts by Nov 20')
    expect(result.status).toBe('resolved')
    expect(result.tier).toBe(2)
    expect(result.startLine).toBe(7)
  })

  it('stops as ambiguous when normalization collapses two distinct bullets into one', () => {
    const pair = '## Pair\n\n- alpha   beta\n- alpha beta\n'
    // Raw match is absent (tier 1 finds nothing); normalization makes both
    // bullets identical, so tier 2 must stop rather than guess.
    const result = resolveAnchor(pair, 'sec_0', '* alpha   beta')
    expect(result.status).toBe('unresolved')
    expect(result.tier).toBe(2)
    expect(result.reason).toBe('ambiguous')
  })

  it('does NOT absorb smart/straight quote drift — that is fuzzy-tier work', () => {
    const result = resolveAnchor(SMART_QUOTES, 'sec_0', '- The banner reads "Ship it" beside the main stage entrance')
    expect(result.status).toBe('resolved')
    expect(result.tier).toBe(4) // quote chars differ: tiers 1-3 cannot match
    expect(result.startLine).toBe(2)
    expect(result.endLine).toBe(2)
    expect(result.similarity).toBeDefined()
    expect(result.similarity).toBeGreaterThanOrEqual(0.95)
    expect(result.margin).toBeGreaterThanOrEqual(0.12)
  })
})

// --- tier 3: ellipsis -------------------------------------------------------------------

describe('tier 3 — ellipsis span', () => {
  it('resolves prefix ... suffix to the unique covering span', () => {
    const result = resolveAnchor(
      NOTE,
      'sec_2',
      '- API rate limits under peak load\n...\n- Hiring timeline for frontend lead',
    )
    expect(result.status).toBe('resolved')
    expect(result.tier).toBe(3)
    expect(result.startLine).toBe(13)
    expect(result.endLine).toBe(15)
    expect(result.matchedText).toBe(
      '- API rate limits under peak load\n- Vendor delays could slip Q4\n- Hiring timeline for frontend lead',
    )
  })

  it('accepts the single-character ellipsis … as well', () => {
    const result = resolveAnchor(NOTE, 'sec_1', '- Finalize vendor contracts…\n- Public launch Dec 15')
    expect(result.status).toBe('resolved')
    expect(result.tier).toBe(3)
    expect(result.startLine).toBe(7)
    expect(result.endLine).toBe(9)
  })

  it('is skipped when an ellipsis side is too short, falling through to tier 4', () => {
    const result = resolveAnchor(NOTE, 'sec_1', '- Finalize vendor...')
    expect(result.status).toBe('unresolved')
    expect(result.tier).toBe(4) // suffix under 3 chars: tier 3 never engaged
    expect(result.reason).toBe('low-similarity')
  })
})

// --- tier 4: fuzzy ------------------------------------------------------------------------

describe('tier 4 — sliding-window Levenshtein', () => {
  it('resolves a single-character typo with similarity and margin reported', () => {
    const result = resolveAnchor(NOTE, 'sec_2', '- Vendor delays could slip Qx')
    expect(result.status).toBe('resolved')
    expect(result.tier).toBe(4)
    expect(result.startLine).toBe(14)
    expect(result.endLine).toBe(14)
    expect(result.matchedText).toBe('- Vendor delays could slip Q4')
    expect(result.similarity).toBeGreaterThanOrEqual(0.88)
    expect(result.margin).toBeGreaterThan(0.12)
  })

  it('reports low-similarity (with the best score) below the 0.88 floor', () => {
    const result = resolveAnchor(NOTE, 'sec_2', '- Something about zebras and astronomy instead')
    expect(result.status).toBe('unresolved')
    expect(result.tier).toBe(4)
    expect(result.reason).toBe('low-similarity')
    expect(result.similarity).toBeDefined()
    expect(result.similarity).toBeLessThan(0.88)
    expect(result.margin).toBeUndefined()
  })

  it('reports no-margin when two different anchors are near-equally good', () => {
    const result = resolveAnchor(NEAR_DUPLICATES, 'sec_0', '- Send the venue booking reminder on Monday moring')
    expect(result.status).toBe('unresolved')
    expect(result.tier).toBe(4)
    expect(result.reason).toBe('no-margin')
    expect(result.similarity).toBeGreaterThanOrEqual(0.88) // the best window is good…
    expect(result.margin).toBeDefined()
    expect(result.margin).toBeLessThan(0.12) // …but the vendor twin is nearly as good
  })

  it('rounds similarity and margin to 3 decimals', () => {
    const result = resolveAnchor(NOTE, 'sec_2', '- Vendor delays could slip Qx')
    // 1 − 1/29 = 0.9655… → 0.966
    expect(result.similarity).toBe(0.966)
    expect(result.margin).toBe(Math.round(result.margin! * 1000) / 1000)
  })
})

// --- guards ---------------------------------------------------------------------------------

describe('resolveAnchor guards', () => {
  it('rejects an empty find_text before even looking up the section', () => {
    const result = resolveAnchor(NOTE, 'sec_99', '   ')
    expect(result.status).toBe('unresolved')
    expect(result.tier).toBeNull()
    expect(result.reason).toBe('empty-find-text')
  })

  it('rejects an unknown section id', () => {
    const result = resolveAnchor(NOTE, 'sec_99', '- Public launch Dec 15')
    expect(result.status).toBe('unresolved')
    expect(result.tier).toBeNull()
    expect(result.reason).toBe('section-not-found')
    expect(result.startLine).toBe(0)
    expect(result.endLine).toBe(0)
    expect(result.matchedText).toBe('')
  })

  it('keeps every failure typed — never throws on adversarial input', () => {
    expect(resolveAnchor('', 'sec_0', '...').reason).toBe('section-not-found')
    expect(resolveAnchor(NOTE, 'sec_1', '...').reason).toBe('low-similarity') // no usable ellipsis sides
    const typo = resolveAnchor(NOTE, 'sec_3', '- Do we need a beta cohorts')
    expect(typo.status).toBe('resolved')
    expect(typo.tier).toBe(4)
    expect(typo.startLine).toBe(20)
    expect(typo.endLine).toBe(20)
  })
})
