# 0028: Atomic Turn Recovery and Mobile Information Architecture

Date: 30 November 2026. Status: accepted. Extends 0001, 0003, 0015, 0022, and 0027.

## Context

Two tightly coupled classes of friction degraded real play:

1. **Interrupt / Rewind / Edit State-Machine Bugs:**
   - `cancelReply` triggered `abort()` and returned `200` immediately before `runTurn` settled, causing `"busy"` races
     when the player tapped Rewind or Edit right after Stop.
   - Interrupting a turn after `writerStep` wrote a `beat_note` (which emits no SSE event) left `path.headEntryId`
     silently ahead of the phone's `headEntryID`, causing `stale_head` refusals on Rewind and Edit.
   - Rewinding an unanswered/interrupted Move spawned dead `set_aside` archive branches, and rewinding the first Move
     of a Scene whose parent was `scene_closed`, `world_moved`, or prose-less `scene_opened` failed in `replyOnPath`.
2. **Mobile UX Incoherence (Backstage & Paths):**
   - `BackstageScreen` dumped 14 unrelated sections (steering, outline, world, truth database, tastes, telemetry,
     dropped records, and obsolete legacy Writer beats) into one undifferentiated scroll wall.
   - `PathsScreen` indented `16dp * (depth - 1)` indefinitely, displayed identical generic scene titles with no
     diverging quote preview, and mixed intentional branches with accidental Rewind leftovers.

## Decision

### 1. Atomic Turn Cancellation & First-Class Discard Move

- **`cancelReply(storyId, traceId)` is async and awaits `turn.done`:** it never returns until the aborted turn has
  settled and released `this.turns`.
- **Orphan cleanup on cancel:** when a turn is cancelled before committing a `reply`, the engine deletes any orphan
  draft from `Drafts` and atomically rewinds `path.headEntryId` past trailing `beat_note` and reply-less
  `scene_opened(startsAt === move.id)` entries back to the clean pre-generation boundary (`move`, `redo`,
  `world_moved(gap)`, or `scene_recorded`).
- **Authoritative `head_entry_id` on `reply_failed`:** `StoryEvent` gains optional `head_entry_id` (populated on
  `reply_failed`), and `StoryEvents.kt` applies it while stripping `__streaming__`. `FantasiaModel.cancelReply` also
  refreshes `link.scene()` and clears `waiting`.
- **First-class `POST /stories/:id/discard-move` (`DiscardMoveRequest` / `DiscardMoveResponse`):**
  - If the interrupted turn was a `Redo` whose `rejected.id` exists on the tree, restores `path.headEntryId` straight
    to that prior Reply (zero lost text, zero dead branch).
  - Otherwise rewinds `path.headEntryId` to `lastMove.parentId` without creating any `set_aside` branch, clears
    `failures`, publishes `path_changed`, and returns `discarded_text` so the phone places the Move text back into the
    composer.
- **Clean Rewind (`host/src/engine/paths.ts`):**
  - `rewind()` creates a `set_aside` Path ONLY when the set-aside tail contains played content (`reply` or
    `scene_closed`); rewinding an unanswered tail never creates dead archive branches.
  - `replyOnPath()` allows rewinding any Move back to its parent entry, including `scene_closed` (returning to the Day
    View), `world_moved`, or prose-less `scene_opened`.

### 2. Coherent Mobile Information Architecture

- **4-Tab Backstage (`Plan` | `World` | `Memory` | `Prefs`):**
  - `Plan`: Writers' Room CTA + `pending_briefs`, Current Act & Outline (collapsible secondary lists with counts),
    Active Stretch, Your Brief.
  - `World`: Off-screen happenings (day chips), Active Threads, Lives by Tier (collapsible Others).
  - `Memory`: Category filter chips (`All` | `People` | `Between` | `Truths` | `Rules` | `Names`) with collapsed
    ended truths.
  - `Prefs`: Active Directions (Active/Archived filter + collapsible add form), Story & Global Taste, and collapsed
    Diagnostics (How It's Going + Chronicler Record). Obsolete legacy `WriterCard` beats removed.
- **Readable Paths Screen + Archive Drawer (`views/paths.ts`, `PathsScreen.kt`):**
  - `PathCard` gains additive `origin`, `archived`, `fork_scene`, `fork_snippet` (first diverging Move/Reply excerpt),
    `latest_snippet`, `scene_count`, and `clock_label`.
  - Full-width non-crushing cards separate Active / Intentional Branches from a collapsed `"Rewind archive (N)"`
    drawer with 1-tap Clear.
- **Unified Scene Recovery & Controls:** `ReplyFailure` offers inline **Retry**, **Another model**, **Edit & Resend**,
  and **Discard Move**; Scene header and bottom action strips share consistent controls across open Scenes and Day View.
