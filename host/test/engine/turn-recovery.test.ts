import { describe, expect, it } from "vitest";
import { setRephrasesEveryReply } from "../../src/models/jobs.js";
import type { Script } from "../../src/models/scripted.js";
import type { DiscardMoveResponse, StoryEvent } from "../../src/protocol/generated/link.js";
import { backstageView } from "../../src/views/backstage.js";
import { pathsView } from "../../src/views/paths.js";
import { served } from "../link/served.js";
import { playable } from "../support/play.js";
import { hogwartsWorldStoryFile } from "../support/story-files.js";

/** A slow streaming script that signals [started] immediately and aborts cleanly when cancelled. */
function hangingUntilAbort(started: () => void): Script {
  return {
    from: () => {
      started();
      return { answer: Array.from({ length: 500 }, () => "streaming").join(" ") };
    }
  };
}

describe("Atomic Turn Recovery: cancel, discard, rewind, edit, and PathsView enrichment (ADR 0028)", () => {
  it("awaits clean teardown in cancelReply, rolls back orphaned beat_note, emits head_entry_id on reply_failed, and allows immediate Edit/Rewind/Discard without busy or stale_head", async () => {
    const story = hogwartsWorldStoryFile({ title: "Interrupt Test", place: "The Great Hall", at: "Day 5 18:00", who: ["Hermione Granger"] });
    let rephraserStarted!: () => void;
    const enteredRephraser = new Promise<void>(resolve => { rephraserStarted = resolve; });
    const played = playable(story);
    setRephrasesEveryReply(played.mac.home, true);
    await played.play("I sit down beside Hermione.");
    const reply1 = played.head();
    played.models.rephraser.then(hangingUntilAbort(rephraserStarted));

    const events: StoryEvent[] = [];
    played.engine.subscribe(played.storyId, e => events.push(e.event));

    // Send Move #2: Actor finishes and writes beat_note, then Rephraser hangs.
    const accepted = played.engine.move(played.storyId, "I ask her about the third floor.", reply1, "t-move2");
    await enteredRephraser;
    // Confirm the beat_note actually moved the head past move2 before cancel!
    expect(played.mac.tree.entry(played.head())!.payload.kind).toBe("beat_note");

    // Atomic cancelReply awaits teardown and rolls back the orphaned beat_note cleanly to move2!
    const cancelled = await played.engine.cancelReply(played.storyId, "t-cancel");
    expect(cancelled.head_entry_id).toBe(accepted.move_entry_id);
    expect(played.head()).toBe(accepted.move_entry_id);
    expect(played.engine.isIdle(played.storyId)).toBe(true);

    // reply_failed SSE carried the authoritative head_entry_id.
    const failedEvent = events.findLast(e => e.kind === "reply_failed");
    expect(failedEvent).toMatchObject({ kind: "reply_failed", reason: "Stopped.", head_entry_id: accepted.move_entry_id });

    // Immediate Discard Move works with zero busy/stale_head, creates NO set_aside Path, and returns the Move text!
    const discarded = played.engine.discardMove(played.storyId, cancelled.head_entry_id, "t-discard");
    expect(discarded).toMatchObject({
      head_entry_id: reply1,
      discarded_text: "I ask her about the third floor."
    });
    expect(played.head()).toBe(reply1);
    expect(played.mac.tree.paths(played.storyId)).toHaveLength(1);
    expect(pathsView(played.mac, played.storyId, "t-p").clearable).toBe(0);
  });

  it("emits authoritative head_entry_id on non-cancel Rephraser failure so Edit & Resend succeeds immediately without stale_head", async () => {
    const story = hogwartsWorldStoryFile({ title: "Fail Sync", place: "The Great Hall", at: "Day 5 18:00", who: ["Hermione Granger"] });
    const played = playable(story);
    setRephrasesEveryReply(played.mac.home, true);
    await played.play("I sit down.");
    played.models.rephraser.then({ fail: "Rephraser 500" }, { fail: "Backup 500" }, { answer: "She looks up calmly." });
    const events: StoryEvent[] = [];
    played.engine.subscribe(played.storyId, e => events.push(e.event));

    const move = played.engine.move(played.storyId, "I tap the table.", played.head(), "t-m");
    await played.engine.settled(played.storyId);
    const failedEvent = events.findLast(e => e.kind === "reply_failed")!;
    expect(failedEvent.head_entry_id).toBe(played.head());

    // Editing the failed Move using failedEvent.head_entry_id succeeds immediately with no stale_head.
    played.engine.edit(played.storyId, move.move_entry_id, "I tap the table twice.", failedEvent.head_entry_id!, "t-edit");
    await played.engine.settled(played.storyId);
    expect(played.view().turn.kind).toBe("idle");
    expect(played.view().exchanges.at(-1)!.move!.text).toBe("I tap the table twice.");
  });

  it("restores the prior Reply cleanly when discarding an interrupted Redo (zero lost Reply, zero dead branch)", async () => {
    const story = hogwartsWorldStoryFile({ title: "Redo Cancel", place: "The Great Hall", at: "Day 5 18:00", who: ["Hermione Granger"] });
    let actorStarted!: () => void;
    const enteredActor = new Promise<void>(resolve => { actorStarted = resolve; });
    const played = playable(story, {
      actor: [{ answer: "Original reply words." }, hangingUntilAbort(actorStarted)]
    });
    await played.play("I open the book.");
    const originalReplyId = played.head();

    played.engine.redo(played.storyId, originalReplyId, "Make her sharper.", false, "t-redo");
    await enteredActor;
    const cancelled = await played.engine.cancelReply(played.storyId, "t-cancel-redo");
    expect(played.mac.tree.entry(cancelled.head_entry_id)!.payload.kind).toBe("redo");

    // Discarding an interrupted Redo restores the original Reply intact and spawns zero set_aside branches!
    const discarded = played.engine.discardMove(played.storyId, cancelled.head_entry_id, "t-discard-redo");
    expect(discarded).toMatchObject({ head_entry_id: originalReplyId, discarded_text: null });
    expect(played.head()).toBe(originalReplyId);
    expect(played.view().exchanges.at(-1)!.reply!.text).toBe("Original reply words.");
    expect(played.mac.tree.paths(played.storyId)).toHaveLength(1);
  });

  it("rewinds an unanswered/stopped Move (including first Move from Day View) without spawning a dead set_aside branch", async () => {
    const story = hogwartsWorldStoryFile({ title: "Day View Interrupt", place: "The Great Hall", at: "Day 5 09:00", who: ["Hermione Granger"] });
    let weaverStarted!: () => void;
    const enteredWeaver = new Promise<void>(resolve => { weaverStarted = resolve; });
    const played = playable(story);
    await played.play("I finish breakfast.");
    played.engine.endScene(played.storyId, played.head(), "t-end");
    await played.engine.ended(played.storyId);
    const dayViewHead = played.head();

    // Queue a hanging Weaver for the Gap choice, then cancel mid-Gap.
    played.models.weaver.then(hangingUntilAbort(weaverStarted));
    const tomorrow = played.view().day_view!.choices.skips.find(s => s.label === "Tomorrow")!;
    const choice = played.engine.choose(played.storyId, { after: dayViewHead, kind: "skip", at: tomorrow.at, gap: "I read all day." }, "t-choose");
    await enteredWeaver;
    const cancelled = await played.engine.cancelReply(played.storyId, "t-cancel-gap");

    // Rewinding on that first unanswered Move returns cleanly to the Day View with ZERO dead set_aside branches!
    played.engine.rewind(played.storyId, choice.move_entry_id, cancelled.head_entry_id, "t-rewind-gap");
    expect(played.head()).toBe(dayViewHead);
    expect(played.view().day_view).not.toBeNull();
    expect(played.mac.tree.paths(played.storyId)).toHaveLength(1);
  });

  it("enriches PathsView with fork_scene, fork_snippet, latest_snippet, and archived rewind grouping, and exposes pending_briefs in BackstageView", async () => {
    const story = hogwartsWorldStoryFile({ title: "Branch Preview", place: "The Great Hall", at: "Day 5 18:00", who: ["Hermione Granger"] });
    const played = playable(story);
    await played.play("First move on main.");
    const reply1 = played.head();
    await played.play("Second move that will be rewound.");
    const reply2 = played.head();

    // Rewind past a played Reply -> creates an archived set_aside branch with fork_snippet.
    played.engine.rewind(played.storyId, reply1, reply2, "t-rewind");
    // Try another way from reply1 -> creates an intentional active branch.
    played.engine.tryAnotherWay(played.storyId, reply1, played.head(), "t-branch");
    await played.play("Diverging choice on the new branch.");

    const view = pathsView(played.mac, played.storyId, "t-paths");
    const cards = view.rows.map(r => r.path).filter((c): c is NonNullable<typeof c> => Boolean(c));
    const archived = cards.filter(c => c.archived);
    const active = cards.filter(c => !c.archived);

    expect(archived).toHaveLength(1);
    expect(archived[0]).toMatchObject({
      origin: "set_aside",
      archived: true,
      fork_scene: "Scene 1 · Branch Preview",
      fork_snippet: "Second move that will be rewound."
    });
    expect(active.find(c => c.current)).toMatchObject({
      origin: "tried",
      archived: false,
      fork_scene: "Scene 1 · Branch Preview",
      fork_snippet: "Diverging choice on the new branch."
    });

    // Commit a Writers' Room brief mid-Scene -> surfaced in BackstageView.pending_briefs!
    const chat = await played.engine.sendDirectorMessage(played.storyId, "Keep the third-floor secret active.", false, "t-dc");
    await played.engine.commitDirectorChat(played.storyId, {
      session_id: chat.session_id!,
      after: played.head(),
      summary: "Keep the third-floor corridor mystery simmering.",
      keep_in_mind: ["Snape suspects Quirrell."],
      this_scene: null,
      scope: "future"
    }, "t-commit");
    const bs = backstageView(played.mac, played.storyId, "t-bs");
    expect(bs.pending_briefs).toEqual([
      expect.objectContaining({ summary: "Keep the third-floor corridor mystery simmering.", keep_in_mind: ["Snape suspects Quirrell."] })
    ]);
  });

  it("exposes POST /stories/:id/discard-move over HTTP cleanly", async () => {
    const story = hogwartsWorldStoryFile({ title: "HTTP Discard", place: "The Great Hall", at: "Day 5 18:00", who: ["Hermione Granger"] });
    let actorStarted!: () => void;
    const enteredActor = new Promise<void>(resolve => { actorStarted = resolve; });
    const live = await served(playable(story, { actor: [{ answer: "Hello." }, hangingUntilAbort(actorStarted)] }));
    try {
      await live.play("First move.");
      const reply1 = live.head();
      await live.post("moves", { text: "Move to cancel and discard.", after: reply1 });
      await enteredActor;
      const cancelled = await live.post<{ head_entry_id: string }>("cancel", {});
      expect(cancelled.status).toBe(200);

      const discarded = await live.post<DiscardMoveResponse>("discard-move", { after: cancelled.body.head_entry_id });
      expect(discarded.status).toBe(200);
      expect(discarded.body).toMatchObject({ head_entry_id: reply1, discarded_text: "Move to cancel and discard." });
      expect(live.head()).toBe(reply1);
    } finally {
      await live.close();
    }
  });

  it("returns the resolved preceding head when rewinding to a Move (even across trailing metadata) and preserves Focus/Linger across Move edit", async () => {
    const story = hogwartsWorldStoryFile({ title: "Rewind Metadata", place: "The Great Hall", at: "Day 5 18:00", who: ["Hermione Granger"] });
    const played = playable(story);
    await played.play("First move.");
    const reply1 = played.head();

    // Add metadata (Linger + Reply Length) between Reply 1 and Move 2, then play Move 2.
    played.engine.setLinger(played.storyId, reply1, true, "t-linger");
    played.engine.setReplyLength(played.storyId, "short", played.head(), "t-len");
    await played.play("Second move.");
    const move2 = played.view().exchanges.at(-1)!.move!.entry_id;

    // Rewinding to Move 2 must resolve past metadata to Reply 1 AND return Reply 1 as head_entry_id (not move2!).
    const rewound = played.engine.rewind(played.storyId, move2, played.head(), "t-rewind-move");
    expect(rewound.head_entry_id).toBe(reply1);
    expect(played.head()).toBe(reply1);

    // Editing a Move after setting Linger must preserve Linger on the new Path head.
    await played.play("Third move.");
    const move3 = played.view().exchanges.at(-1)!.move!.entry_id;
    played.engine.setLinger(played.storyId, played.head(), true, "t-linger-2");
    played.engine.edit(played.storyId, move3, "Third move edited.", played.head(), "t-edit-move3");
    await played.engine.settled(played.storyId);
    expect(played.state().scene?.linger).toBe(true);
  });
});
