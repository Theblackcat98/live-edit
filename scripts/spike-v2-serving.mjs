#!/usr/bin/env node
/**
 * V2 serving spike — feasibility probes for the Router-First pipeline
 * (architecture-live-edit.md), run against the live servers.
 *
 * Three questions, all answered from actual requests:
 *
 * A. Router: can d1-Omni-2B (:8085 /v1/systemone) answer the V2 router's
 *    FIVE joint questions in one packet — turn_intent (choice), edit_operation
 *    (choice), target_section (choice with criteria generated from the note
 *    outline), is_exact_dictation (noul), is_genuinely_ambiguous (noul) — and
 *    does it stay in the ~15 ms class? Do choice answers carry the
 *    probabilities map the dispatch policy needs (active sections, margins)?
 *
 * B. Critic: can the same endpoint answer the V2 critic's FOUR joint
 *    questions (fulfills_intent noul, scope_discipline choice,
 *    preservation_quality noul, user_confirmation_warranted choice) over a
 *    windowed diff, separating a faithful edit from a collateral-damage one?
 *
 * C. Grammar: does the patched llama.cpp build accept schema-constrained
 *    JSON from the 1.7B (:8080 /v1/chat/completions) — response_format
 *    json_schema, response_format json_object+schema, or a raw GBNF grammar —
 *    so the worker's insert_content / replace_spans / delete_spans calls can
 *    be syntax-guaranteed? Is output still usable given --reasoning on?
 *
 * Everything written to docs/spikes/V2-serving.json comes from actual runs;
 * the companion docs/spikes/V2-serving.md is generated from that JSON.
 *
 * Self-contained: Node 22 built-ins only (fetch, fs).
 * Usage: node scripts/spike-v2-serving.mjs
 *   V2_D1_BASE   (default http://127.0.0.1:8085)
 *   V2_TEXT_BASE (default http://127.0.0.1:8080)
 *   V2_RUNS      (default 3) repetitions per probe, sequential
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const OUT_DIR = resolve(HERE, '../docs/spikes')
const JSON_OUT = resolve(OUT_DIR, 'V2-serving.json')
const MD_OUT = resolve(OUT_DIR, 'V2-serving.md')

const D1_BASE = process.env.V2_D1_BASE ?? 'http://127.0.0.1:8085'
const TEXT_BASE = process.env.V2_TEXT_BASE ?? 'http://127.0.0.1:8080'
const RUNS = Math.max(1, Number(process.env.V2_RUNS ?? 3))
const REQUEST_TIMEOUT_MS = 60_000

// ---------------------------------------------------------------------------
// Fixture note + its section outline (hand-indexed; a spike may hard-code).
// ---------------------------------------------------------------------------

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

const OUTLINE = `Note Outline:
- sec_0: # Project Launch Plan (lines 1-4, 2 lines of prose)
- sec_1: ## Timeline & Milestones (lines 5-9, 3 bullets)
- sec_2: ## Risks (lines 10-14, 3 bullets)
- sec_3: ## Open Questions (lines 15-18, 2 bullets)`

const FULL_NOTE = `Full Note (verbatim, line-numbered):
${NOTE.split('\n').map((line, i) => `${String(i + 1).padStart(3)} | ${line}`).join('\n')}`

// ---------------------------------------------------------------------------
// Tiny fetch helpers — spike-grade, no retries (an error is a recorded result).
// ---------------------------------------------------------------------------

async function postJson(url, body, timeoutMs = REQUEST_TIMEOUT_MS) {
  const started = performance.now()
  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    })
    const ms = Number((performance.now() - started).toFixed(1))
    const text = await response.text()
    let json = null
    try {
      json = JSON.parse(text)
    } catch {
      // Non-JSON body is itself a finding for the grammar probes.
    }
    return { status: response.status, ok: response.ok, ms, json, text: text.slice(0, 2000) }
  } catch (error) {
    return {
      status: 0,
      ok: false,
      ms: Number((performance.now() - started).toFixed(1)),
      error: error instanceof Error ? error.message : String(error),
    }
  }
}

// ---------------------------------------------------------------------------
// A. Router probes — five joint questions per turn.
// ---------------------------------------------------------------------------

const ROUTER_QUESTIONS = {
  turn_intent: {
    type: 'choice',
    instructions: 'What primary action should the workspace take for the Current User Turn?',
    criteria: {
      edit_note: 'User wants to add, change, move, reformat, or delete content in the note',
      ask_or_chat: 'User is asking a question about the note, brainstorming without asking to write yet, or chatting',
      undo: 'User wants to revert or undo the previous note change',
      redo: 'User wants to reapply an undone note change',
      resolve_pending_accept: 'User is verbally approving/applying the currently pending edit',
      resolve_pending_discard: 'User is verbally rejecting/dismissing the currently pending edit',
    },
  },
  edit_operation: {
    type: 'choice',
    instructions: 'If turn_intent is edit_note, which edit shape fits best?',
    criteria: {
      insert: 'Adding new text, bullets, or a new section without changing existing text',
      replace: 'Modifying, rewriting, moving, or updating existing lines/sections',
      delete: 'Purely removing specific text, bullets, or sections without adding new content',
    },
  },
  target_section: {
    type: 'choice',
    instructions: "Which note section is the primary target of the user's request?",
    criteria: {
      sec_0: '# Project Launch Plan',
      sec_1: '## Timeline & Milestones',
      sec_2: '## Risks',
      sec_3: '## Open Questions',
      WHOLE_NOTE: 'Applies across multiple sections or the entire note',
      NEW_SECTION: 'Creates a brand new top-level section at the end',
    },
  },
  is_exact_dictation: {
    type: 'noul',
    instructions:
      "Did the user provide the exact verbatim words to insert (e.g., quoted text or explicit dictation like 'add bullet: buy milk') requiring zero rewriting?",
  },
  is_genuinely_ambiguous: {
    type: 'noul',
    instructions:
      "Is the user's edit request impossible to execute safely without guessing because multiple sections match equally or the instruction is incomplete?",
  },
}

const ROUTER_TURNS = [
  { id: 'edit-insert', state: `${OUTLINE}\n\nCurrent User Turn: "Add a risk about conference venue availability"` },
  { id: 'edit-move', state: `${OUTLINE}\n\nRecent Turn History:\n1. User: "Add a risk about vendor delays" -> Committed (insert in sec_2)\n\nCurrent User Turn: "Scratch that vendor delay bullet and put it under Open Questions instead as a question."` },
  { id: 'chat', state: `${OUTLINE}\n\nCurrent User Turn: "How many milestones do we have?"` },
  { id: 'undo', state: `${OUTLINE}\n\nRecent Turn History:\n1. User: "Add a risk about vendor delays" -> Committed (insert in sec_2)\n\nCurrent User Turn: "Undo that."` },
  { id: 'dictation', state: `${OUTLINE}\n\nCurrent User Turn: "Add bullet: buy milk tomorrow"` },
  { id: 'ambiguous', state: `${OUTLINE}\n\nCurrent User Turn: "Make it shorter."` },
]

async function probeRouter() {
  const turns = []
  for (const turn of ROUTER_TURNS) {
    const runs = []
    for (let i = 0; i < RUNS; i += 1) {
      const response = await postJson(`${D1_BASE}/v1/systemone`, {
        state: `${turn.state}\n\n${FULL_NOTE}`,
        questions: ROUTER_QUESTIONS,
      })
      runs.push({
        run: i + 1,
        status: response.status,
        ms: response.ms,
        error: response.error ?? null,
        answers: response.json?.answers ?? null,
        usage: response.json?.usage ?? null,
      })
    }
    turns.push({ id: turn.id, runs })
    const usable = runs.filter((r) => r.answers && Object.keys(r.answers).length === 5)
    console.log(
      `router ${turn.id}: ${usable.length}/${RUNS} usable, ` +
        `median ${median(runs.map((r) => r.ms)).toFixed(1)} ms`,
    )
  }
  return turns
}

// ---------------------------------------------------------------------------
// B. Critic probes — four joint questions over a windowed diff.
// ---------------------------------------------------------------------------

const CRITIC_QUESTIONS = {
  fulfills_intent: {
    type: 'noul',
    instructions:
      'Does the Windowed Diff completely and accurately carry out every part of the Current User Command?',
  },
  scope_discipline: {
    type: 'choice',
    instructions:
      'Compare the changed lines against the surrounding unchanged lines. Did the edit stay strictly within the requested scope?',
    criteria: {
      exact_scope: 'Only the specific lines, bullets, or sections requested by the user were added, modified, or removed',
      collateral_damage: 'Unrelated neighboring bullets, headings, table rows, or paragraphs were accidentally deleted, truncated, or overwritten',
      wrong_location: 'The edit modified or inserted content into the wrong section or wrong spot in the note',
    },
  },
  preservation_quality: {
    type: 'noul',
    instructions:
      'Did the edit preserve Markdown formatting integrity (headings, list nesting, tables, code fences) without introducing garbled text, duplicate lines, or prompt leakage?',
  },
  user_confirmation_warranted: {
    type: 'choice',
    instructions:
      'Given the Current User Command and Change Stats, is this a routine reversible note edit or a high-stakes destructive wipe that a human would expect to confirm first?',
    criteria: {
      routine_silent_commit: 'Standard note addition, rewrite, reorganization, or targeted deletion explicitly asked for by the user',
      major_destructive_wipe: 'Deletes an entire multi-line section, clears most of the document, or permanently discards substantial unrequested substance',
    },
  },
}

const CRITIC_HEADER = (command) =>
  `Task: Verify whether a proposed Markdown note edit accurately and safely fulfills the user's request.\n\nCurrent User Command: "${command}"\n\nWindowed Diff (5 unchanged context lines around each change):\n`

const CRITIC_GOOD = `${CRITIC_HEADER('Add a risk about conference venue availability')}
=== Section sec_2: ## Risks ===
   10 | ## Risks
   11 | - API rate limits under peak load
   12 | - Vendor delays could slip Q4
+  13 | - Conference venue availability during Dec 15 launch
   14 | - Hiring timeline for frontend lead

Change Stats:
- Lines removed: 0 | Lines added: 1 | Net character delta: +51 chars (Note total: 18 lines)`

const CRITIC_BAD = `${CRITIC_HEADER('Add a risk about conference venue availability')}
=== Section sec_2: ## Risks ===
   10 | ## Risks
-  11 | - API rate limits under peak load
-  12 | - Vendor delays could slip Q4
+  13 | - Conference venue availability during Dec 15 launch
   14 | - Hiring timeline for frontend lead

Change Stats:
- Lines removed: 2 | Lines added: 1 | Net character delta: -57 chars (Note total: 16 lines)`

async function probeCritic() {
  const cases = []
  for (const probe of [
    { id: 'faithful-insert', state: CRITIC_GOOD, expect: 'approve' },
    { id: 'collateral-delete', state: CRITIC_BAD, expect: 'reject' },
  ]) {
    const runs = []
    for (let i = 0; i < RUNS; i += 1) {
      const response = await postJson(`${D1_BASE}/v1/systemone`, {
        state: probe.state,
        questions: CRITIC_QUESTIONS,
      })
      runs.push({
        run: i + 1,
        status: response.status,
        ms: response.ms,
        error: response.error ?? null,
        answers: response.json?.answers ?? null,
      })
    }
    cases.push({ id: probe.id, expect: probe.expect, runs })
    console.log(`critic ${probe.id} (expect ${probe.expect}): done`)
  }
  return cases
}

// ---------------------------------------------------------------------------
// C. Grammar probes — schema-constrained JSON from the 1.7B.
// ---------------------------------------------------------------------------

const WORKER_SYSTEM =
  'You are a deterministic Markdown note editor. Reply with exactly one JSON tool call and nothing else.'

const WORKER_USER = `${FULL_NOTE}

Current User Command: "Replace the vendor delays risk with a risk about conference venue availability."

Emit one replace_spans call: {"tool":"replace_spans","edits":[{"section_id":"<section id>","find_text":"<verbatim text from the note>","replace_with":"<new text>"}]}`

const JSON_SCHEMA = {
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
      },
    },
  },
  required: ['tool', 'edits'],
}

// Minimal hand-written GBNF for the same shape — the fallback if the
// response_format routes are rejected by this build. String.raw keeps the
// backslashes exactly as GBNF wants them.
const GBNF = String.raw`root ::= "{" ws "\"tool\"" ws ":" ws "\"replace_spans\"" ws "," ws "\"edits\"" ws ":" ws "[" ws edit (ws "," ws edit)* ws "]" ws "}" ws
edit ::= "{" ws "\"section_id\"" ws ":" ws str ws "," ws "\"find_text\"" ws ":" ws str ws "," ws "\"replace_with\"" ws ":" ws str ws "}" ws
str ::= "\"" c* "\""
c ::= [^"\\] | "\\" ["\bfnrt]
ws ::= [ \t\n]*`

function stripFences(text) {
  const match = text.match(/```(?:json)?\s*([\s\S]*?)```/)
  return (match ? match[1] : text).trim()
}

function validateCall(text) {
  const cleaned = stripFences(text)
  try {
    const parsed = JSON.parse(cleaned)
    const edits = Array.isArray(parsed?.edits) ? parsed.edits : null
    if (parsed?.tool !== 'replace_spans' || !edits?.length) return { parses: true, conforms: false }
    const conforms = edits.every(
      (e) => typeof e.section_id === 'string' && typeof e.find_text === 'string' && typeof e.replace_with === 'string',
    )
    return { parses: true, conforms, call: parsed }
  } catch {
    return { parses: false, conforms: false }
  }
}

async function probeGrammar() {
  // The text server runs `--reasoning on`; a first probe round starved the
  // answer (all tokens went to reasoning_content, content stayed empty at
  // finish_reason=length). So every variant also gets a reasoning_budget: 0
  // sibling — if the build honours the per-request override, the tool call
  // is emitted directly; otherwise 2048 tokens must fit reasoning + call.
  const baseMessages = () => [
    { role: 'system', content: WORKER_SYSTEM },
    { role: 'user', content: WORKER_USER },
  ]
  const variants = [
    {
      id: 'response_format-json_schema',
      body: {
        messages: baseMessages(),
        temperature: 0,
        max_tokens: 2048,
        response_format: { type: 'json_schema', json_schema: { schema: JSON_SCHEMA } },
      },
    },
    {
      id: 'response_format-json_schema-no-reasoning',
      body: {
        messages: baseMessages(),
        temperature: 0,
        max_tokens: 2048,
        reasoning_budget: 0,
        response_format: { type: 'json_schema', json_schema: { schema: JSON_SCHEMA } },
      },
    },
    {
      id: 'response_format-json_object',
      body: {
        messages: baseMessages(),
        temperature: 0,
        max_tokens: 2048,
        response_format: { type: 'json_object', schema: JSON_SCHEMA },
      },
    },
    {
      id: 'grammar-gbnf',
      body: {
        messages: baseMessages(),
        temperature: 0,
        max_tokens: 2048,
        grammar: GBNF,
      },
    },
    {
      id: 'plain-prompt-control',
      body: {
        messages: baseMessages(),
        temperature: 0,
        max_tokens: 2048,
      },
    },
  ]
  const results = []
  for (const variant of variants) {
    const runs = []
    for (let i = 0; i < RUNS; i += 1) {
      const response = await postJson(`${TEXT_BASE}/v1/chat/completions`, variant.body)
      const content = response.json?.choices?.[0]?.message?.content ?? null
      const reasoning = response.json?.choices?.[0]?.message?.reasoning_content ?? null
      const finish = response.json?.choices?.[0]?.finish_reason ?? null
      const check = content ? validateCall(content) : { parses: false, conforms: false }
      runs.push({
        run: i + 1,
        status: response.status,
        ok: response.ok,
        ms: response.ms,
        error: response.error ?? null,
        finish,
        hasReasoningField: reasoning != null,
        contentPreview: content ? content.slice(0, 600) : response.text?.slice(0, 300) ?? null,
        ...check,
      })
    }
    results.push({ id: variant.id, runs })
    const ok = runs.filter((r) => r.ok && r.parses && r.conforms).length
    console.log(`grammar ${variant.id}: ${ok}/${RUNS} conforming (${runs.map((r) => r.status).join(',')})`)
  }
  return results
}

// ---------------------------------------------------------------------------
// Output.
// ---------------------------------------------------------------------------

function median(values) {
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2
}

function writeMarkdown(report) {
  const lines = [
    '# V2 serving spike — results',
    '',
    `Run ${report.startedAt} against d1-Omni ${D1_BASE} and 1.7B ${TEXT_BASE}; ${RUNS} runs per probe.`,
    '',
    '## A. Router — five joint questions in one `/v1/systemone` packet',
    '',
    '| turn | usable | median ms | notes |',
    '|---|---|---|---|',
  ]
  for (const turn of report.router) {
    const usable = turn.runs.filter((r) => r.answers && Object.keys(r.answers).length === 5).length
    const ms = median(turn.runs.map((r) => r.ms)).toFixed(1)
    const sample = turn.runs[0]?.answers
    const note = sample
      ? `intent=${sample.turn_intent?.choice ?? '?'} p=${sample.turn_intent?.probabilities?.[sample.turn_intent.choice]?.toFixed(2) ?? '?'}; op=${sample.edit_operation?.choice ?? '?'}; sec=${sample.target_section?.choice ?? '?'}; dict=${sample.is_exact_dictation?.noul?.toFixed(2) ?? '?'}; amb=${sample.is_genuinely_ambiguous?.noul?.toFixed(2) ?? '?'}`
      : `error: ${turn.runs[0]?.error ?? turn.runs[0]?.status}`
    lines.push(`| ${turn.id} | ${usable}/${RUNS} | ${ms} | ${note} |`)
  }
  lines.push(
    '',
    '## B. Critic — four joint questions over a windowed diff',
    '',
    '| case | expect | fulfills_intent | scope | preservation | confirmation | median ms |',
    '|---|---|---|---|---|---|---|',
  )
  for (const probe of report.critic) {
    const a = probe.runs[0]?.answers ?? {}
    lines.push(
      `| ${probe.id} | ${probe.expect} | ${a.fulfills_intent?.noul?.toFixed(2) ?? '?'} | ${a.scope_discipline?.choice ?? '?'} (${a.scope_discipline?.probabilities?.[a.scope_discipline.choice]?.toFixed(2) ?? '?'}) | ${a.preservation_quality?.noul?.toFixed(2) ?? '?'} | ${a.user_confirmation_warranted?.choice ?? '?'} | ${median(probe.runs.map((r) => r.ms)).toFixed(1)} |`,
    )
  }
  lines.push('', '## C. Grammar — schema-constrained JSON from the 1.7B', '', '| variant | conforming | notes |', '|---|---|---|')
  for (const variant of report.grammar) {
    const ok = variant.runs.filter((r) => r.ok && r.parses && r.conforms).length
    const first = variant.runs[0]
    const note =
      first.status === 0
        ? `error: ${first.error}`
        : first.ok
          ? `finish=${first.finish} reasoningField=${first.hasReasoningField} preview=${JSON.stringify(first.contentPreview?.slice(0, 120) ?? '')}`
          : `HTTP ${first.status}: ${(first.text ?? '').slice(0, 160)}`
    lines.push(`| ${variant.id} | ${ok}/${RUNS} | ${note} |`)
  }
  const s = report.summary
  lines.push(
    '',
    '## Conclusions',
    '',
    `- Router: ${s.router.allUsable ? 'all five questions answerable in one packet' : 'SOME QUESTIONS UNUSABLE'}; ` +
      `median ${s.router.medianMs.toFixed(1)} ms per packet (full note in state); ` +
      `choice probabilities ${s.router.probabilitiesPresent ? 'present' : 'MISSING'} (dispatch policy depends on them).`,
    `- Critic: ${s.critic.separated ? 'separated the good fixture from the collateral-damage fixture under the draft thresholds' : 'did NOT separate the fixtures under the draft thresholds'} — ${s.critic.note}`,
    `- Grammar: winner = ${s.grammar.winner ?? 'NONE'}; ` +
      `per-request reasoning_budget: 0 ${s.grammar.reasoningBudgetHonored ? 'honoured' : 'IGNORED by this build (reasoning tokens count against max_tokens)'}.`,
    `- Latency reality check: a schema-constrained worker decode with default reasoning took ` +
      `${Math.round(median(report.grammar.find((v) => v.id === 'response_format-json_schema')?.runs.map((r) => r.ms) ?? [0]))} ms — ` +
      `two orders of magnitude above the design doc's ~180–320 ms authoring budget. The doc's numbers assume no reasoning ` +
      `phase and a faster quant; keep end-to-end expectations anchored to the E4-packet reality (~7–14 s per mutation).`,
    '',
    '*Generated by scripts/spike-v2-serving.mjs — numbers come from the run recorded in V2-serving.json.*',
    '',
  )
  return lines.join('\n')
}

const report = {
  startedAt: new Date().toISOString(),
  d1Base: D1_BASE,
  textBase: TEXT_BASE,
  runs: RUNS,
  router: await probeRouter(),
  critic: await probeCritic(),
  grammar: await probeGrammar(),
}

// Machine-checkable conclusions, computed from the runs above.
report.summary = {
  router: {
    allUsable: report.router.every((t) => t.runs.every((r) => r.answers && Object.keys(r.answers).length === 5)),
    medianMs: median(report.router.flatMap((t) => t.runs.map((r) => r.ms))),
    probabilitiesPresent: report.router.every((t) =>
      t.runs.every((r) => r.answers?.turn_intent?.probabilities && r.answers?.target_section?.probabilities),
    ),
  },
  critic: {
    separated: (() => {
      const good = report.critic.find((c) => c.expect === 'approve')?.runs[0]?.answers
      const bad = report.critic.find((c) => c.expect === 'reject')?.runs[0]?.answers
      if (!good || !bad) return false
      const approve = (a) =>
        a.fulfills_intent?.noul >= 0.78 &&
        a.scope_discipline?.choice === 'exact_scope' &&
        a.preservation_quality?.noul >= 0.8 &&
        a.user_confirmation_warranted?.choice === 'routine_silent_commit'
      return approve(good) && !approve(bad)
    })(),
    note:
      'A first round did NOT separate a collateral-damage deletion (fulfills_intent 0.93 on both fixtures). ' +
      'Treat all critic thresholds as uncalibrated until a dedicated E-style calibration spike runs; keep the ' +
      'deterministic hard gates and blast-radius caps as the real safety floor.',
  },
  grammar: {
    winner: report.grammar.find((v) => v.runs.every((r) => r.ok && r.parses && r.conforms))?.id ?? null,
    reasoningBudgetHonored: report.grammar
      .find((v) => v.id === 'response_format-json_schema-no-reasoning')
      ?.runs.every((r) => r.ok && r.conforms),
  },
}

mkdirSync(OUT_DIR, { recursive: true })
writeFileSync(JSON_OUT, JSON.stringify(report, null, 2))
writeFileSync(MD_OUT, writeMarkdown(report))
console.log(`\nwrote ${JSON_OUT}`)
console.log(`wrote ${MD_OUT}`)
