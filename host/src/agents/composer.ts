import { readFileSync } from "node:fs";
import type { Models } from "../models/model-call.js";
import type { Choice, Entry } from "../story/entries.js";
import type { ModelChoice, State } from "../story/state.js";
import { asTurns, momentsPart, recallFacts, say, section, splitMoveNote } from "../context/lens.js";
import { nameIndex, namedIn, storyName } from "../story/names.js";
import { minutesOf, parseStoryTime, sayDate, sayTime } from "../time.js";
import { playersPart } from "./deciding.js";
import { LONG_SCENE, openingAtOf, openingOf, parseComposedAnswer, planFromMeta, recordDue, type ComposerAsk, type ScenePlan } from "./scene-state.js";
import { BUDGETS, runAgent } from "./step.js";

export { LONG_SCENE, parseComposedAnswer, planFromMeta, recordDue, type ComposerAsk, type ScenePlan };

const PROMPT = readFileSync(new URL("./COMPOSER.md", import.meta.url), "utf8");

/** Natural ceiling-based length guidance paired 1-to-1 with provider verbosity. */
export const REPLY_LENGTH_GUIDE = {
  short: "Keep the Reply crisp (around 100–180 words, 1–2 paragraphs) and stop where the player's next choice belongs.",
  medium: "Up to about 240–320 words (2–4 paragraphs); let quick back-and-forth exchanges stay shorter and natural instead of padding, then stop where the player's next choice belongs.",
  full: "Up to about 380–500 words when the moment has real action, atmosphere, or emotional weight; let quick dialogue turns stay tighter and natural rather than padding with speeches or recaps, then stop where the player's next choice belongs."
} as const;

export const REPLY_VERBOSITY = {
  short: "low",
  medium: "medium",
  full: "high"
} as const;

/**
 * The opening cast of the Scene (excluding the Player Character): for an open Scene, `scene_opened.who`; when opening
 * from Day View, `choice.who` (normalized to canonical names) if a Day-View choice was made, or people named in a free
 * opening Move — so Turn 1 and Turn 2 produce byte-identical `<people_now>` prefixes.
 */
export function openingWhoFor(ask: ComposerAsk): string[] {
  const pc = ask.state.playerCharacter;
  if (openingOf(ask.state) !== "day_view") {
    const opened = ask.scene.find(entry => entry.payload.kind === "scene_opened");
    return (opened?.payload.kind === "scene_opened" ? opened.payload.who : ask.state.scene?.here ?? []).filter(name => name !== pc);
  }
  const nonPc = Object.values(ask.state.people).filter(person => person.name !== pc);
  const index = nameIndex(nonPc);
  if (ask.choice !== null) {
    return [...new Set(ask.choice.who.map(raw => storyName(index, raw)).filter((name): name is string => name !== null && name !== pc))];
  }
  if (!nonPc.length) return [];
  const { move } = splitMoveNote(ask.move);
  return namedIn(move || ask.move, index);
}

/**
 * Who Layer 2 (standing) covers: pinned to Leads + the Scene's opening cast so Turn 0 never mutates mid-Scene when a
 * supporting character walks in or is mentioned — preserving 92%+ KV-cache hits across the entire Scene.
 */
export function presentFor(ask: ComposerAsk): string[] {
  const opening = openingOf(ask.state);
  if (opening === "day_view") {
    const extra = ask.choice !== null
      ? openingWhoFor(ask)
      : [...(ask.state.scene?.here ?? []), ...openingWhoFor(ask)];
    return [...new Set([...ask.state.leads, ...extra])];
  }
  return [...new Set([...ask.state.leads, ...openingWhoFor(ask)])];
}

/** People currently present (who entered mid-Scene) or named in the Move who are not already in Layer 2's static cast. */
export function mentionedPart(ask: ComposerAsk, standing: string[]): string | null {
  const pc = ask.state.playerCharacter;
  const known = new Set([pc, ...standing]);
  const midSceneHere = openingOf(ask.state) === "day_view" ? [] : ask.state.scene?.here ?? [];
  const extra = [...new Set([...midSceneHere, ...namedIn(ask.move, nameIndex(Object.values(ask.state.people)))])].filter(name => !known.has(name));
  if (!extra.length) return null;
  const lines = extra.map(name => {
    const now = ask.state.truth.now[name];
    const life = ask.state.lives[name];
    const detail = [
      now ? now.now : ask.state.people[name]?.whoTheyAre ?? "",
      life && (life.where || life.doing) ? `Lately: ${[life.where ? `at ${life.where}` : "", life.doing ?? ""].filter(Boolean).join(", ")}.` : ""
    ].filter(Boolean).join(" ");
    return `- ${name}: ${detail}`;
  });
  return section("mentioned", lines.join("\n"));
}

export function longRunPart(state: State): string | null {
  return state.plan ? section("long_run", [
    `Toward ${state.plan.toward}, a ${state.plan.phase} Stretch.`,
    ...state.plan.arcs.map(arc => `- ${arc.arc}: now ${arc.now}; may move to ${arc.next}; not yet ${arc.notYet}`),
    `Premise: ${state.plan.premise}`
  ].join("\n")) : null;
}

export function describeChoice(state: State, choice: Choice): string {
  const parts = [choice.kind === "follow" ? `follow ${choice.who.join(", ")}` : choice.kind === "somewhere" ? `go to ${choice.place}` : choice.kind === "skip" ? "skip ahead" : `go to ${choice.place ?? "what is on"}`];
  const at = choice.at ? parseStoryTime(choice.at) : null;
  if (at) parts.push(`on ${sayDate(at, state.dayOne, true)} at ${sayTime(at)}`);
  if (choice.who.length && choice.kind !== "follow") parts.push(`with ${choice.who.join(", ")}`);
  return parts.join(" ");
}

/**
 * Compact mid-scene delta emitted on the current Move turn ONLY when location, departed cast, or a material time jump
 * happened on the immediately preceding beat (or after `scene_recorded` trimmed history) — keeping ordinary steady
 * turns 100% bare (max KV-cache) while preventing state drift after transitions.
 */
export function sceneDeltaPart(state: State, scene: Entry[]): string | null {
  const current = state.scene;
  if (!current || current.closed) return null;
  const notes = scene.filter((entry): entry is Entry & { payload: Extract<Entry["payload"], { kind: "beat_note" }> } => entry.payload.kind === "beat_note");
  const last = notes.at(-1);
  if (!last) return null;
  const prev = notes.at(-2);
  const movedNow = Boolean(last.payload.place);
  const leftNow = last.payload.goes;
  const prevClock = parseStoryTime(prev?.payload.clock ?? current.at);
  const nowClock = parseStoryTime(last.payload.clock);
  const jumpedNow = prevClock && nowClock && (nowClock.day !== prevClock.day || minutesOf(nowClock) - minutesOf(prevClock) >= 30);
  const lines = [
    movedNow ? `Now at: ${current.place}.` : "",
    leftNow.length ? `Left the scene: ${leftNow.join(", ")}.` : "",
    jumpedNow ? `Current time: ${say(state, state.clock)}.` : ""
  ].filter(Boolean);
  return lines.length ? section("scene_now", lines.join(" ")) : null;
}

/**
 * Emits `<reply_length>` on the active Move turn ONLY on Turn 1 (or opening from Day View) or when `reply_length`
 * changed since the last Reply — keeping Layer 1 (`system`) 100% immutable so mid-Scene toggles from the chat bar
 * cause zero KV-cache invalidation.
 */
export function replyLengthPart(state: State, scene: Entry[]): string | null {
  const opening = openingOf(state);
  if (opening === "day_view") return section("reply_length", REPLY_LENGTH_GUIDE[state.replyLength]);
  const lastReplyAt = scene.findLastIndex(entry => entry.payload.kind === "reply");
  if (lastReplyAt < 0) return section("reply_length", REPLY_LENGTH_GUIDE[state.replyLength]);
  const sinceReply = scene.slice(lastReplyAt + 1);
  if (sinceReply.some(entry => entry.payload.kind === "reply_length_set")) {
    return section("reply_length", REPLY_LENGTH_GUIDE[state.replyLength]);
  }
  return null;
}

/**
 * Emits `<scene_controls>` on the active Move turn ONLY when `focus` or `linger` changed since the last Reply (or on
 * Turn 1 when Linger is on) — so steady-state turns stay 100% bare (max KV-cache) and mid-scene toggles never bust
 * Turn 0.
 */
export function sceneControlsPart(state: State, scene: Entry[]): string | null {
  const current = state.scene;
  if (!current || current.closed) return null;
  const lastReplyAt = scene.findLastIndex(entry => entry.payload.kind === "reply");
  const sinceReply = lastReplyAt >= 0 ? scene.slice(lastReplyAt + 1) : scene;
  const focusChanged = sinceReply.some(entry => entry.payload.kind === "focus_set");
  const lingerChanged = sinceReply.some(entry => entry.payload.kind === "linger_set");
  const lines = [
    focusChanged && current.focus ? `Focus is on ${current.focus}.` : focusChanged && !current.focus ? "Focus cleared." : "",
    (lingerChanged || lastReplyAt < 0) && current.linger ? "Linger is on: hold the moment without forcing a payoff." : lingerChanged && !current.linger ? "Linger is off." : ""
  ].filter(Boolean);
  return lines.length ? section("scene_controls", lines.join("\n")) : null;
}

/**
 * Emits `<director_guidance>` ONCE on the active Move turn right after a committed `director_brief` whose scope
 * includes the current open Scene (docs/adr/0027) — keeping Turn 0 100% immutable (max KV-cache) and leaving
 * subsequent turns bare.
 */
export function directorGuidancePart(state: State, scene: Entry[]): string | null {
  const current = state.scene;
  if (!current || current.closed || !current.guidance) return null;
  const lastReplyAt = scene.findLastIndex(entry => entry.payload.kind === "reply");
  const sinceReply = lastReplyAt >= 0 ? scene.slice(lastReplyAt + 1) : scene;
  if (!sinceReply.some(entry => entry.id === current.guidance?.entryId)) return null;
  return section("director_guidance", `Writers' Room guidance for this Scene (steer characters and tension naturally without scripting the player's choices or echoing this aloud):\n${current.guidance.text}`);
}

function composerFacts(ask: ComposerAsk) {
  return {
    opening: openingOf(ask.state),
    clock: ask.state.clock,
    title: ask.state.scene?.title ?? null,
    place: ask.state.scene?.place ?? null,
    here: ask.state.scene?.here ?? [],
    beats: ask.state.scene && !ask.state.scene.closed ? ask.state.scene.beats : [],
    direction: ask.state.pendingDirection,
    choice: ask.choice
  };
}

/** The exact combined writing request, shared by the engine and CLI prompt inspection. */
export function composerCall(ask: ComposerAsk, again?: { draft: string; notes: string[] }) {
  const { state } = ask;
  const standing = presentFor(ask);
  const moments = recallFacts(state, standing);
  const opening = openingOf(state);
  const { move: moveBody, note: inlineNote } = splitMoveNote(ask.move);
  const instructions = [PROMPT.trim(), playersPart(state.playerCharacter)].join("\n\n");

  const chosen = opening === "day_view" && ask.choice?.scene ? state.plan?.scenes.find(item => item.id === ask.choice?.scene) : undefined;
  const sceneThatMatters = chosen
    ? section("scene_that_matters", [
        `${chosen.for}${chosen.lead ? ` It is about ${chosen.lead}.` : ""}`,
        ...(state.plan?.leads ?? []).filter(lead => lead.scene === chosen.id).map(lead => `${lead.who}'s move in it: ${lead.move}`)
      ].join("\n"))
    : null;
  const dayViewTask = opening === "day_view"
    ? section("task", ask.choice ? `The player chose at the Day View: ${describeChoice(state, ask.choice)}. Open the Scene it begins.` : "The last Scene has closed: this Move opens a new Scene.")
    : null;

  const moveAt = ask.path?.findLastIndex(entry => entry.payload.kind === "move") ?? -1;
  const redo = ask.path?.slice(moveAt + 1).findLast(entry => entry.payload.kind === "redo");
  const rejected = state.pendingDirection && redo?.payload.kind === "redo" ? redo.payload.rejected : undefined;
  const revision = rejected
    ? section("revision", `The player is revising this rejected draft. It is not canon. Apply the current correction in context, preserving what fits. Without a new correction, try a different handling of the same Move while honoring active Directions.\n\n${rejected.text}`)
    : null;
  const sentBack = again
    ? section("sent_back", [
        "Your Reply was read before the player saw it, and sent back to be written again. What breaks it:",
        ...again.notes.map(note => `- ${note}`),
        "",
        "Rewrite the Reply cleanly, mending what it was sent back for while keeping what worked.",
        "",
        "It read:",
        again.draft
      ].join("\n"))
    : null;

  const lengthGuide = replyLengthPart(state, ask.scene);
  const guidance = directorGuidancePart(state, ask.scene);
  const pendingBriefsGuide = opening === "day_view" && state.pendingBriefs.length
    ? section("writers_room_briefs", [
        "Agreed Writers' Room direction for upcoming scenes (honor naturally in character behavior, pacing, and setup without echoing aloud or scripting the player):",
        ...state.pendingBriefs.map((brief, index) => [
          `${index + 1}. ${brief.summary}`,
          ...brief.keepInMind.map(line => `   - ${line}`)
        ].join("\n"))
      ].join("\n"))
    : null;
  const openingAt = openingAtOf(state, ask.choice);
  const sceneOpening = opening === "day_view" ? { at: openingAt, who: openingWhoFor(ask) } : undefined;
  const extra: (string | null)[] = [
    dayViewTask,
    sceneThatMatters,
    pendingBriefsGuide,
    opening === "day_view" ? section("now", `It is ${say(state, openingAt)}.`) : null,
    sceneDeltaPart(state, ask.scene),
    sceneControlsPart(state, ask.scene),
    guidance,
    lengthGuide,
    mentionedPart(ask, standing),
    inlineNote ? section("director_note", `Author direction for this Reply (obey fully in the scene; never speak aloud or treat as dialogue):\n${inlineNote}`) : null,
    state.pendingDirection?.text ? section("direction", `Redo direction: ${state.pendingDirection.text}`) : null,
    revision,
    sentBack
  ];
  const staticStanding: (string | null)[] = [longRunPart(state), momentsPart(state, moments)];
  const flatMoment: (string | null)[] = [
    ...staticStanding,
    dayViewTask,
    sceneThatMatters,
    pendingBriefsGuide,
    mentionedPart(ask, standing),
    state.scene && !state.scene.closed && state.scene.linger ? section("scene_controls", "Linger is on: hold the moment without forcing a payoff.") : sceneControlsPart(state, ask.scene),
    guidance,
    section("reply_length", REPLY_LENGTH_GUIDE[state.replyLength]),
    section(`move by="${state.playerCharacter}"`, moveBody || ask.move),
    inlineNote ? section("director_note", `Author direction for this Reply (obey fully in the scene; never speak aloud or treat as dialogue):\n${inlineNote}`) : null,
    state.pendingDirection?.text ? section("direction", `Redo direction: ${state.pendingDirection.text}`) : null,
    revision,
    sentBack
  ];
  const call = asTurns(state, ask.beside, "writer", standing, ask.scene, flatMoment, instructions, { text: moveBody || ask.move, extra, staticStanding, ...(sceneOpening ? { opening: sceneOpening } : {}) });
  const head = ask.path?.at(-1);
  return {
    system: call.system,
    prompt: call.prompt,
    conversation: call.turns,
    verbosity: REPLY_VERBOSITY[state.replyLength],
    facts: { ...composerFacts(ask), ...(again ? { rewriting: true } : { composing: true }) },
    tools: { story: head ? { storyId: head.storyId, head: head.id } : null, web: false },
    moments
  };
}

/**
 * Streams prose deltas cleanly while holding back a tiny trailing window so `<scene_state>` (even split across SSE
 * chunks) is never emitted to the player. Once `<scene_state` appears, everything before it is flushed and the tail
 * is suppressed. Call `.flush()` at end-of-stream so tagless replies (e.g. Rephraser) do not lose trailing characters.
 */
export function proseStreamFilter(emit: (delta: string) => void): ((chunk: string) => void) & { flush: () => void } {
  const MARKER = "<scene_state";
  let pending = "";
  let stopped = false;
  const push = (chunk: string) => {
    if (stopped || !chunk) return;
    pending += chunk;
    const lower = pending.toLowerCase();
    const at = lower.indexOf(MARKER);
    if (at >= 0) {
      const before = pending.slice(0, at).trimEnd();
      if (before) emit(before);
      pending = "";
      stopped = true;
      return;
    }
    const safe = pending.length - MARKER.length;
    if (safe > 0) {
      emit(pending.slice(0, safe));
      pending = pending.slice(safe);
    }
  };
  push.flush = () => {
    if (stopped || !pending) return;
    const lower = pending.toLowerCase();
    // Strip any partial `<scene_state` prefix at the very end if the stream cut off mid-tag.
    let cut = pending.length;
    for (let len = Math.min(pending.length, MARKER.length - 1); len >= 1; len--) {
      if (MARKER.startsWith(lower.slice(pending.length - len))) {
        cut = pending.length - len;
        break;
      }
    }
    const rest = pending.slice(0, cut);
    if (rest) emit(rest);
    pending = "";
  };
  return push;
}

/**
 * One unconstrained free-text generation owns the prose first and appends compact `<scene_state>` bookkeeping at the
 * tail (no strict JSON schema constraint choking creative prose); the Editor / code check remains independent.
 */
export async function composeReply(
  models: Models,
  choices: ModelChoice[],
  ask: ComposerAsk,
  storyId: string,
  traceId: string,
  signal: AbortSignal,
  onLookup?: (line: string) => void,
  onText?: (delta: string) => void
) {
  const call = composerCall(ask);
  const filter = onText ? proseStreamFilter(onText) : undefined;
  const result = await runAgent<{ plan: ScenePlan; reply: string }>(models, choices, {
    system: call.system, prompt: call.prompt, conversation: call.conversation, verbosity: call.verbosity, facts: call.facts, tools: call.tools, agent: "actor", traceId, storyId
  }, answer => {
    if (typeof answer !== "string" || !answer.trim()) return { ok: false, problems: ["reply: write the complete Reply"] };
    const { reply, meta } = parseComposedAnswer(answer);
    if (!reply) return { ok: false, problems: ["reply: write the complete Reply"] };
    const planned = planFromMeta(ask, meta, reply);
    if (!planned.ok) return planned;
    return { ok: true, value: { plan: planned.plan, reply }, dropped: planned.dropped };
  }, BUDGETS.composer, signal, onLookup, filter);
  filter?.flush();
  return result;
}

/**
 * Rewrites a draft that failed the code or Editor check using the exact same cached system prompt, tools, and
 * multi-turn prefix as `composeReply`, preserving any one-shot Redo direction and stripping `<scene_state>`.
 */
export async function rewriteComposedReply(
  models: Models,
  choices: ModelChoice[],
  ask: ComposerAsk,
  again: { draft: string; notes: string[] },
  storyId: string,
  traceId: string,
  signal: AbortSignal
): Promise<{ text: string; callId: string; model: ModelChoice }> {
  const call = composerCall(ask, again);
  const { value, callId, model } = await runAgent<string>(models, choices, {
    system: call.system, prompt: call.prompt, conversation: call.conversation, verbosity: call.verbosity, facts: call.facts, tools: call.tools, agent: "actor", traceId, storyId
  }, answer => {
    if (typeof answer !== "string" || !answer.trim()) return { ok: false, problems: ["reply: write the complete Reply"] };
    const { reply } = parseComposedAnswer(answer);
    return reply ? { ok: true, value: reply } : { ok: false, problems: ["reply: write the complete Reply"] };
  }, { turns: 2, ms: BUDGETS.composer.ms }, signal);
  return { text: value, callId, model };
}
