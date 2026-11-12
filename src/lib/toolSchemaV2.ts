/**
 * The V2 worker's tool-call schemas and parser (P3 consumes).
 *
 * The 1.7B worker answers every edit turn with exactly one JSON tool call —
 * insert_content / replace_spans / delete_spans — schema-constrained via
 * llama.cpp `response_format: { type: 'json_schema', json_schema: { schema } }`,
 * the route validated 3/3 conforming in docs/spikes/V2-serving.md §C. The
 * schema constrains generation but small models still drift in the gaps the
 * schema can't see (wrong tool name under json_object, alias-shaped keys,
 * untrimmed text), so parseV2ToolCall is the typed gate: fence-stripping,
 * JSON.parse, per-call validation with field-naming errors specific enough
 * to feed straight back to the worker as retry feedback.
 *
 * Two known leniencies, both deliberate: `sectionId` is accepted as an alias
 * for `section_id` (the spike's live runs emitted both shapes), and unknown
 * extra properties are ignored (the strict schemas govern generation; the
 * parser only enforces what applying the call needs). Every accepted string
 * field is trimmed before it reaches the pipeline.
 */

export type V2ToolName = 'insert_content' | 'replace_spans' | 'delete_spans'

export const V2_TOOL_NAMES: V2ToolName[] = ['insert_content', 'replace_spans', 'delete_spans']

export type V2InsertPosition =
  | 'append_to_section'
  | 'prepend_to_section'
  | 'after_anchor'
  | 'before_anchor'
  | 'new_section_at_end'

export const V2_INSERT_POSITIONS: V2InsertPosition[] = [
  'append_to_section',
  'prepend_to_section',
  'after_anchor',
  'before_anchor',
  'new_section_at_end',
]

export interface InsertContentCall {
  tool: 'insert_content'
  section_id: string
  position: V2InsertPosition
  /** Required in spirit for after_anchor/before_anchor; left optional to match the schema. */
  anchor_snippet?: string
  new_markdown: string
}

export interface SpanEdit {
  section_id: string
  find_text: string
  replace_with: string
}

export interface ReplaceSpansCall {
  tool: 'replace_spans'
  edits: SpanEdit[]
}

export interface DeleteTarget {
  section_id: string
  find_text: string
}

export interface DeleteSpansCall {
  tool: 'delete_spans'
  targets: DeleteTarget[]
}

export type V2ToolCall = InsertContentCall | ReplaceSpansCall | DeleteSpansCall

export type ParseResult = { ok: true; call: V2ToolCall } | { ok: false; error: string }

/**
 * The three strict JSON Schemas, keyed by tool name, ready to drop into
 * `response_format: { type: 'json_schema', json_schema: { schema } }` —
 * the winning grammar route from V2-serving.md §C. Strict: no additional
 * properties, enums for `tool` and `position`, minItems 1 on the span arrays
 * (a zero-edit call is meaningless, not empty).
 */
export const V2_RESPONSE_SCHEMAS: Record<V2ToolName, object> = {
  insert_content: {
    type: 'object',
    properties: {
      tool: { type: 'string', enum: ['insert_content'] },
      section_id: { type: 'string' },
      position: { type: 'string', enum: [...V2_INSERT_POSITIONS] },
      anchor_snippet: { type: 'string' },
      new_markdown: { type: 'string' },
    },
    required: ['tool', 'section_id', 'position', 'new_markdown'],
    additionalProperties: false,
  },
  replace_spans: {
    type: 'object',
    properties: {
      tool: { type: 'string', enum: ['replace_spans'] },
      edits: {
        type: 'array',
        minItems: 1,
        items: {
          type: 'object',
          properties: {
            section_id: { type: 'string' },
            find_text: { type: 'string' },
            replace_with: { type: 'string' },
          },
          required: ['section_id', 'find_text', 'replace_with'],
          additionalProperties: false,
        },
      },
    },
    required: ['tool', 'edits'],
    additionalProperties: false,
  },
  delete_spans: {
    type: 'object',
    properties: {
      tool: { type: 'string', enum: ['delete_spans'] },
      targets: {
        type: 'array',
        minItems: 1,
        items: {
          type: 'object',
          properties: {
            section_id: { type: 'string' },
            find_text: { type: 'string' },
          },
          required: ['section_id', 'find_text'],
          additionalProperties: false,
        },
      },
    },
    required: ['tool', 'targets'],
    additionalProperties: false,
  },
}

/**
 * Parses one worker reply into a typed V2ToolCall. Tolerates ``` fences,
 * accepts `sectionId` as an alias for `section_id`, trims string fields, and
 * fails with an error naming the offending field (tests assert the field
 * name appears) — the error text doubles as the worker's retry feedback.
 */
export function parseV2ToolCall(text: string): ParseResult {
  const cleaned = stripFences(text)
  let parsed: unknown
  try {
    parsed = JSON.parse(cleaned)
  } catch (error) {
    return { ok: false, error: `invalid JSON: ${error instanceof Error ? error.message : String(error)}` }
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return { ok: false, error: 'tool call must be a JSON object' }
  }
  const raw = parsed as Record<string, unknown>

  const tool = raw.tool
  if (typeof tool !== 'string') {
    return { ok: false, error: `missing required field "tool" (expected one of ${V2_TOOL_NAMES.join(', ')})` }
  }
  switch (tool) {
    case 'insert_content':
      return parseInsertContent(raw)
    case 'replace_spans':
      return parseReplaceSpans(raw)
    case 'delete_spans':
      return parseDeleteSpans(raw)
    default:
      return { ok: false, error: `unknown tool "${tool}" (expected one of ${V2_TOOL_NAMES.join(', ')})` }
  }
}

// --- per-tool validators ----------------------------------------------------------

function parseInsertContent(raw: Record<string, unknown>): ParseResult {
  const sectionId = requireString(raw, 'section_id', ['sectionId'])
  if ('error' in sectionId) return { ok: false, error: `insert_content: ${sectionId.error}` }
  const position = raw.position
  if (typeof position !== 'string' || !V2_INSERT_POSITIONS.includes(position as V2InsertPosition)) {
    return {
      ok: false,
      error: `insert_content: "position" must be one of ${V2_INSERT_POSITIONS.join(', ')}${
        typeof position === 'string' ? ` (got "${position}")` : ''
      }`,
    }
  }
  const newMarkdown = requireString(raw, 'new_markdown')
  if ('error' in newMarkdown) return { ok: false, error: `insert_content: ${newMarkdown.error}` }

  const call: InsertContentCall = {
    tool: 'insert_content',
    section_id: sectionId.value,
    position: position as V2InsertPosition,
    new_markdown: newMarkdown.value,
  }
  if (raw.anchor_snippet !== undefined) {
    const anchor = requireString(raw, 'anchor_snippet')
    if ('error' in anchor) return { ok: false, error: `insert_content: ${anchor.error}` }
    call.anchor_snippet = anchor.value
  }
  return { ok: true, call }
}

function parseReplaceSpans(raw: Record<string, unknown>): ParseResult {
  const edits = raw.edits
  if (!Array.isArray(edits) || edits.length === 0) {
    return { ok: false, error: 'replace_spans: "edits" must be an array with at least 1 item' }
  }
  const parsed: SpanEdit[] = []
  for (let index = 0; index < edits.length; index += 1) {
    const item = edits[index]
    if (typeof item !== 'object' || item === null || Array.isArray(item)) {
      return { ok: false, error: `replace_spans: edits[${index}] must be an object` }
    }
    const record = item as Record<string, unknown>
    const sectionId = requireString(record, 'section_id', ['sectionId'])
    if ('error' in sectionId) return { ok: false, error: `replace_spans edits[${index}]: ${sectionId.error}` }
    const findText = requireString(record, 'find_text')
    if ('error' in findText) return { ok: false, error: `replace_spans edits[${index}]: ${findText.error}` }
    const replaceWith = requireString(record, 'replace_with')
    if ('error' in replaceWith) return { ok: false, error: `replace_spans edits[${index}]: ${replaceWith.error}` }
    parsed.push({ section_id: sectionId.value, find_text: findText.value, replace_with: replaceWith.value })
  }
  return { ok: true, call: { tool: 'replace_spans', edits: parsed } }
}

function parseDeleteSpans(raw: Record<string, unknown>): ParseResult {
  const targets = raw.targets
  if (!Array.isArray(targets) || targets.length === 0) {
    return { ok: false, error: 'delete_spans: "targets" must be an array with at least 1 item' }
  }
  const parsed: DeleteTarget[] = []
  for (let index = 0; index < targets.length; index += 1) {
    const item = targets[index]
    if (typeof item !== 'object' || item === null || Array.isArray(item)) {
      return { ok: false, error: `delete_spans: targets[${index}] must be an object` }
    }
    const record = item as Record<string, unknown>
    const sectionId = requireString(record, 'section_id', ['sectionId'])
    if ('error' in sectionId) return { ok: false, error: `delete_spans targets[${index}]: ${sectionId.error}` }
    const findText = requireString(record, 'find_text')
    if ('error' in findText) return { ok: false, error: `delete_spans targets[${index}]: ${findText.error}` }
    parsed.push({ section_id: sectionId.value, find_text: findText.value })
  }
  return { ok: true, call: { tool: 'delete_spans', targets: parsed } }
}

/**
 * Reads a required string field, optionally accepting aliases (`sectionId`
 * for `section_id` — the field name in the error is always the canonical
 * one), trimmed. `raw[field]` wins when both spellings are present.
 */
function requireString(
  raw: Record<string, unknown>,
  field: string,
  aliases: string[] = [],
): { value: string } | { error: string } {
  const value = raw[field] ?? (aliases.length ? aliases.map((alias) => raw[alias]).find((v) => v !== undefined) : undefined)
  if (value === undefined) {
    return { error: `missing required field "${field}"` }
  }
  if (typeof value !== 'string') {
    return { error: `field "${field}" must be a string` }
  }
  return { value: value.trim() }
}

/** Strips one optional ```/```json fence block, else passes the text through. */
function stripFences(text: string): string {
  const match = text.match(/```(?:json)?\s*([\s\S]*?)```/)
  return (match ? match[1] : text).trim()
}
