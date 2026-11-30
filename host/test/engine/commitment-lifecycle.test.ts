import { describe, expect, it } from "vitest";
import { checkChronicle } from "../../src/agents/chronicler.js";
import { composerCall } from "../../src/agents/composer.js";
import { rephraserCall } from "../../src/agents/rephraser.js";
import { checkWeave } from "../../src/agents/weaver.js";
import { scenePlaceSpans } from "../../src/engine/scene-end.js";
import { besideOf } from "../../src/store/beside.js";
import { sceneEntries } from "../../src/store/scene-entries.js";
import { engagementsAhead, engagementsForChronicle, offersOn } from "../../src/story/day.js";
import type { Chronicle, Entry, Payload, WorldMoved } from "../../src/story/entries.js";
import { apply } from "../../src/story/reducer.js";
import type { Engagement, PlannedScene, State } from "../../src/story/state.js";
import { emptyUpdate } from "../../src/story/truth.js";
import { formatStoryTime, parseAnyTime } from "../../src/time.js";
import { sceneView } from "../../src/views/scene.js";
import { playable } from "../support/play.js";
import { hogwartsWorldStoryFile } from "../support/story-files.js";

const SONNET = { provider: "claude", model: "claude-sonnet-5-5" } as const;
const beats = [
  { text: "a", status: "in_play" },
  { text: "b", status: "pending" },
  { text: "c", status: "pending" }
];

function writerMeta(changes: Record<string, unknown> = {}) {
  return {
    answer: JSON.stringify({
      frame: null, comes_in: [], goes: [], beats, note: "n", call: "continue", intensity: 2, minutes: 2, in_play: [], moves_to: null,
      ...changes
    })
  };
}

function chronicleAnswer(changes: Record<string, unknown> = {}) {
  return {
    answer: JSON.stringify({
      summary: "The Scene was played.",
      paragraph: "The Scene played out from start to finish.",
      moments: [],
      told: [],
      known: [],
      bonds: [],
      engagements: [],
      changed: [],
      ...changes
    })
  };
}

describe("AM/PM time parsing and End-Scene clock authority (ADR 0026)", () => {
  it("normalizes 24-hour and 12-hour AM/PM times unambiguously and rejects invalid meridiem hours", () => {
    const dayOne = "2026-11-26";
    expect(formatStoryTime(parseAnyTime("2026-12-10 08:40", dayOne)!)).toBe("Day 15 08:40");
    expect(formatStoryTime(parseAnyTime("2026-12-10 8:40 am", dayOne)!)).toBe("Day 15 08:40");
    expect(formatStoryTime(parseAnyTime("2026-12-10 7:15 pm", dayOne)!)).toBe("Day 15 19:15");
    expect(formatStoryTime(parseAnyTime("2026-12-10 12:00 am", dayOne)!)).toBe("Day 15 00:00");
    expect(formatStoryTime(parseAnyTime("2026-12-10 12:30 pm", dayOne)!)).toBe("Day 15 12:30");
    expect(formatStoryTime(parseAnyTime("Day 15 7:15 pm", null)!)).toBe("Day 15 19:15");
    expect(parseAnyTime("2026-12-10 13:00 pm", dayOne)).toBeNull();
    expect(parseAnyTime("2026-12-10 0:15 am", dayOne)).toBeNull();
    expect(parseAnyTime("2026-12-10 25:00", dayOne)).toBeNull();
  });

  it("exposes SceneView.clock and lets the player confirm/adjust End Scene time across hours or days, enforcing monotonic bounds", async () => {
    const story = hogwartsWorldStoryFile({ title: "The Five O'Clock Hour", place: "Raghuram residence, JP Nagar", at: "Day 15 05:00", who: ["Hermione Granger"] });
    const played = playable(story, { writer: [writerMeta({ minutes: 5 }), writerMeta({ minutes: 240 })] });
    await played.play("We sit through dawn pooja.");
    const viewBefore = sceneView(played.mac, played.engine, played.storyId, "t-view");
    expect(viewBefore.clock).toMatchObject({ at: "Day 15 05:05", day_one: story.clock!.day_one });

    // Even if LLM over-estimated the clock to 09:05, player can correct it downward to 08:50 (>= scene.at 05:00 and worldAt 05:00).
    await played.play("We get ready and leave.");
    expect(played.state().clock).toBe("Day 15 09:05");
    expect(() => played.engine.endScene(played.storyId, played.head(), "t-bad", "Day 15 04:30")).toThrow(/cannot end before/);
    expect(() => played.engine.endScene(played.storyId, played.head(), "t-malformed", "tomorrow")).toThrow(/not a time/);

    played.engine.endScene(played.storyId, played.head(), "t-end", "Day 15 08:50");
    await played.engine.ended(played.storyId);
    expect(played.state().scene?.endedAt).toBe("Day 15 08:50");
    expect(played.state().clock).toBe("Day 15 08:50");
  });

  it("supports multi-day Scenes via End-Scene endedAt", async () => {
    const story = hogwartsWorldStoryFile({ title: "Two Days", place: "The Great Hall", at: "Day 5 09:00", who: ["Hermione Granger"] });
    const played = playable(story);
    await played.play("We spend the whole day and overnight talking.");
    played.engine.endScene(played.storyId, played.head(), "t-end", "Day 6 10:30");
    await played.engine.ended(played.storyId);
    expect(played.state().scene?.endedAt).toBe("Day 6 10:30");
    expect(played.state().clock).toBe("Day 6 10:30");
  });
});

describe("Incident replay: same-scene promise + fulfillment, unrelated 09:00 appointment, and legacy reconciliation (ADR 0026)", () => {
  const OFFER_QUOTE = "I can drop you at Koramangala at 8:40.";
  const ARRIVAL_QUOTE = "You pull up at the agreed corner of 80 Feet Road.";

  it("blocks a same-scene completed ride from entering calendar while keeping an unrelated 09:00 appointment strictly enforced", async () => {
    const story = hogwartsWorldStoryFile({ title: "The Five O'Clock Hour", place: "Raghuram residence, JP Nagar", at: "Day 15 05:00", who: ["Hermione Granger"] });
    const nineOClock: Engagement = {
      id: "g-appt-0900",
      what: "Morning appointment at McGonagall's office.",
      at: "Day 15 09:00",
      place: "McGonagall's office",
      who: ["Minerva McGonagall"],
      expected: true,
      every: null,
      quotes: []
    };
    const played = playable(story, {
      actor: [
        { answer: "She nods and agrees to the 8:40 ride." },
        { answer: `${ARRIVAL_QUOTE} She steps out with a brief nod.` }
      ],
      writer: [
        writerMeta({ minutes: 5 }),
        writerMeta({ minutes: 52, moves_to: "Corner of 80 Feet Road, Koramangala" })
      ],
      // Even if Chronicler erroneously emits the 08:40 ride into engagements, checkChronicle rejects it because 08:40 <= endedAt (08:50).
      chronicler: [chronicleAnswer({
        engagements: [{
          what: "Drive to Koramangala (already took place in this scene).",
          at: "Day 15 08:40",
          place: "Raghuram residence, JP Nagar",
          who: ["Hermione Granger"],
          expected: true,
          every: null,
          quotes: [{ entry: "P2", text: OFFER_QUOTE }]
        }]
      })]
    });

    // Seed the unrelated 09:00 appointment on the Path before play.
    const headBefore = played.head();
    const seeded = played.mac.tree.append(played.storyId, headBefore, {
      kind: "chronicle", scene: 0, summary: "", paragraph: "", moments: [], told: [], known: [], bonds: [],
      engagements: [nineOClock], changed: [], truth: emptyUpdate(), dropped: [], callId: "seed", model: SONNET
    });
    played.mac.tree.moveHead(played.mac.tree.currentPath(played.storyId)!.id, headBefore, seeded.id);

    await played.play(OFFER_QUOTE);
    await played.play("I drive her to Koramangala.");
    // Stored clock drifted to 05:57, player confirms authoritative End Scene time at 08:50 am.
    expect(played.state().clock).toBe("Day 15 05:57");
    played.engine.endScene(played.storyId, played.head(), "t-end", "Day 15 08:50");
    await played.engine.ended(played.storyId);

    // 08:40 ride was dropped and NEVER entered calendar; 09:00 appointment remains pending.
    expect(played.state().calendar.map(item => item.id)).toEqual(["g-appt-0900"]);
    expect(engagementsAhead(played.state()).map(item => item.engagement.id)).toEqual(["g-appt-0900"]);

    // Player skips to tomorrow evening (Day 16 19:15): Gap Weaver sees ONLY G1 (the 09:00 appointment), NOT the 08:40 ride.
    const tomorrow = played.view().day_view!.choices.skips.find(skip => skip.label === "Tomorrow")!;
    played.engine.choose(played.storyId, { after: played.head(), kind: "skip", at: tomorrow.at, gap: null }, "t-gap");
    await played.engine.settled(played.storyId);

    const gapRequest = played.models.weaver.requests.at(-1)!;
    const gapFacts = gapRequest.facts as { missed: { label: string; at: string; place: string }[] };
    expect(gapFacts.missed.map(item => [item.label, item.at, item.place])).toEqual([["G1", "Day 15 09:00", "McGonagall's office"]]);
    expect(played.state().occurrences["g-appt-0900@Day 15 09:00"]).toMatchObject({
      engagementId: "g-appt-0900",
      at: "Day 15 09:00",
      status: "missed",
      by: "weaver"
    });
    expect(played.view().turn.kind).toBe("idle");
  });

  it("keeps a promise alone pending when the Scene ends before the agreed time", async () => {
    const story = hogwartsWorldStoryFile({ title: "Dawn", place: "Raghuram residence, JP Nagar", at: "Day 15 05:00", who: ["Hermione Granger"] });
    const played = playable(story, {
      actor: [{ answer: "She agrees to 8:40." }],
      chronicler: [chronicleAnswer({
        engagements: [{
          what: "Drive to Koramangala.",
          at: "Day 15 08:40",
          place: "Raghuram residence, JP Nagar",
          who: ["Hermione Granger"],
          expected: true,
          every: null,
          quotes: [{ entry: "P2", text: OFFER_QUOTE }]
        }]
      })]
    });
    await played.play(OFFER_QUOTE);
    played.engine.endScene(played.storyId, played.head(), "t-end", "Day 15 06:00");
    await played.engine.ended(played.storyId);
    expect(played.state().calendar).toHaveLength(1);
    expect(engagementsAhead(played.state()).map(item => item.next)).toEqual(["Day 15 08:40"]);
  });

  it("reconciles a legacy Path where an already-played event sits on calendar via already_played without double-narrating or blocking", () => {
    const story = hogwartsWorldStoryFile({ title: "The Five O'Clock Hour", place: "Raghuram residence, JP Nagar", at: "Day 15 05:00", who: ["Hermione Granger"] });
    const ride: Engagement = { id: "g-c56111cf", what: "The ride took place in this scene.", at: "Day 15 08:40", place: "Raghuram residence, JP Nagar", who: ["Hermione Granger"], expected: true, every: null, quotes: [] };
    const appt: Engagement = { id: "g-appt-0900", what: "09:00 appointment.", at: "Day 15 09:00", place: "McGonagall's office", who: ["Minerva McGonagall"], expected: true, every: null, quotes: [] };
    let seq = 0;
    const mk = (payload: Payload): Entry => ({ seq: ++seq, id: `e${seq}`, storyId: "s", parentId: null, payload, createdAt: "2026-11-30T00:00:00Z" });
    const move = mk({ kind: "move", text: "I go about my days quietly until tomorrow.", choice: { kind: "skip", place: null, at: "Day 16 19:15", who: [], scene: null, engagement: null } });
    const state = [
      mk({ kind: "story_set_up", storyFile: story, portraits: {} }),
      mk({ kind: "scene_opened", number: 9, title: "The Five O'Clock Hour", place: "Raghuram residence, JP Nagar", at: "Day 15 05:00", who: ["Hermione Granger"], prose: null, startsAt: null, purpose: null, exit: null }),
      mk({ kind: "scene_closed", by: "player", endedAt: "Day 15 05:57" }),
      mk({ kind: "chronicle", scene: 9, summary: "s", paragraph: "p", moments: [], told: [], known: [], bonds: [], engagements: [ride, appt], changed: [], truth: emptyUpdate(), dropped: [], callId: "c", model: SONNET }),
      move
    ].reduce<State | null>((s, e) => apply(s, e), null)!;

    const ask = {
      state,
      from: "Day 15 05:57",
      until: "Day 16 19:15",
      gap: true,
      scene: [move],
      missed: [
        { engagementId: appt.id, at: appt.at, place: appt.place, what: appt.what, who: appt.who, expected: true },
        { engagementId: ride.id, at: ride.at, place: ride.place, what: ride.what, who: ride.who, expected: true }
      ]
    };
    const checked = checkWeave(ask, {
      lives: [], threads: [], meanwhile: [], on: [],
      happened: [{ id: "H1", what: "McGonagall waited at 9:00 and noticed Roopesh did not come.", at: "Day 15 09:00", where: "McGonagall's office", known_to: ["Minerva McGonagall"], landmark: null, move: null }],
      resolved: [
        { item: "G1", outcome: "missed", happened: "H1", note: null },
        { item: "G2", outcome: "already_played", happened: null, note: "Played out in Scene 9." }
      ]
    });
    expect(checked.ok).toBe(true);
    if (!checked.ok) return;
    expect(checked.value.happened).toHaveLength(1);
    expect(checked.value.resolved).toEqual([
      { engagementId: "g-appt-0900", at: "Day 15 09:00", outcome: "missed", happenedId: checked.value.happened[0]!.id },
      { engagementId: "g-c56111cf", at: "Day 15 08:40", outcome: "already_played", happenedId: null, note: "Played out in Scene 9." }
    ]);
    const after = apply(state, mk({ kind: "world_moved", scene: 9, gap: true, from: ask.from, until: ask.until, ...checked.value, dropped: [], callId: "w", model: SONNET }));
    expect(after.occurrences["g-c56111cf@Day 15 08:40"]).toMatchObject({ status: "already_resolved", by: "weaver" });
    expect(after.occurrences["g-appt-0900@Day 15 09:00"]).toMatchObject({ status: "missed", by: "weaver" });
    expect(engagementsAhead(after, "Day 15 06:00")).toEqual([]);
  });
});

describe("Earlier-scene fulfillment, multi-place spans, weekly recurrence, rewind, and retry idempotency (ADR 0026)", () => {
  it("tracks multi-place Scene spans piecewise instead of crediting only the final place", () => {
    let seq = 0;
    const mk = (payload: Payload): Entry => ({ seq: ++seq, id: `e${seq}`, storyId: "s", parentId: null, payload, createdAt: "2026-11-30T00:00:00Z" });
    const entries = [
      mk({ kind: "scene_opened", number: 1, title: "Morning", place: "Raghuram residence, JP Nagar", at: "Day 15 05:00", who: [], prose: null, startsAt: null, purpose: null, exit: null }),
      mk({ kind: "beat_note", plan: null, here: [], goes: [], beats: [], note: "", call: "continue", intensity: 2, clock: "Day 15 08:45", inPlay: [], place: "Corner of 80 Feet Road, Koramangala", callId: "c1", model: SONNET })
    ];
    expect(scenePlaceSpans(entries, "Day 15 09:05")).toEqual([
      { place: "Raghuram residence, JP Nagar", from: "Day 15 05:00", until: "Day 15 08:45" },
      { place: "Corner of 80 Feet Road, Koramangala", from: "Day 15 08:45", until: "Day 15 09:05" }
    ]);
  });

  it("lets Chronicler mark an earlier-scene occurrence fulfilled (with required quote) while preserving next week of a weekly series and distinct nearby items", () => {
    const story = hogwartsWorldStoryFile({ title: "Wednesday", place: "The Great Hall", at: "Day 8 18:30", who: ["Draconia Malfoy"] });
    const weekly: Engagement = { id: "g-weekly", what: "Draconia's library hour.", at: "Day 8 19:30", place: "The library", who: ["Draconia Malfoy"], expected: true, every: "week", quotes: [] };
    const nearby: Engagement = { id: "g-nearby", what: "Snape's detention.", at: "Day 8 20:00", place: "The dungeons", who: ["Severus Snape"], expected: true, every: null, quotes: [] };
    let seq = 0;
    const mk = (payload: Payload): Entry => ({ seq: ++seq, id: `e${seq}`, storyId: "s", parentId: null, payload, createdAt: "2026-11-30T00:00:00Z" });
    const openEntry = mk({ kind: "scene_opened", number: 2, title: "Evening", place: "The Great Hall", at: "Day 8 18:30", who: ["Draconia Malfoy"], prose: null, startsAt: null, purpose: null, exit: null });
    const moveEntry = mk({ kind: "move", text: "We finish the Charms session and walk out to the courtyard." });
    const replyEntry = mk({ kind: "reply", text: "Draconia closes her book and nods once: \"Same time next week.\"", callId: "r1", model: SONNET });
    const closeEntry = mk({ kind: "scene_closed", by: "player", endedAt: "Day 8 20:15" });
    const state = [
      mk({ kind: "story_set_up", storyFile: story, portraits: {} }),
      mk({ kind: "scene_opened", number: 1, title: "Earlier", place: "The Great Hall", at: "Day 5 09:00", who: [], prose: null, startsAt: null, purpose: null, exit: null }),
      mk({ kind: "scene_closed", by: "player", endedAt: "Day 5 09:30" }),
      mk({ kind: "chronicle", scene: 1, summary: "", paragraph: "", moments: [], told: [], known: [], bonds: [], engagements: [weekly, nearby], changed: [], truth: emptyUpdate(), dropped: [], callId: "c1", model: SONNET }),
      openEntry, moveEntry, replyEntry, closeEntry
    ].reduce<State | null>((s, e) => apply(s, e), null)!;

    // Chronicler sees BOTH E1 (during this Scene) and E2 (during this Scene).
    const shown = engagementsForChronicle(state);
    expect(shown.map(item => [item.engagement.id, item.at, item.duringScene])).toEqual([
      ["g-weekly", "Day 8 19:30", true],
      ["g-nearby", "Day 8 20:00", true]
    ]);

    // Unquoted fulfillment is rejected/dropped; quoted fulfillment is kept.
    const checked = checkChronicle({ state, scene: [openEntry, moveEntry, replyEntry, closeEntry] }, [], {
      summary: "Finished library session.", paragraph: "Finished library session.",
      moments: [], told: [], known: [], bonds: [], engagements: [],
      changed: [
        { engagement: "E1", status: "fulfilled", to: null, quotes: [{ entry: "P2", text: "Draconia closes her book" }] },
        { engagement: "E2", status: "fulfilled", to: null, quotes: [] }
      ]
    });
    expect(checked.ok).toBe(true);
    if (!checked.ok) return;
    expect(checked.value.changed).toHaveLength(1);
    expect(checked.dropped).toEqual([expect.stringContaining("changed[1]: no verbatim quote on the page proves E2 was fulfilled")]);

    const after = apply(state, mk({ kind: "chronicle", scene: 2, ...checked.value, dropped: checked.dropped ?? [], callId: "c2", model: SONNET }));
    expect(after.occurrences["g-weekly@Day 8 19:30"]).toMatchObject({ status: "fulfilled_on_page", by: "chronicle" });
    expect(after.occurrences["g-nearby@Day 8 20:00"]).toBeUndefined();
    // Next week of g-weekly remains open!
    expect(engagementsAhead(after, "Day 8 19:00").map(item => [item.engagement.id, item.next])).toEqual([
      ["g-nearby", "Day 8 20:00"],
      ["g-weekly", "Day 15 19:30"]
    ]);

    // Skipping a single weekly occurrence leaves the week after open.
    const skipped = apply(after, mk({
      kind: "chronicle", scene: 3, summary: "", paragraph: "", moments: [], told: [], known: [], bonds: [], engagements: [],
      changed: [{ engagement: "g-weekly", status: "skipped", occurrenceAt: "Day 15 19:30", quotes: [] }],
      truth: emptyUpdate(), dropped: [], callId: "c3", model: SONNET
    }));
    expect(skipped.occurrences["g-weekly@Day 15 19:30"]).toMatchObject({ status: "skipped", by: "chronicle" });
    expect(engagementsAhead(skipped, "Day 15 10:00").map(item => [item.engagement.id, item.next])).toEqual([["g-weekly", "Day 22 19:30"]]);
  });

  it("preserves branch isolation on Rewind and idempotency on Retry", async () => {
    const story = hogwartsWorldStoryFile({ title: "Dawn", place: "The Great Hall", at: "Day 4 07:30", who: ["Hermione Granger"] });
    const played = playable(story, {
      weaver: [
        // Scene 1 end creates McGonagall 09:00 summons via Meanwhile.
        { answer: JSON.stringify({
          lives: [], threads: [], on: [],
          happened: [{ id: "H1", what: "McGonagall sent a summons.", at: "Day 4 07:35", where: "The Great Hall", known_to: ["Minerva McGonagall", "Roopesh Gantasala"], landmark: null, move: null }],
          meanwhile: [{ text: "McGonagall wants you at nine.", how: "told", happened: "H1", told_by: "Minerva McGonagall", about: ["Minerva McGonagall"],
            engagement: { what: "McGonagall summons.", at: "Day 4 09:00", place: "McGonagall's office", who: ["Minerva McGonagall"], expected: true, every: null } }]
        }) },
        // First Gap try fails on both models; Retry succeeds once.
        { fail: "Transient network error" },
        { fail: "Backup busy" },
        { answer: JSON.stringify({
          lives: [], threads: [], meanwhile: [], on: [],
          happened: [{ id: "H1", what: "McGonagall waited at nine and noticed Roopesh did not come.", at: "Day 4 09:00", where: "McGonagall's office", known_to: ["Minerva McGonagall"], landmark: null, move: null }],
          resolved: [{ item: "G1", outcome: "missed", happened: "H1", note: null }]
        }) }
      ]
    });

    await played.play("I finish breakfast.");
    const replyBeforeEnd = played.head();
    played.engine.endScene(played.storyId, replyBeforeEnd, "end-1", "Day 4 07:45");
    await played.engine.ended(played.storyId);
    const engagementId = played.state().calendar[0]!.id;

    const evening = played.view().day_view!.choices.skips.find(skip => skip.label === "This evening")!;
    played.engine.choose(played.storyId, { after: played.head(), kind: "skip", at: evening.at, gap: null }, "gap-1");
    await played.engine.settled(played.storyId);
    expect(played.view().turn.kind).toBe("failed");

    // Retry writes exactly ONE WorldMoved entry and ONE resolution.
    played.engine.retry(played.storyId, "retry-1");
    await played.engine.settled(played.storyId);
    const gapEntries = played.mac.tree.pathTo(played.head()).filter(e => e.payload.kind === "world_moved" && e.payload.gap);
    expect(gapEntries).toHaveLength(1);
    expect((gapEntries[0]!.payload as WorldMoved).resolved).toHaveLength(1);
    expect(played.state().occurrences[`${engagementId}@Day 4 09:00`]).toMatchObject({ status: "missed", by: "weaver" });

    // Rewind before Scene 1 ended removes the resolution on that rewound Path only.
    const originalHead = played.head();
    played.engine.rewind(played.storyId, replyBeforeEnd, originalHead, "rewind-1");
    expect(played.state().occurrences).toEqual({});
    expect(played.mac.states.at(originalHead).occurrences[`${engagementId}@Day 4 09:00`]).toMatchObject({ status: "missed" });
  });

  it("matches PlannedScene.engagement by durable ID in offersOn even when the Director rewords the place", () => {
    const story = hogwartsWorldStoryFile({ title: "Morning", place: "The Great Hall", at: "Day 5 09:00", who: ["Minerva McGonagall"] });
    const eng: Engagement = { id: "g-summons", what: "Account of the troll.", at: "Day 6 09:00", place: "Deputy Headmistress's study", who: ["Minerva McGonagall"], expected: true, every: null, quotes: [] };
    const planned: PlannedScene = {
      id: "s1.1", at: "Day 6 09:00", place: "First-floor office", who: ["Minerva McGonagall"],
      for: "McGonagall confronts him.", offer: "McGonagall expects him.", headline: "Office confrontation",
      lead: null, engagement: "g-summons", quiet: false, serves: { turn: null, lives: ["Minerva McGonagall"] }
    };
    let seq = 0;
    const mk = (payload: Payload): Entry => ({ seq: ++seq, id: `e${seq}`, storyId: "s", parentId: null, payload, createdAt: "2026-11-30T00:00:00Z" });
    const state = [
      mk({ kind: "story_set_up", storyFile: story, portraits: {} }),
      mk({ kind: "scene_opened", number: 1, title: "Morning", place: "The Great Hall", at: "Day 5 09:00", who: [], prose: null, startsAt: null, purpose: null, exit: null }),
      mk({ kind: "scene_closed", by: "player" }),
      mk({ kind: "chronicle", scene: 1, summary: "", paragraph: "", moments: [], told: [], known: [], bonds: [], engagements: [eng], changed: [], truth: emptyUpdate(), dropped: [], callId: "c", model: SONNET }),
      mk({ kind: "director_plan", from: 5, until: 9, toward: "t", landmark: null, phase: "build", scenes: [planned], leads: [], arcs: [], roadmap: [], premise: "", newThings: [], people: [], reason: "r", afterScene: 1, dropped: [], callId: "d", model: SONNET })
    ].reduce<State | null>((s, e) => apply(s, e), null)!;

    const offers = offersOn(state);
    expect(offers).toHaveLength(1);
    expect(offers[0]).toMatchObject({ pick: true, scene: "s1.1", engagement: "g-summons", expected: true });
  });

  it("replays legacy Chronicle changed ({ engagement, to }) and legacy SceneClosed/WorldMoved entries cleanly", () => {
    const story = hogwartsWorldStoryFile({ title: "Legacy", place: "The Great Hall", at: "Day 5 09:00", who: [] });
    const e1: Engagement = { id: "g-1", what: "Meeting 1", at: "Day 6 09:00", place: "Hall", who: [], expected: true, every: null, quotes: [] };
    const e2: Engagement = { id: "g-2", what: "Meeting 2", at: "Day 6 10:00", place: "Library", who: [], expected: true, every: null, quotes: [] };
    let seq = 0;
    const mk = (payload: Payload): Entry => ({ seq: ++seq, id: `e${seq}`, storyId: "s", parentId: null, payload, createdAt: "2026-11-30T00:00:00Z" });
    const legacyChronicle: Chronicle = {
      kind: "chronicle", scene: 1, summary: "s", paragraph: "p", moments: [], told: [], known: [], bonds: [],
      engagements: [e1, e2], changed: [{ engagement: "g-1", to: "off" }, { engagement: "g-2", to: "Day 6 11:30" }],
      truth: emptyUpdate(), dropped: [], callId: "c", model: SONNET
    };
    const state = [
      mk({ kind: "story_set_up", storyFile: story, portraits: {} }),
      mk({ kind: "scene_opened", number: 1, title: "Legacy", place: "The Great Hall", at: "Day 5 09:00", who: [], prose: null, startsAt: null, purpose: null, exit: null }),
      mk({ kind: "scene_closed", by: "player" }),
      mk(legacyChronicle)
    ].reduce<State | null>((s, e) => apply(s, e), null)!;
    expect(state.scene?.endedAt).toBe("Day 5 09:00");
    expect(state.calendar).toEqual([{ ...e2, at: "Day 6 11:30" }]);
  });
});

describe("Actor & Rephraser KV-cache prefix invariance (ADR 0025, 0026)", () => {
  it("preserves 100% byte-identical Layer 1 and Turn 0 prefixes across ordinary turns and omits calendar from Rephraser", async () => {
    const story = hogwartsWorldStoryFile({ title: "Cache Test", place: "The Great Hall", at: "Day 5 09:00", who: ["Hermione Granger"] });
    const played = playable(story);
    await played.play("I sit down beside Hermione.");
    const head1 = played.head();
    const { state: s1, entries: e1 } = sceneEntries(played.mac, head1);
    const ask1 = { state: s1, scene: e1, move: "I ask about Charms.", choice: null, beside: besideOf(played.mac, played.storyId, head1), path: played.mac.tree.pathTo(head1) };
    const actor1 = composerCall(ask1);
    const rephraser1 = rephraserCall(ask1, "She turns a page and answers.");

    await played.play("I ask about Charms.");
    const head2 = played.head();
    const { state: s2, entries: e2 } = sceneEntries(played.mac, head2);
    const ask2 = { state: s2, scene: e2, move: "I pass her the toast.", choice: null, beside: besideOf(played.mac, played.storyId, head2), path: played.mac.tree.pathTo(head2) };
    const actor2 = composerCall(ask2);
    const rephraser2 = rephraserCall(ask2, "She takes a slice without looking up.");

    // Actor: system + Turn 0 + verbosity strictly byte-identical across ordinary turns.
    expect(actor2.system).toBe(actor1.system);
    expect(actor2.conversation[0]!.text).toBe(actor1.conversation[0]!.text);
    expect(actor2.verbosity).toBe(actor1.verbosity);
    // Append-only: Turn 1..2N-1 of actor2 starts with all of actor1's prior turns.
    for (let i = 0; i < actor1.conversation.length - 1; i++) {
      expect(actor2.conversation[i]).toEqual(actor1.conversation[i]);
    }

    // Rephraser: system + Turn 0 strictly byte-identical and contains zero <calendar> future planning.
    expect(rephraser2.system).toBe(rephraser1.system);
    expect(rephraser2.conversation[0]!.text).toBe(rephraser1.conversation[0]!.text);
    expect(rephraser1.conversation[0]!.text).not.toContain("<calendar>");
    expect(rephraser1.tools).toEqual(rephraser2.tools);
  });
});
