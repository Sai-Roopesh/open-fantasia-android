import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import type { Models } from "../models/model-call.js";
import { nothingBeside } from "../story/beside.js";
import type { Chronicle, EngagementChange, Entry, Moment } from "../story/entries.js";
import type { Engagement, Fact, ModelChoice, Quote, State } from "../story/state.js";
import { minutesOf, parseStoryTime } from "../time.js";
import { engagementsForChronicle } from "../story/day.js";
import { samePlace } from "../story/places.js";
import { livedAs, tierOf, tiers } from "../story/relevance.js";
import { asCall, join, layers, recallFacts, say, section, splitMoveNote } from "../context/lens.js";
import { claimsAboutPlayer, playerNames } from "./deciding.js";
import { matches, namer, nullable, oneOf, peopleEnum, storyTime, text, timeFormat, wordCount } from "./format.js";
import { BUDGETS, runAgent, type Checked, type ToolKit } from "./step.js";
import { checkTruth, truthFormat, type RawTruth } from "./truth-record.js";

const PROMPT = readFileSync(new URL("./CHRONICLER.md", import.meta.url), "utf8");

/**
 * The Chronicler: records a closed Scene from its page, inventing nothing (docs/adr/0006): its Moments in their own
 * words, who was told what, what he now knows of people, the Bonds, his Engagements, a line for the Journal, a
 * paragraph for The Story So Far, and the truth (openspec the-truth): who each person who matters is now, what each
 * knows and believes, where things stand between any two people, what became true or stopped being, Rules and new
 * names, each from the passages it cites. Only what is not on the page is left out; nothing is sent back for its
 * length. It may look things up in the Story within its budget (docs/adr/0018).
 */
export interface ChronicleAsk {
  /** The State with the Scene closed; or open, when a long Scene is recorded so far. */
  state: State;
  /** The Scene's entries, opening to close, or as far as it has been played. */
  scene: Entry[];
  /**
   * The Scene is still being played and has run past what is carried word for word: it is recorded incrementally as a
   * finished Scene is (the-storys-mind design decision 8).
   */
  soFar?: boolean;
}

/** The passages still to record: those after the record kept while the Scene was played, when it ran long. */
function toRecord(ask: ChronicleAsk): Entry[] {
  const through = ask.state.scene?.recorded?.through;
  const at = through ? ask.scene.findIndex(entry => entry.id === through) : -1;
  return at >= 0 ? ask.scene.slice(at + 1) : ask.scene;
}

export type ChronicleRecord = Omit<Chronicle, "kind" | "scene" | "callId" | "model" | "dropped">;

interface Raw {
  summary: string;
  paragraph: string;
  moments: { what: string; quotes: { entry: string; text: string }[]; there: string[]; weight: number }[];
  told: { moment: string; to: string[] }[];
  known: { who: string; now: string }[];
  bonds: { who: string; standing: string; turn: string }[];
  engagements: { what: string; at: string; place: string; who: string[]; expected: boolean; every: "week" | null; quotes: { entry: string; text: string }[] }[];
  changed: { engagement: string; status: "fulfilled" | "rescheduled" | "skipped" | "cancelled"; to: string | null; quotes: { entry: string; text: string }[] }[];
  /** Kept by a model that keeps to the format; a record without it changes nothing in the truth. */
  truth?: RawTruth;
}

/**
 * The longest a line may run and still be kept: what is asked for, and half again, since no model counts words
 * exactly (docs/adr/0012). Past it the line is left out, and what the Story had before stays.
 */
const KEEP_WORDS = { known: 60, standing: 60, turn: 37 } as const;

/**
 * Finds [quote] in [source] as the same words, whatever the quote marks, dashes, or spacing, and returns the source's
 * own words for it, or null: a Moment is kept in its original words (openspec living-world).
 */
function findWords(source: string, quote: string): string | null {
  const plain = (value: string) => {
    let out = "";
    const at: number[] = [];
    for (let index = 0; index < value.length; index++) {
      let char = value[index] ?? "";
      if (char === "‘" || char === "’") char = "'";
      if (char === "“" || char === "”") char = "\"";
      if (char === "—" || char === "–") char = "-";
      if (/\s/.test(char)) {
        if (out.endsWith(" ") || out.length === 0) continue;
        char = " ";
      }
      out += char;
      at.push(index);
    }
    return { out, at };
  };
  const from = plain(source);
  const matchIn = (needle: string): string | null => {
    const wanted = plain(needle.trim()).out.trim();
    if (!wanted) return null;
    const start = from.out.indexOf(wanted);
    if (start < 0) return null;
    const first = from.at[start] ?? 0;
    const last = from.at[start + wanted.length - 1] ?? first;
    return source.slice(first, last + 1);
  };
  const cleaned = quote.trim().replace(/^(?:\.\.\.|…)\s*/, "").replace(/\s*(?:\.\.\.|…)$/, "");
  const direct = matchIn(cleaned);
  if (direct !== null) return direct;
  // If a model used an interior ellipsis ("first half ... second half"), salvage the longest verbatim segment (>=20 chars).
  const parts = cleaned.split(/\s*(?:\.\.\.|…)\s*/).map(part => part.trim()).filter(part => part.length >= 20).sort((a, b) => b.length - a.length);
  for (const part of parts) {
    const found = matchIn(part);
    if (found !== null) return found;
  }
  return null;
}

/** The Scene's Moves and Replies, labelled P1 … for quoting (stripping inline OOC / director notes from Moves). */
export function passages(scene: Entry[]): { label: string; entry: Entry; text: string; move: boolean }[] {
  return scene.flatMap(entry => {
    const words = entry.payload.kind === "move"
      ? splitMoveNote(entry.payload.text).move
      : entry.payload.kind === "reply" ? entry.payload.text : entry.payload.kind === "scene_opened" ? entry.payload.prose ?? "" : "";
    return words ? [{ entry, text: words, move: entry.payload.kind === "move" }] : [];
  }).map((item, index) => ({ label: `P${index + 1}`, ...item }));
}

export function chronicleFormat(state: State, labels: string[], moments: Fact[], engagements: string[]) {
  const quote = { type: "object", additionalProperties: false, required: ["entry", "text"], properties: { entry: oneOf(labels), text } };
  const people = peopleEnum(state);
  return {
    type: "object",
    additionalProperties: false,
    required: ["summary", "paragraph", "moments", "told", "known", "bonds", "engagements", "changed", "truth"],
    properties: {
      summary: text,
      paragraph: text,
      moments: { type: "array", items: { type: "object", additionalProperties: false, required: ["what", "quotes", "there", "weight"], properties: { what: text, quotes: { type: "array", items: quote }, there: { type: "array", items: people }, weight: { type: "integer", minimum: 1, maximum: 5 } } } },
      told: { type: "array", items: { type: "object", additionalProperties: false, required: ["moment", "to"], properties: { moment: oneOf(moments.map((_, index) => `M${index + 1}`)), to: { type: "array", items: people } } } },
      known: { type: "array", items: { type: "object", additionalProperties: false, required: ["who", "now"], properties: { who: people, now: text } } },
      bonds: { type: "array", items: { type: "object", additionalProperties: false, required: ["who", "standing", "turn"], properties: { who: people, standing: text, turn: text } } },
      engagements: { type: "array", items: { type: "object", additionalProperties: false, required: ["what", "at", "place", "who", "expected", "every", "quotes"], properties: { what: text, at: timeFormat(state, ", strictly after this Scene ends"), place: text, who: { type: "array", items: people }, expected: { type: "boolean" }, every: { type: ["string", "null"], enum: ["week", null] }, quotes: { type: "array", items: quote } } } },
      changed: { type: "array", items: { type: "object", additionalProperties: false, required: ["engagement", "status", "to", "quotes"], properties: { engagement: oneOf(engagements), status: { type: "string", enum: ["fulfilled", "rescheduled", "skipped", "cancelled"] }, to: nullable(timeFormat(state, ", required only when status is rescheduled")), quotes: { type: "array", items: quote } } } },
      truth: truthFormat(state, quote)
    }
  } as const;
}

const TIER = { close: "Close, kept in full", mover: "a Mover's, kept in full", other: "a line" } as const;

/**
 * The Chronicler's prompt in four layers (the-storys-mind design decision 7), as every agent reads the Story: its
 * instructions and the Story, with each Rule's id; where things stand before the Scene is recorded, for the people in
 * it, with the id of each kept item a record can change or close; the Scene word for word, every passage labelled for
 * quoting; then this moment: the lines it rewrites for each person in the Scene, the Moments they know, the
 * Engagements on, each by its label, and the task.
 */
export function chroniclerPrompt(ask: ChronicleAsk, moments: Fact[]): { system: string; prompt: string } {
  const { state } = ask;
  const scene = state.scene;
  const met = scene?.met ?? [];
  const pc = state.playerCharacter;
  const tiered = tiers(state);
  const person = (name: string) => {
    const as = livedAs(state, name);
    return [
      `${name}${as !== name ? `, of ${as}` : ""}`,
      `  What ${pc} knows of them: ${state.known[name]?.text ?? "nothing yet"}`,
      `  Where things stand: ${state.bonds[name]?.standing ?? "no history yet"}`,
      `  Their Life: ${TIER[tierOf(state, name, tiered)]}`
    ].join("\n");
  };
  const elsewhere = tiered.close.filter(name => !met.some(here => livedAs(state, here) === name));
  const recorded = scene?.recorded;
  // The people in the Scene, and the Group each is lived as: a Group's Life is kept once, for all its members.
  const present = [...new Set([...met, ...met.map(name => livedAs(state, name))])];
  const layered = layers(state, nothingBeside(), "chronicler", present, [], [
    section("people_in_the_scene", [...met.map(person), elsewhere.length ? `Close, and not in the Scene: ${elsewhere.join(", ")}.` : ""].filter(Boolean).join("\n")),
    section("known_moments", moments.map((fact, index) => `M${index + 1} (Scene ${fact.scene}; known to ${fact.knownTo.join(", ")}): ${fact.what}`).join("\n")),
    // Every relevant Engagement (including those falling during this Scene), by the label a record updates it by.
    section("engagements_on", engagementsForChronicle(state).map(({ engagement, at, duringScene }, index) => `E${index + 1}: ${engagement.what} ${say(state, at)}${engagement.every ? ", every week" : ""}, ${engagement.place}${duringScene ? " [during this Scene]" : ""}`).join("\n")),
    recorded ? section("recorded_so_far", `The Scene ran long, and was recorded while it was played, as far as the passage before P1: ${recorded.paragraph} What that record kept is kept already.`) : null,
    section("task", ask.soFar
      ? "The Scene is still being played. Extend its cumulative record through the new passages below: the paragraph must retain the earlier record and incorporate what happened since. Record only NEW Moments, Bond turns, Engagements and truth changes from these new passages; earlier facts are already kept. Do not close the Scene."
      : recorded ? "The Scene has ended. Record what came after its record so far; your line and paragraph tell the whole Scene." : "The Scene has ended. Record it.")
  ], PROMPT);
  // The Scene whole, never cut for length: every passage it quotes is labelled.
  const words = passages(toRecord(ask)).map(item => `[${item.label}${item.move ? ` move by ${pc}` : ""}]\n${item.text}`).join("\n\n");
  return asCall({ ...layered, scene: join([layered.scene, section("scene_so_far", words)]) });
}

/** Checks the record: what is not on the page is left out; only an answer that is not a record at all is sent back. */
export function checkChronicle(ask: ChronicleAsk, moments: Fact[], answer: unknown): Checked<ChronicleRecord> {
  const { state } = ask;
  const items = passages(toRecord(ask));
  const shown = engagementsForChronicle(state);
  const asked = chronicleFormat(state, items.map(item => item.label), moments, shown.map((_, index) => `E${index + 1}`));
  // A record that says nothing of the truth is still a record: it changes nothing in the truth (docs/adr/0012).
  const format = matches<Raw>({ ...asked, required: asked.required.filter(key => key !== "truth") }, answer);
  if (!format.ok) return format;
  const raw = format.value;
  const dropped: string[] = [];
  const pc = state.playerCharacter;
  const pcNames = playerNames({ name: pc, aliases: state.people[pc]?.aliases ?? [] }, Object.values(state.people));
  const quotesOf = (where: string, quotes: { entry: string; text: string }[]): Quote[] => quotes.flatMap(quote => {
    const targetIndex = items.findIndex(passage => passage.label === quote.entry);
    const item = targetIndex >= 0 ? items[targetIndex] : undefined;
    const direct = item ? findWords(item.text, quote.text) : null;
    if (item && direct !== null) return [{ entry: item.entry.id, text: direct }];
    // When the cited passage label exists in this Scene but the model swapped indices (e.g. P24 vs P34),
    // search other passages in this same Scene (closest first) before dropping a verbatim quote.
    if (item) {
      const candidates = items
        .map((passage, index) => ({ passage, distance: Math.abs(index - targetIndex) }))
        .filter(({ distance }) => distance > 0)
        .sort((left, right) => left.distance - right.distance);
      for (const { passage } of candidates) {
        const salvaged = findWords(passage.text, quote.text);
        if (salvaged !== null) return [{ entry: passage.entry.id, text: salvaged }];
      }
    }
    dropped.push(`${where}: "${quote.text.slice(0, 40)}" is not in ${quote.entry}`);
    return [];
  });
  const named = namer(state, dropped, "people");
  const sceneEnd = parseStoryTime(ask.soFar ? state.clock : (state.scene?.endedAt ?? state.clock));

  const recorded: Moment[] = raw.moments.slice(0, 5).flatMap((moment, index) => {
    const quotes = quotesOf(`moments[${index}]`, moment.quotes);
    if (!quotes.length) return (dropped.push(`moments[${index}]: none of its words are on the page`), []);
    const quotesMove = quotes.some(quote => items.find(item => item.entry.id === quote.entry)?.move);
    if (!quotesMove && claimsAboutPlayer(moment.what, pcNames)) return (dropped.push(`moments[${index}]: says what ${pc} did without quoting his Move`), []);
    // A Reply that says what he did or said, when no Move of his did, invents his past: it is not remembered.
    if (!quotesMove && quotes.some(quote => claimsAboutPlayer(quote.text, pcNames))) return (dropped.push(`moments[${index}]: its words claim what ${pc} did or said, and no Move of his says so`), []);
    return [{ what: moment.what.trim(), quotes, there: named(moment.there), weight: moment.weight }];
  });
  const told = raw.told.flatMap(item => {
    const fact = moments[Number(item.moment.slice(1)) - 1];
    return fact ? [{ fact: fact.id, to: named(item.to) }] : [];
  });
  const engagements: Engagement[] = raw.engagements.flatMap((item, index) => {
    const at = storyTime(item.at, state.dayOne);
    const time = at ? parseStoryTime(at) : null;
    if (!time || (sceneEnd && minutesOf(time) <= minutesOf(sceneEnd))) {
      dropped.push(`engagements[${index}]: "${item.at}" is not a future time after the Scene ended`);
      return [];
    }
    const quotes = quotesOf(`engagements[${index}]`, item.quotes);
    if (!quotes.length) return (dropped.push(`engagements[${index}]: it was not arranged on the page`), []);
    const place = item.place.trim();
    const who = named(item.who);
    const duplicateIndex = shown.findIndex(existing => {
      const existingTime = parseStoryTime(existing.at);
      if (!existingTime || Math.abs(minutesOf(existingTime) - minutesOf(time)) > 60) return false;
      return samePlace(existing.engagement.place, place);
    });
    if (duplicateIndex >= 0) {
      dropped.push(`engagements[${index}]: duplicates E${duplicateIndex + 1} already on the calendar`);
      return [];
    }
    return [{ id: `g-${randomUUID().slice(0, 8)}`, what: item.what.trim(), at: at as string, place, who, expected: item.expected, every: item.every, quotes }];
  });
  const changed: EngagementChange[] = raw.changed.flatMap<EngagementChange>((item, index) => {
    const on = shown[Number(item.engagement.slice(1)) - 1];
    if (!on) {
      dropped.push(`changed[${index}]: ${item.engagement} is not one of the shown engagements`);
      return [];
    }
    const quotes = quotesOf(`changed[${index}]`, item.quotes);
    if (!quotes.length) {
      dropped.push(`changed[${index}]: no verbatim quote on the page proves ${item.engagement} was ${item.status}`);
      return [];
    }
    if (item.status === "cancelled") return [{ engagement: on.engagement.id, status: "cancelled", quotes }];
    if (item.status === "fulfilled" || item.status === "skipped") {
      return [{ engagement: on.engagement.id, status: item.status, occurrenceAt: on.at, quotes }];
    }
    const to = item.to ? storyTime(item.to, state.dayOne) : null;
    if (!to) {
      dropped.push(`changed[${index}]: ${item.engagement} rescheduled requires a valid "to" time`);
      return [];
    }
    return [{ engagement: on.engagement.id, status: "rescheduled", to, quotes }];
  });
  const tooLong = (where: string, line: string, limit: number, asked: string) => {
    if (wordCount(line) <= limit) return false;
    dropped.push(`${where} is ${wordCount(line)} words; say it in ${asked} or fewer`);
    return true;
  };
  const known = raw.known.flatMap(line => named([line.who]).flatMap(who => (tooLong(`known: the line for ${who}`, line.now, KEEP_WORDS.known, "forty-five") ? [] : [{ who, now: line.now.trim() }])));
  const explicitBonds = raw.bonds.flatMap(line => named([line.who]).flatMap(who => (
    tooLong(`bonds: where things stand with ${who}`, line.standing, KEEP_WORDS.standing, "forty") || tooLong(`bonds: the turn with ${who}`, line.turn, KEEP_WORDS.turn, "twenty-five")
      ? [] : [{ who, standing: line.standing.trim(), turn: line.turn.trim() }])));
  const truth = checkTruth(state, raw.truth, { scene: state.scene?.number ?? 0, quotes: quotesOf, dropped });
  // Auto-project player pairs from `truth.between` into `bonds` when Chronicler did not duplicate them in `bonds`.
  const bonded = new Set(explicitBonds.map(bond => bond.who));
  const projectedBonds = truth.between.flatMap(change => {
    if (!change.people.includes(pc)) return [];
    const other = change.people.find(name => name !== pc);
    if (!other || bonded.has(other) || !state.people[other]) return [];
    const standing = trimWords(change.stands ?? state.bonds[other]?.standing ?? "", 40);
    const turn = trimWords(change.turn?.text ?? "", 25);
    if (!standing || !turn) return [];
    bonded.add(other);
    return [{ who: other, standing, turn }];
  });
  const bonds = [...explicitBonds, ...projectedBonds];
  return { ok: true, dropped, value: { summary: raw.summary.trim(), paragraph: raw.paragraph.trim(), moments: recorded, told, known, bonds, engagements, changed, truth } };
}

function trimWords(value: string, max: number): string {
  const words = value.trim().split(/\s+/).filter(Boolean);
  if (words.length <= max) return words.join(" ");
  return `${words.slice(0, max - 1).join(" ")}…`;
}

/** What the Chronicler may look up: the Story as it stood when the Scene closed. */
function toolsFor(ask: ChronicleAsk, storyId: string): ToolKit {
  const head = ask.scene.at(-1)?.id;
  return { story: head ? { storyId, head } : null, web: false };
}

export async function writeChronicle(models: Models, choices: ModelChoice[], ask: ChronicleAsk, storyId: string, traceId: string, signal: AbortSignal): Promise<{ value: ChronicleRecord; callId: string; model: ModelChoice; dropped: string[]; lookups: string[] }> {
  const moments = recallFacts(ask.state, ask.state.scene?.met ?? []);
  const { system, prompt } = chroniclerPrompt(ask, moments);
  const items = passages(toRecord(ask)).map(item => item.label);
  const shown = engagementsForChronicle(ask.state).map((_, index) => `E${index + 1}`);
  return runAgent(models, choices, { agent: "chronicler", system, prompt, schema: chronicleFormat(ask.state, items, moments, shown), tools: toolsFor(ask, storyId), facts: { passages: passages(toRecord(ask)).map(item => ({ label: item.label, move: item.move, text: item.text })), scene: ask.state.scene?.number }, traceId, storyId }, answer => checkChronicle(ask, moments, answer), BUDGETS.chronicler, signal);
}
