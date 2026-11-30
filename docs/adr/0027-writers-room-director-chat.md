# 0027: Talk to the Director (Writers' Room)

Date: 30 November 2026. Status: accepted. Extends 0003, 0004, 0010, 0015, 0017, 0020, 0022, and 0025.

## Context

Players frequently want to co-author story direction — reminding the Story of facts or threads they care about,
negotiating character pacing, or shaping the next Scene and Act. Previously only two channels existed:

1. **Inline `director note:` in a Move** (`host/src/story/move.ts`) — ideal for a single-beat tactical nudge (0 extra
   calls, 0% Turn 0 cache loss), but ephemeral: it disappears after one Reply and never reaches the Director or Weaver.
2. **Backstage Steering Notes** (`host/src/store/beside.ts`) — a one-way drop-box with no back-and-forth confirmation,
   whose raw notes accumulate permanently in `<active_directions>` and inflate Turn 0 tokens.

## Decision

### 1. Three-Tier Steering Model

- **Tactical (this Reply):** inline `director note:` in a Move (ephemeral, 0 extra calls, 0% Turn 0 cache loss).
- **Strategic (scene & arc co-authoring):** **Writers' Room** — an out-of-character conversation with the Director
  that commits a crisp `director_brief` onto the Path (Rewind-safe and branch-isolated).
- **Stylistic (lasting preferences):** Brief & Taste beside the Story (ADR 0020; survives Rewind).

### 2. Two-Phase Lifecycle: Discuss Freely -> Preview -> Commit

- **Draft brainstorms (`director_sessions`, `director_messages`):** stored off-Path in SQLite, scoped by
  `(story_id, path_id)` and anchored at `anchor_entry_id`. Discarding a brainstorm leaves zero entries on the Path,
  and sibling Paths never see each other's drafts.
- **Frozen Turn 0 KV-cache for Director Chat:** when a session opens, `standing_snapshot` freezes Layer 2 standing
  context (`story_so_far`, `outline`, `truth`, `calendar`, current stretch, and compact current Scene snapshot).
  Layer 1 (`system`) starts with the shared `storyLayer(state, "director")` Story Bible prefix. Follow-up messages are
  strictly append-only, achieving 95%+ KV-cache reuse across multi-turn brainstorming. Compact Story lookup tools
  (`read_truth`, `read_person`, `read_timeline`, `read_scene_beats`, `read_scene`) are available on demand.
- **Cached Proposal Synthesis:** tapping "Apply to Story" appends one structured synthesis turn onto the exact same
  cached Writers' Room conversation (`{ summary, keep_in_mind, this_scene }`) for the player to review, edit, choose
  scope, and confirm.

### 3. Path-Scoped Commit Without Mid-Scene KV-Cache Invalidation

Committed direction is written as an immutable `director_brief` entry on the Path (included in `EDIT_KINDS` and
`rebuild.ts`'s `KINDS` so Rewind, Try Another Way, and Rebuild preserve player-approved creative intent):

- **Mid-Scene commit (`!state.scene.closed`):**
  - Appends `director_brief` to the Path (**0 extra LLM calls at commit time**). `state.outline` and `state.plan` are
    NOT mutated mid-Scene, so Actor and Rephraser `system` and `turns[0..2N-1]` stay **100% byte-identical**.
  - When `scope === "this_scene_and_future"` and `thisScene` is present, `composerCall` and `rephraserCall` append a
    one-shot `<director_guidance>` block to the final user message (`turns[2N]`) on the very next Move turn only —
    identical to `sceneControlsPart` / `replyLengthPart`. Subsequent turns return to bare Moves.
  - At Scene end, `outlineDue` detects `state.pendingBriefs`, runs the normal Scene-end Director step as a `steered`
    deep Outline pass with `<writers_room_briefs>`, and `apply()` clears `state.pendingBriefs` when the deep
    `outline_set` lands (zero redundant pass).
- **Day View commit (`state.scene.closed` and `scene.ended.includes("weaver")`):**
  - Appends `director_brief`, then immediately runs `writeOutline` (`why: "steered"`) -> `outline_set` (`deep: true`,
    clearing `state.pendingBriefs`) -> `writePlan` -> `director_plan`.
  - The Day View immediately refreshes with the updated Story pick and upcoming scenes; the next Scene opens with a
    fresh Turn 0 carrying the agreed direction, and its end runs only a normal focused pass (no double deep re-plan).

### 4. Creative Boundary

The Director never writes story prose replies and never scripts the Player Character's spoken words, choices, or
feelings. Writers' Room sets character agendas, tensions, active facts, setups/payoffs, and upcoming scenes.
