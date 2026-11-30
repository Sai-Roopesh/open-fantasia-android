# 0026: Story Clock Authority and Calendar Commitment Lifecycle

Date: 30 November 2026. Status: accepted. Extends 0011, 0012, 0015, 0021, and 0025.

## Context

In *Three Days to the Muhurtam* (Scene 9 -> Day View choice), a ride was both offered (for 08:40) and driven to its
destination inside Scene 9. Three stacked flaws caused the next Day View choice to fail all four Weaver attempts:

1. **Unanchored clock guesses.** Per-turn `<scene_state>` minute estimates drifted to 05:57 across a morning that
   spanned 05:00 to ~09:00, with no user confirmation of when the Scene actually ended.
2. **Missing commitment lifecycle.** `Engagement` had create, reschedule, and cancel operations, but no `fulfilled`
   transition and no invariant preventing an already-completed same-scene event from entering `state.calendar`.
3. **Ephemeral identity & brittle heuristic hard-blocks.** `sceneEndWeave` checked attendance using only the Scene's
   final place (`samePlace(finalPlace, engagement.place)`), `weaver.ts` stripped durable engagement IDs into throwaway
   `G1`/`G2` labels that were discarded on `WorldMoved`, and `checkWeave` fatally rejected every Weaver response that
   declined to tag an already-played event as missed.

## Decision

### 1. Deterministic Story Clock with User Authority at Scene End

- During play, `<scene_state>` remains a lightweight, optional advisory clock estimate (preserving unconstrained prose
  and 97%+ KV-cache hits).
- `EndSceneRequest` gains an optional additive `ended_at` (`"Day N HH:MM"`), and `SceneView` gains an optional additive
  `clock` (`StoryClock`) so the phone's End Scene confirmation sheet pre-fills the current estimate and lets the player
  confirm in one tap or adjust day and 12-hour AM/PM time deterministically.
- `SceneClosed` stores the optional `endedAt` on the Path. Host code enforces monotonic bounds: `endedAt` must be at or
  after `max(scene.at, state.worldAt)` (allowing correction of both under- and over-estimated LLM clocks without ever
  rewinding past already-woven World history).
- `parseAnyTime` accepts both 24-hour (`08:40`, `19:15`) and explicit 12-hour AM/PM (`8:40 am`, `7:15 pm`) times,
  normalizing internally to canonical `"Day N HH:MM"`.

### 2. Explicit Commitment & Occurrence State Machine

Separate the **Commitment Definition / Series** (`Engagement` in `state.calendar`) from **Per-Occurrence Resolution**
(`state.occurrences`, keyed by durable `${engagementId}@${at}`):

- `OccurrenceStatus`:
  - `"chosen"` — Day View choice opened a Scene for this occurrence (intent; still visible to Chronicler so a Scene can
    confirm fulfillment, reschedule, or cancel it; Rewind before the choice restores pending status automatically).
  - `"fulfilled_on_page"` — Chronicler verified verbatim quote(s) showing the occurrence took place or concluded.
  - `"attended_in_gap"` — Weaver lived a Gap with the Player Character attending per their Gap Move.
  - `"missed"` — Weaver recorded the off-screen aftermath of the Player Character not coming (linked to `happenedId`).
  - `"skipped"` — Chronicler verified one occurrence of a weekly series was called off while keeping the series active.
  - `"already_resolved"` — Weaver reconciled a legacy/unadjusted-clock occurrence whose events already played on-screen,
    without duplicating or re-narrating them.
- **Boundary with `state.truth.truths`:** `state.calendar` holds only actionable, future, unresolved scheduled
  time-slots. Ongoing narrative promises/agreements/debts live in `state.truth.truths`. A one-off event arranged and
  completed in the same Scene is history (`moments`/`paragraph`), never a new `Engagement`.
- **Weekly recurrence:** Resolving one occurrence (`id@at`) affects only that timestamp; `engagementsAhead` advances
  immediately to the next unresolved weekly occurrence.

### 3. Clean Deterministic vs. LLM Contracts

- **Chronicler** (`host/src/agents/chronicler.ts`, `CHRONICLER.md`):
  - Sees all unresolved engagements from `min(scene.at, worldAt) - 60m` forward (plus any `"chosen"` occurrence for the
    current Scene), tagged `[during this Scene]` or `[upcoming]`.
  - `changed` accepts typed transitions (`fulfilled`, `skipped`, `rescheduled`, `cancelled`) and enforces verbatim quote
    grounding on every change (a quote of an earlier promise is not proof of fulfillment).
  - New `engagements` MUST be strictly after the Scene's end time (`endedAt`, or current clock for `soFar` checkpoints);
    past or already-completed items are dropped with a diagnostic note.
  - Conservative duplicate suppression prevents re-creating an already-shown `E#` without collapsing distinct nearby
    appointments.
- **Weaver & Scene-End Spans** (`host/src/engine/scene-end.ts`, `host/src/agents/weaver.ts`, `WEAVER.md`):
  - Multi-place Scenes compute exact piecewise `scenePlaceSpans` from `scene_opened` and `beat_note` entries rather than
    crediting only the final location for the entire Scene.
  - `SpanItem` preserves durable `engagementId` through `checkWeave` into `WorldMoved.resolved`.
  - Weaver accounts for expected items via a typed `resolved` array (`missed` | `attended` | `already_played`),
    preserving strict protection for genuinely missed appointments while allowing truthful reconciliation of
    already-played events without blocking or double-narrating.
- **Day View (`host/src/story/day.ts`):** `offersOn` matches `PlannedScene.engagement` by durable ID before falling
  back to place/keyword matching.

### 4. Backward Compatibility & KV-Cache Invariance

- All new entry fields (`SceneClosed.endedAt`, `WorldMoved.resolved`, typed `EngagementChange`) and protocol fields
  (`SceneView.clock`, `EndSceneRequest.ended_at`) are additive and optional. Legacy entries replay cleanly in `apply()`.
- `STATE_SHAPE` increments from `10` to `11` so SQLite's derived `states` cache rebuilds cleanly from immutable entries.
- Actor (`COMPOSER.md`) and Rephraser (`REPHRASER.md`) prompts remain unconstrained and unchanged. Neither
  `state.calendar` nor `state.occurrences` mutates on ordinary turns inside an open Scene, preserving byte-identical
  Layer 1 (`system`) and Turn 0 (`standing`) KV-cache prefixes.
