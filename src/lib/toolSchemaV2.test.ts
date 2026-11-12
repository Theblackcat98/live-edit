import { describe, expect, it } from 'vitest'
import {
  V2_INSERT_POSITIONS,
  V2_RESPONSE_SCHEMAS,
  V2_TOOL_NAMES,
  parseV2ToolCall,
  type V2ToolCall,
} from './toolSchemaV2'

// --- accepted calls -----------------------------------------------------------------

describe('parseV2ToolCall — accepted calls', () => {
  it('accepts a full insert_content call and trims its strings', () => {
    const text = JSON.stringify({
      tool: 'insert_content',
      section_id: '  sec_2  ',
      position: 'after_anchor',
      anchor_snippet: ' - Vendor delays could slip Q4 ',
      new_markdown: '- Conference venue availability during Dec 15 launch\n',
    })
    const result = parseV2ToolCall(text)
    expect(result.ok).toBe(true)
    if (!result.ok || result.call.tool !== 'insert_content') return expect.unreachable()
    expect(result.call).toEqual({
      tool: 'insert_content',
      section_id: 'sec_2',
      position: 'after_anchor',
      anchor_snippet: '- Vendor delays could slip Q4',
      new_markdown: '- Conference venue availability during Dec 15 launch',
    })
  })

  it('accepts a replace_spans call with multiple edits', () => {
    const result = parseV2ToolCall(
      JSON.stringify({
        tool: 'replace_spans',
        edits: [
          { section_id: 'sec_1', find_text: '- Public launch Dec 15', replace_with: '- Public launch Dec 20' },
          { section_id: 'sec_2', find_text: '- API rate limits under peak load', replace_with: '- API limits raised for Q4' },
        ],
      }),
    )
    expect(result.ok).toBe(true)
    if (!result.ok || result.call.tool !== 'replace_spans') return expect.unreachable()
    expect(result.call.edits).toHaveLength(2)
    expect(result.call.edits[1]).toEqual({
      section_id: 'sec_2',
      find_text: '- API rate limits under peak load',
      replace_with: '- API limits raised for Q4',
    })
  })

  it('accepts a delete_spans call', () => {
    const result = parseV2ToolCall(
      JSON.stringify({
        tool: 'delete_spans',
        targets: [{ section_id: 'sec_3', find_text: '- Do we need a beta cohort?' }],
      }),
    )
    expect(result.ok).toBe(true)
    if (!result.ok) return expect.unreachable()
    expect(result.call).toEqual({
      tool: 'delete_spans',
      targets: [{ section_id: 'sec_3', find_text: '- Do we need a beta cohort?' }],
    })
  })

  it('accepts sectionId as an alias for section_id, at call and item level', () => {
    const insert = parseV2ToolCall(
      JSON.stringify({
        tool: 'insert_content',
        sectionId: 'sec_1',
        position: 'append_to_section',
        new_markdown: '- One more milestone',
      }),
    )
    expect(insert.ok).toBe(true)
    if (insert.ok && insert.call.tool === 'insert_content') {
      expect(insert.call.section_id).toBe('sec_1')
    } else {
      expect.unreachable()
    }

    const replace = parseV2ToolCall(
      JSON.stringify({
        tool: 'replace_spans',
        edits: [{ sectionId: ' sec_2 ', find_text: '- Hiring timeline for frontend lead', replace_with: '- Hiring timeline locked' }],
      }),
    )
    expect(replace.ok).toBe(true)
    if (replace.ok && replace.call.tool === 'replace_spans') {
      expect(replace.call.edits[0].section_id).toBe('sec_2') // alias accepted AND trimmed
    } else {
      expect.unreachable()
    }

    const del = parseV2ToolCall(
      JSON.stringify({
        tool: 'delete_spans',
        targets: [{ sectionId: 'sec_2', find_text: '- Vendor delays could slip Q4' }],
      }),
    )
    expect(del.ok).toBe(true)
  })

  it('tolerates ```json fences and plain ``` fences', () => {
    const call = '{"tool":"delete_spans","targets":[{"section_id":"sec_2","find_text":"- API rate limits under peak load"}]}'
    expect(parseV2ToolCall('```json\n' + call + '\n```').ok).toBe(true)
    expect(parseV2ToolCall('```\n' + call + '\n```').ok).toBe(true)
  })

  it('ignores unknown extra properties instead of failing the call', () => {
    const result = parseV2ToolCall(
      JSON.stringify({
        tool: 'insert_content',
        section_id: 'sec_0',
        position: 'prepend_to_section',
        new_markdown: 'Added context',
        confidence: 0.42, // not in the schema; harmless to the applier
      }),
    )
    expect(result.ok).toBe(true)
  })
})

// --- rejections -----------------------------------------------------------------------

describe('parseV2ToolCall — rejections', () => {
  const expectFieldInError = (text: string, field: string) => {
    const result = parseV2ToolCall(text)
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.error).toContain(field)
    return result
  }

  it('rejects an unknown tool name, naming the tool field', () => {
    const result = expectFieldInError('{"tool":"rewrite_note","section_id":"sec_1"}', 'tool')
    if (!result.ok) expect(result.error).toContain('rewrite_note')
  })

  it('rejects a missing tool field', () => {
    expectFieldInError('{"edits":[]}', 'tool')
  })

  it('rejects a missing find_text, naming find_text', () => {
    expectFieldInError(
      '{"tool":"replace_spans","edits":[{"section_id":"sec_2","replace_with":"x"}]}',
      'find_text',
    )
    expectFieldInError('{"tool":"delete_spans","targets":[{"section_id":"sec_2"}]}', 'find_text')
  })

  it('rejects empty edits/targets arrays', () => {
    expectFieldInError('{"tool":"replace_spans","edits":[]}', 'edits')
    expectFieldInError('{"tool":"delete_spans","targets":[]}', 'targets')
    expectFieldInError('{"tool":"replace_spans"}', 'edits')
  })

  it('rejects a bad position enum value, naming position', () => {
    const result = expectFieldInError(
      '{"tool":"insert_content","section_id":"sec_1","position":"somewhere_in_the_middle","new_markdown":"x"}',
      'position',
    )
    if (!result.ok) expect(result.error).toContain('somewhere_in_the_middle')
  })

  it('rejects a missing position', () => {
    expectFieldInError('{"tool":"insert_content","section_id":"sec_1","new_markdown":"x"}', 'position')
  })

  it('rejects a missing section_id (alias absent too), naming section_id', () => {
    expectFieldInError('{"tool":"insert_content","position":"append_to_section","new_markdown":"x"}', 'section_id')
    expectFieldInError('{"tool":"replace_spans","edits":[{"find_text":"x","replace_with":"y"}]}', 'section_id')
  })

  it('rejects non-string fields, naming the field', () => {
    expectFieldInError('{"tool":"insert_content","section_id":42,"position":"append_to_section","new_markdown":"x"}', 'section_id')
    expectFieldInError('{"tool":"replace_spans","edits":[{"section_id":"sec_1","find_text":7,"replace_with":"y"}]}', 'find_text')
  })

  it('rejects non-JSON and non-object payloads', () => {
    const parse = parseV2ToolCall('not json at all {')
    expect(parse.ok).toBe(false)
    if (!parse.ok) expect(parse.error).toContain('invalid JSON')
    const array = parseV2ToolCall('[{"tool":"delete_spans"}]')
    expect(array.ok).toBe(false)
    if (!array.ok) expect(array.error).toContain('JSON object')
  })
})

// --- schemas --------------------------------------------------------------------------

interface SchemaShape {
  type: string
  required: string[]
  additionalProperties: boolean
  properties: Record<string, { type: string; enum?: string[]; minItems?: number; items?: SchemaShape }>
}

const schemaOf = (tool: (typeof V2_TOOL_NAMES)[number]) => V2_RESPONSE_SCHEMAS[tool] as SchemaShape

describe('V2_RESPONSE_SCHEMAS', () => {
  it('covers exactly the three V2 tool names', () => {
    expect(Object.keys(V2_RESPONSE_SCHEMAS).sort()).toEqual([...V2_TOOL_NAMES].sort())
  })

  it('is strict and tool-typed: object, additionalProperties false, enum tool', () => {
    for (const tool of V2_TOOL_NAMES) {
      const schema = schemaOf(tool)
      expect(schema.type).toBe('object')
      expect(schema.additionalProperties).toBe(false)
      expect(schema.required).toContain('tool')
      expect(schema.properties.tool.enum).toEqual([tool])
    }
  })

  it('pins the insert_content position enum to the five supported positions', () => {
    const schema = schemaOf('insert_content')
    expect(schema.properties.position.enum).toEqual([...V2_INSERT_POSITIONS])
    expect(schema.required).toEqual(expect.arrayContaining(['tool', 'section_id', 'position', 'new_markdown']))
    expect(schema.properties.anchor_snippet.type).toBe('string')
  })

  it('requires non-empty span arrays with all three edit fields (replace_spans)', () => {
    const items = schemaOf('replace_spans').properties.edits.items as SchemaShape
    expect(schemaOf('replace_spans').properties.edits.minItems).toBe(1)
    expect(items.required).toEqual(['section_id', 'find_text', 'replace_with'])
    expect(items.additionalProperties).toBe(false)
  })

  it('requires non-empty span arrays with both target fields (delete_spans)', () => {
    const items = schemaOf('delete_spans').properties.targets.items as SchemaShape
    expect(schemaOf('delete_spans').properties.targets.minItems).toBe(1)
    expect(items.required).toEqual(['section_id', 'find_text'])
    expect(items.additionalProperties).toBe(false)
  })

  it('exercises the parsed union against every schema key (typing smoke test)', () => {
    const calls: V2ToolCall[] = []
    for (const tool of V2_TOOL_NAMES) {
      const payload: Record<string, unknown> =
        tool === 'insert_content'
          ? { tool, section_id: 'sec_1', position: 'append_to_section', new_markdown: 'x' }
          : tool === 'replace_spans'
            ? { tool, edits: [{ section_id: 'sec_1', find_text: 'x', replace_with: 'y' }] }
            : { tool, targets: [{ section_id: 'sec_1', find_text: 'x' }] }
      const result = parseV2ToolCall(JSON.stringify(payload))
      expect(result.ok).toBe(true)
      if (result.ok) calls.push(result.call)
    }
    expect(calls.map((call) => call.tool)).toEqual(V2_TOOL_NAMES)
  })
})
