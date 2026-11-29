# Verification log

Verification runs and QA results for LiquidScribe, kept out of the README so it can stay short. The README's Status section has the one-paragraph summary.

## Design note (2026-11-09, run mode default 2026-11-10)

**Design: [`design.md`](./design.md) (2026-11-09, Audio-first per the 2026-11-10 decision) is the authoritative design spec.**
It corrects the architecture this README originally described: the intended design is
**Audio-first** — Audio converses and silently delegates, the 1.7B worker authors edits, and
d1-Omni is a safety check whose rejections go to the user as pending edits (✓ / ✗). That
Audio-first turn loop is implemented and is the default run mode; the earlier supervisor-first
pipeline and its `OMNI_FIRST` flag were deleted (2026-11-09) — there is no legacy path.
design.md §13 is still the acceptance target — its QA battery is not yet green (see Runs below).


## Runs

`npm run typecheck`, `npm run build` and `npm test` pass. On 2026-11-08 the live
bridge was exercised in headless Chrome (CDP-driven) against the running trinity servers:

- Conversational turn answered by Omni-2B (no canned-template reply).
- "Update the Q3 revenue row to $1.45M Final": d1 routed live, the 1.7B
  decoded the XML, d1 critic verified, the row changed, and Ctrl+Z restored it.
- Voice: a WAV fed through Chrome's fake microphone was captured (16 kHz), auto-stopped on
  silence, transcribed by Omni (`/v1/audio/transcriptions`) and drove the same pipeline to a
  committed edit, recorded as `VOICE · 0:20` in the transcript.
- Runtime truth card probed 3/3 endpoints LIVE; a fresh page load recorded zero console
  errors. Killing a server flips the card to FALLBACK and the affected stage uses its local
  deterministic path.

On 2026-11-08 the QA battery (`npm run qa`) last ran fully green — 33/33 PASS, zero console
errors, zero page exceptions — over the three-server trinity. That run was against the
then-shipped supervisor-first pipeline, before the Omni-first refactor; it is **not** current
evidence for `main`. It covered natural-phrasing template creation, chat hygiene (no
`<tool_call>`/`<function=` leakage), blast-radius rejection, undo/redo, persistence, spoken-style
phrasing, and vague-reference span grounding over live d1.

See [`plan.md`](./plan.md) for the build history and [`design.md`](./design.md) for the
authoritative design. The battery now targets the design.md pipeline (45 assertions); design.md
§13 remains the acceptance target, including the README-template case on a non-empty note.

On 2026-11-09, after the run-mode/mic/video drop, `npm run typecheck`, `npm run build` and
`npm test` (18 files, 290 tests) passed, and one `npm run qa` run over the trinity recorded
**Total 45 | PASS 19 | FAIL 26 | KNOWN-BUG 0** (333.0 s, 2 console errors, 0 page exceptions;
both errors are the expected `ERR_CONNECTION_REFUSED` to :8085 during case 30's intentional
d1-down window). Failing cases: 2, 3, 5, 6, 7, 8, 8f, 9, 10b, 11, 12, 12b, 12d, 12e, 20, 21, 24,
25, 26, 27, 27b, 28, 29, 32, 33, 34.

**The battery is RED, and this pre-dates both workstreams.** A baseline run of unmodified `HEAD`
(`git archive` → scratch Vite) reproduced the same failure classes for the same commands. They
fall into two groups:

- **Omni-first decision quality** — Omni delegates chat/greeting turns (case 2 fails with "The
  worker could not produce a valid tool call for Omni's directive"), answers mutation turns
  conversationally (7, 8, 20, 21, 27, 27b settle `conversational`; 11/26 ask nothing when a
  clarification was required), and mis-grounds some removals (24).
- **Schema/validator misalignment plus a server 500** — `DELEGATE_EDIT_TOOL` does not mark
  `target.description` as required while `validateDirective` hard-rejects a target without a
  non-empty description, so valid-looking Omni output can land in repair/clarify loops; the known
  "server-tool-parse" llama.cpp 500 appears occasionally on tools requests.
- Pending-path cases 32/33/34 fail on their precondition because the preceding command settles
  `verified` instead of disapproval — itself a §8 violation — not because the pending card cannot
  hold state.

On 2026-11-09 the hands-free mic and run-mode switch were also exercised in headless
Chrome with fake media (CDP): 17/17 run-mode assertions, 12/12 mic-toggle assertions and 15/15
phone-surface assertions passed. A spoken WAV through Chrome's fake microphone produced two
VAD-segmented utterances, each transcribed by Audio and submitted as a `VOICE` turn, with capture
re-arming automatically while the toggle stayed on; tapping the mic off finished the in-flight
utterance and stopped the loop (12 s observed with no capture and no new turn); switching to low-RAM
mid-listen stopped capture with the "Voice needs an audio server" toast; zero console errors or
page exceptions.

design.md §13 remains the acceptance target; no green battery is claimed here.
