import { readFileSync } from "node:fs";
import type { Models } from "../models/model-call.js";
import type { DirectorBriefDraft } from "../store/director-chat.js";
import { nothingBeside, type Beside } from "../story/beside.js";
import type { Entry } from "../story/entries.js";
import { tiers } from "../story/relevance.js";
import type { ModelChoice, State } from "../story/state.js";
import { join, layers, say, section, splitMoveNote, stripSceneState } from "../context/lens.js";
import { minutesOf, parseStoryTime, sayDate } from "../time.js";
import { matches, nullable, text } from "./format.js";
import { BUDGETS, runAgent, type Checked } from "./step.js";
import { tiersPart } from "./truth-record.js";

const CHAT_PROMPT = readFileSync(new URL("./DIRECTOR-CHAT.md", import.meta.url), "utf8");

/** Maximum number of `keep_in_mind` bullets retained in a committed brief. */
const MAX_KEEP_IN_MIND = 8;

const BRIEF_PROPOSAL_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["summary", "keep_in_mind", "this_scene"],
  properties: {
    summary: { ...text, description: "1 to 3 concise sentences capturing the agreed direction for upcoming Scenes and the current Act." },
    keep_in_mind: { type: "array", items: text, description: "0 to 6 concrete canon facts, threads, or character beats the player wants kept active." },
    this_scene: nullable({ ...text, description: "Optional 1 to 2 sentence compass nudge for the currently open Scene only (never scripting the player character); null if at the Day View or only steering future Scenes." })
  }
} as const;

const PROPOSE_INSTRUCTION = [
  "Based on our Writers' Room conversation above, synthesize ONLY the direction we agreed on into one compact JSON object.",
  "- `summary`: 1–3 crisp sentences for the Director's Outline and upcoming Scenes.",
  "- `keep_in_mind`: short bullets of concrete canon facts, threads, or character reminders the player emphasized (empty array if none).",
  "- `this_scene`: if a Scene is currently open AND we agreed on steering the rest of THIS Scene right now, 1–2 crisp sentences for the Actor (never scripting the player character's words or feelings); otherwise `null`.",
  "Return only the JSON object."
].join("\n");

interface RawProposal {
  summary: string;
  keep_in_mind: string[];
  this_scene: string | null;
}

/**
 * Builds the frozen Turn 0 standing context for a Writers' Room session (docs/adr/0027):
 * standing canon (`story_so_far`, `outline`, `threads`, `calendar`, `lives`, `truth`), tiers, active Stretch,
 * upcoming Landmarks, and a compact excerpt of the currently open Scene (if any). Frozen once on session creation so
 * every follow-up message and the final proposal hit 95%+ KV-cache.
 */
export function directorStandingSnapshot(state: State, beside: Beside, sceneEntries: Entry[] = []): string {
  const tiered = tiers(state);
  const layered = layers(state, beside, "director", [...tiered.close, ...tiered.movers], [], [], "");
  const now = parseStoryTime(state.clock);
  const day = now?.day ?? 0;
  const aheadLandmarks = state.landmarks
    .filter(landmark => (parseStoryTime(landmark.at)?.day ?? 0) >= day)
    .sort((left, right) => minutesOf(parseStoryTime(left.at) ?? { day: 0, minuteOfDay: 0 }) - minutesOf(parseStoryTime(right.at) ?? { day: 0, minuteOfDay: 0 }));
  const runPart = section("the_run", [
    now ? `Now: ${sayDate(now, state.dayOne, true)} (${say(state, state.clock)}).` : `Now: ${state.clock}.`,
    aheadLandmarks.length
      ? `Landmarks ahead:\n${aheadLandmarks.map(landmark => `- ${landmark.name}, ${say(state, landmark.at)}: ${landmark.what}`).join("\n")}`
      : "No Landmark ahead."
  ].join("\n"));
  const stretchPart = state.plan
    ? section("this_stretch", [
        `Stretch ${state.plan.number}, toward ${state.plan.toward} (${state.plan.phase}):`,
        ...state.plan.scenes.map(scene => `- ${scene.id} ${say(state, scene.at)}, ${scene.place}: ${scene.headline}${state.played.includes(scene.id) ? " (played)" : ""}`)
      ].join("\n"))
    : null;

  let currentScenePart: string | null = null;
  if (state.scene && !state.scene.closed) {
    const recent = sceneEntries
      .flatMap(entry => {
        if (entry.payload.kind === "move") {
          const move = splitMoveNote(entry.payload.text).move || entry.payload.text;
          return [`[${state.playerCharacter}] ${move}`];
        }
        if (entry.payload.kind === "reply") return [stripSceneState(entry.payload.text)];
        return [];
      })
      .slice(-6);
    currentScenePart = section("current_open_scene", [
      `Scene ${state.scene.number}, ${state.scene.title}, at ${state.scene.place} (started ${say(state, state.scene.at)}; currently with ${state.scene.here.join(", ") || "nobody else"}).`,
      ...(recent.length ? ["Recent exchanges:", ...recent] : [])
    ].join("\n\n"));
  } else if (state.scene?.closed) {
    currentScenePart = section("between_scenes", `Scene ${state.scene.number} (${state.scene.title}) has closed. The player is at the Day View (${say(state, state.clock)}), deciding what comes next.`);
  }

  return join([layered.standing, tiersPart(state, tiered), stretchPart, runPart, currentScenePart]);
}

/**
 * Builds the exact Writers' Room model request with shared Layer 1 (`storyLayer`) and strictly append-only alternating
 * `user`/`assistant` turns (`standingSnapshot` merged into Turn 0 alongside message 0 so Gemini/Anthropic/Codex all
 * receive valid alternating roles AND byte-identical prefixes across turns).
 */
export function directorChatCall(
  state: State,
  standingSnapshot: string,
  messages: { role: "user" | "assistant"; text: string }[],
  anchorHead: string,
  storyId: string
) {
  const system = layers(state, nothingBeside(), "director", [], [], [], CHAT_PROMPT).story;
  const turns: { role: "user" | "assistant"; text: string }[] = [];
  for (const [index, msg] of messages.entries()) {
    const body = index === 0 && msg.role === "user"
      ? `${standingSnapshot}\n\n<writers_room_message>\n${msg.text}\n</writers_room_message>`
      : msg.text;
    const prev = turns.at(-1);
    if (prev && prev.role === msg.role) prev.text = `${prev.text}\n\n${body}`;
    else turns.push({ role: msg.role, text: body });
  }
  if (!turns.length) turns.push({ role: "user", text: standingSnapshot });
  const flatPrompt = join([
    standingSnapshot,
    section("writers_room_chat", messages.map(msg => `${msg.role === "user" ? "Player" : "Director"}: ${msg.text}`).join("\n\n"))
  ]);
  return {
    system,
    prompt: flatPrompt,
    conversation: turns,
    tools: { story: { storyId, head: anchorHead }, web: false },
    facts: { job: "director_chat", messages: messages.length, sceneOpen: Boolean(state.scene && !state.scene.closed) }
  };
}

/** Runs one conversational Writers' Room turn (unconstrained text, read-only Story lookup tools). */
export async function chatWithDirector(
  models: Models,
  choices: ModelChoice[],
  state: State,
  standingSnapshot: string,
  messages: { role: "user" | "assistant"; text: string }[],
  anchorHead: string,
  storyId: string,
  traceId: string,
  signal: AbortSignal,
  onText?: (delta: string) => void
): Promise<{ text: string; callId: string; model: ModelChoice; lookups: string[] }> {
  const call = directorChatCall(state, standingSnapshot, messages, anchorHead, storyId);
  const { value, callId, model, lookups } = await runAgent<string>(
    models,
    choices,
    { agent: "director", system: call.system, prompt: call.prompt, conversation: call.conversation, tools: call.tools, facts: call.facts, traceId, storyId },
    answer => (typeof answer === "string" && answer.trim() ? { ok: true, value: answer.trim() } : { ok: false, problems: ["Reply conversationally to the player."] }),
    BUDGETS.directorChat,
    signal,
    undefined,
    onText
  );
  return { text: value, callId, model, lookups };
}

/** Validates a synthesized Writers' Room proposal. */
export function checkDirectorProposal(sceneOpen: boolean, answer: unknown): Checked<DirectorBriefDraft> {
  const format = matches<RawProposal>(BRIEF_PROPOSAL_SCHEMA, answer);
  if (!format.ok) return format;
  const raw = format.value;
  const summary = raw.summary.trim();
  if (!summary) return { ok: false, problems: ["summary: must state the agreed direction"] };
  const keepInMind = [...new Set(raw.keep_in_mind.map(line => line.trim()).filter(Boolean))].slice(0, MAX_KEEP_IN_MIND);
  const thisScene = sceneOpen && raw.this_scene?.trim() ? raw.this_scene.trim() : null;
  return { ok: true, value: { summary, keepInMind, thisScene } };
}

/**
 * Synthesizes the agreed Writers' Room direction into a crisp preview proposal by appending ONE final user turn onto
 * the exact same cached Writers' Room conversation (~97% KV-cache reuse).
 */
export async function synthesizeDirectorProposal(
  models: Models,
  choices: ModelChoice[],
  state: State,
  standingSnapshot: string,
  messages: { role: "user" | "assistant"; text: string }[],
  anchorHead: string,
  storyId: string,
  traceId: string,
  signal: AbortSignal
): Promise<{ value: DirectorBriefDraft; callId: string; model: ModelChoice }> {
  const sceneOpen = Boolean(state.scene && !state.scene.closed);
  const base = directorChatCall(state, standingSnapshot, [...messages, { role: "user", text: PROPOSE_INSTRUCTION }], anchorHead, storyId);
  const { value, callId, model } = await runAgent<DirectorBriefDraft>(
    models,
    choices,
    {
      agent: "director",
      system: base.system,
      prompt: base.prompt,
      conversation: base.conversation,
      schema: BRIEF_PROPOSAL_SCHEMA,
      tools: { story: null, web: false },
      facts: { job: "director_propose", sceneOpen },
      traceId,
      storyId
    },
    answer => checkDirectorProposal(sceneOpen, answer),
    { turns: 1, ms: BUDGETS.directorChat.ms },
    signal
  );
  return { value, callId, model };
}
