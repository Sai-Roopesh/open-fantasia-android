import { describe, expect, it } from "vitest";
import { composerCall } from "../../src/agents/composer.js";
import { rephraserCall } from "../../src/agents/rephraser.js";
import { outlineDue } from "../../src/agents/outline.js";
import { besideOf } from "../../src/store/beside.js";
import { sceneEntries } from "../../src/store/scene-entries.js";
import type { DirectorChatView } from "../../src/protocol/generated/link.js";
import { served } from "../link/served.js";
import { playable } from "../support/play.js";
import { hogwartsWorldStoryFile } from "../support/story-files.js";

describe("Writers' Room — Talk to the Director (ADR 0027)", () => {
  it("preserves append-only KV-cache prefixes across multi-turn Director chat + proposal and shares Layer 1 Story Bible with Actor", async () => {
    const story = hogwartsWorldStoryFile({ title: "Evening Talk", place: "The Great Hall", at: "Day 5 18:00", who: ["Hermione Granger"] });
    const played = playable(story);
    await played.play("I sit down across from Hermione.");
    const anchor = played.head();

    const after1 = await played.engine.sendDirectorMessage(played.storyId, "Let's bring Draconia's debt back into focus next scene.", false, "t-dc-1");
    expect(after1.session_id).toBeTruthy();
    expect(after1.scene_open).toBe(true);
    expect(after1.stale).toBe(false);
    expect(after1.messages.map(m => m.role)).toEqual(["user", "assistant"]);
    const req1 = played.models.directorChat.requests[0]!;

    const after2 = await played.engine.sendDirectorMessage(played.storyId, "Also don't forget Hermione overheard the third-floor corridor clue.", false, "t-dc-2");
    expect(after2.session_id).toBe(after1.session_id);
    expect(after2.messages.map(m => m.role)).toEqual(["user", "assistant", "user", "assistant"]);
    const req2 = played.models.directorChat.requests[1]!;

    // Multi-turn chat: identical system, frozen Turn 0 standing snapshot, strictly alternating append-only turns.
    expect(req2.system).toBe(req1.system);
    expect(req2.conversation!.length).toBe(3);
    expect(req2.conversation![0]).toEqual(req1.conversation![0]);
    expect(req2.conversation!.map(t => t.role)).toEqual(["user", "assistant", "user"]);
    expect(req1.tools).toEqual({ story: { storyId: played.storyId, head: anchor }, web: false });

    // Shares exact Story Bible prefix (<story><world><people>) with Actor.
    const { state, entries } = sceneEntries(played.mac, anchor);
    const actor = composerCall({ state, scene: entries, move: "I look up.", choice: null, beside: besideOf(played.mac, played.storyId, anchor), path: played.mac.tree.pathTo(anchor) });
    const storyEnd = actor.system.indexOf("</people>");
    expect(storyEnd).toBeGreaterThan(0);
    expect(req1.system.slice(0, storyEnd + "</people>".length)).toBe(actor.system.slice(0, storyEnd + "</people>".length));

    // Propose appends ONE structured synthesis turn onto the exact same cached conversation.
    const proposed = await played.engine.proposeDirectorBrief(played.storyId, after2.session_id!, "t-dc-prop");
    expect(proposed.proposal).toMatchObject({
      summary: expect.any(String),
      keep_in_mind: expect.any(Array),
      this_scene: expect.any(String)
    });
    const reqProp = played.models.directorChat.requests[2]!;
    expect(reqProp.system).toBe(req2.system);
    expect(reqProp.conversation!.slice(0, 3)).toEqual(req2.conversation);
    expect(reqProp.conversation!.map(t => t.role)).toEqual(["user", "assistant", "user", "assistant", "user"]);
    expect(reqProp.tools).toBeUndefined();
  });

  it("commits mid-Scene with scope='future' with 0 extra LLM calls, 0% Actor/Rephraser cache loss, and integrates at Scene end without redundant re-plans", async () => {
    const story = hogwartsWorldStoryFile({ title: "Supper", place: "The Great Hall", at: "Day 5 18:00", who: ["Hermione Granger"] });
    const played = playable(story);
    await played.play("I sit down beside Hermione.");
    const beforeCommitHead = played.head();

    // Capture Actor + Rephraser Turn 0 before commit.
    const snap = (headId: string, move: string) => {
      const { state, entries } = sceneEntries(played.mac, headId);
      const ask = { state, scene: entries, move, choice: null, beside: besideOf(played.mac, played.storyId, headId), path: played.mac.tree.pathTo(headId) };
      return { actor: composerCall(ask), rephraser: rephraserCall(ask, "She sets her quill down.") };
    };
    const before = snap(beforeCommitHead, "I ask about the essay.");

    const chatted = await played.engine.sendDirectorMessage(played.storyId, "Steer the next scene toward Draconia calling in her debt.", false, "t-msg");
    const callsBeforeCommit = played.models.requests.length;
    const committed = await played.engine.commitDirectorChat(played.storyId, {
      session_id: chatted.session_id!,
      after: played.head(),
      summary: "Bring Draconia's debt to a head in the next Stretch.",
      keep_in_mind: ["Draconia owes him for the corridor warning."],
      this_scene: null,
      scope: "future"
    }, "t-commit");

    // Zero LLM calls on mid-Scene commit!
    expect(played.models.requests.length).toBe(callsBeforeCommit);
    expect(played.state().pendingBriefs).toHaveLength(1);

    // Actor & Rephraser Layer 1 + Turn 0 + final turn are 100% BYTE-IDENTICAL!
    const after = snap(committed.head_entry_id, "I ask about the essay.");
    expect(after.actor.system).toBe(before.actor.system);
    expect(after.actor.conversation).toEqual(before.actor.conversation);
    expect(after.rephraser.system).toBe(before.rephraser.system);
    expect(after.rephraser.conversation).toEqual(before.rephraser.conversation);

    // End Scene: Director automatically runs a deep steered pass with <writers_room_briefs> and clears pendingBriefs!
    played.engine.endScene(played.storyId, played.head(), "t-end");
    await played.engine.ended(played.storyId);
    const outlinePrompt = played.models.outline.requests.at(-1)!.prompt;
    expect(outlinePrompt).toContain("<writers_room_briefs>");
    expect(outlinePrompt).toContain("Bring Draconia's debt to a head in the next Stretch.");
    expect(outlinePrompt).toContain("Draconia owes him for the corridor warning.");
    expect(played.state().pendingBriefs).toEqual([]);
  });

  it("commits mid-Scene with scope='this_scene_and_future' emitting one-shot <director_guidance> on the final turn without mutating Turn 0", async () => {
    const story = hogwartsWorldStoryFile({ title: "Supper", place: "The Great Hall", at: "Day 5 18:00", who: ["Hermione Granger"] });
    const played = playable(story);
    await played.play("I sit down beside Hermione.");
    const beforeHead = played.head();
    const { state: s0, entries: e0 } = sceneEntries(played.mac, beforeHead);
    const ask0 = { state: s0, scene: e0, move: "I pass the pitcher.", choice: null, beside: besideOf(played.mac, played.storyId, beforeHead), path: played.mac.tree.pathTo(beforeHead) };
    const actorBefore = composerCall(ask0);
    const rephraserBefore = rephraserCall(ask0, "She pours a cup.");

    const chatted = await played.engine.sendDirectorMessage(played.storyId, "Let Hermione subtly test whether I'm hiding something right now.", false, "t-msg");
    await played.engine.commitDirectorChat(played.storyId, {
      session_id: chatted.session_id!,
      after: played.head(),
      summary: "Hermione suspects Roopesh is hiding something about Draconia.",
      keep_in_mind: ["She noticed his sleeve was torn earlier."],
      this_scene: "Have Hermione ask one sharp indirect question about where he was before supper.",
      scope: "this_scene_and_future"
    }, "t-commit");

    // Next Move: system and Turn 0..2N-1 are 100% byte-identical; final turn carries <director_guidance>.
    const head1 = played.head();
    const { state: s1, entries: e1 } = sceneEntries(played.mac, head1);
    const ask1 = { state: s1, scene: e1, move: "I pass the pitcher.", choice: null, beside: besideOf(played.mac, played.storyId, head1), path: played.mac.tree.pathTo(head1) };
    const actor1 = composerCall(ask1);
    const rephraser1 = rephraserCall(ask1, "She pours a cup.");

    expect(actor1.system).toBe(actorBefore.system);
    expect(actor1.conversation[0]!.text).toBe(actorBefore.conversation[0]!.text);
    expect(actor1.conversation.at(-1)!.text).toContain("<director_guidance>");
    expect(actor1.conversation.at(-1)!.text).toContain("Have Hermione ask one sharp indirect question");
    expect(rephraser1.system).toBe(rephraserBefore.system);
    expect(rephraser1.conversation[0]!.text).toBe(rephraserBefore.conversation[0]!.text);
    expect(rephraser1.conversation.at(-1)!.text).toContain("<director_guidance>");

    // Play that Move, then check Turn N+2: <director_guidance> is NOT repeated (back to bare Move turn!).
    await played.play("I pass the pitcher.");
    const head2 = played.head();
    const { state: s2, entries: e2 } = sceneEntries(played.mac, head2);
    const actor2 = composerCall({ state: s2, scene: e2, move: "I drink my tea.", choice: null, beside: besideOf(played.mac, played.storyId, head2), path: played.mac.tree.pathTo(head2) });
    expect(actor2.conversation[0]!.text).toBe(actorBefore.conversation[0]!.text);
    expect(actor2.conversation.at(-1)!.text).toBe("I drink my tea.");
  });

  it("commits at the Day View by immediately refreshing Outline, Stretch, and Day View offers, with no redundant deep re-plan after the next Scene", async () => {
    const story = hogwartsWorldStoryFile({ title: "After curfew", place: "The Gryffindor common room", at: "Day 3 22:40", who: ["Hermione Granger"] });
    const customPlan = {
      days: 4, toward: "confronting Draconia in the Owlery", landmark: null, phase: "build",
      scenes: [{
        id: "S1", date: "1991-09-07", time: "14:00", place: "The Owlery", who: ["Draconia Malfoy"],
        serves: { turn: "T1", lives: ["Draconia Malfoy"] },
        for: "Draconia confronts him at the Owlery.", offer: "Draconia is waiting up in the Owlery.",
        headline: "The Owlery: Draconia waits", lead: "Draconia Malfoy", engagement: null, quiet: false
      }],
      new: [], leads: [{ who: "Draconia Malfoy", move: "Waits at the Owlery.", scene: "S1" }, { who: "Hermione Granger", move: "Watches the corridor.", scene: null }],
      arcs: [], roadmap: [], premise: "The debt surfaces."
    };
    const played = playable(story);
    await played.play("I say goodnight and head up.");
    played.engine.endScene(played.storyId, played.head(), "t-end-1");
    await played.engine.ended(played.storyId);
    const oldPickPlace = played.view().day_view!.happenings.find(h => h.pick)?.place;
    expect(oldPickPlace).not.toBe("The Owlery");

    const chatted = await played.engine.sendDirectorMessage(played.storyId, "Make the next pick a confrontation with Draconia in the Owlery.", false, "t-dc");
    expect(chatted.scene_open).toBe(false);

    // Queue custom Stretch plan for the Day View commit.
    played.models.director.then({ answer: JSON.stringify(customPlan) });
    await played.engine.commitDirectorChat(played.storyId, {
      session_id: chatted.session_id!,
      after: played.head(),
      summary: "Next pick is Draconia waiting in the Owlery.",
      keep_in_mind: ["Keep the corridor secret unresolved."],
      this_scene: null,
      scope: "future"
    }, "t-commit-day");

    // Day View pick refreshed immediately and pendingBriefs cleared!
    expect(played.state().pendingBriefs).toEqual([]);
    expect(played.view().day_view!.happenings[0]).toMatchObject({ pick: true, place: "The Owlery" });

    // Open and close Scene 2: outlineDue should be a cheap "focused" pass, NOT a redundant "deep" steered pass.
    played.engine.choose(played.storyId, { after: played.head(), kind: "story", gap: null }, "t-choose");
    await played.engine.settled(played.storyId);
    played.engine.endScene(played.storyId, played.head(), "t-end-2");
    // Check outlineDue right at scene_closed before director runs (or inspect outline request facts).
    await played.engine.ended(played.storyId);
    const scene2OutlineReq = played.models.outline.requests.at(-1)!;
    expect((scene2OutlineReq.facts as { why?: string }).why).toBe("focused");
    expect(outlineDue(played.state(), besideOf(played.mac, played.storyId, played.head()))).toBeNull();
  });

  it("isolates draft sessions across Paths, reverts committed briefs on Rewind, handles Discard cleanly, and flags stale sessions", async () => {
    const story = hogwartsWorldStoryFile({ title: "Corridor", place: "The Great Hall", at: "Day 5 18:00", who: ["Hermione Granger"] });
    const played = playable(story);
    await played.play("I walk in.");
    const reply1 = played.head();

    // Start brainstorm on Path A and discard: 0 entries written to Path.
    const entriesBefore = played.mac.tree.pathTo(played.head()).length;
    const s1 = await played.engine.sendDirectorMessage(played.storyId, "What if Snape interrupts?", false, "t-1");
    const discarded = played.engine.discardDirectorChat(played.storyId, s1.session_id!, "t-disc");
    expect(discarded.session_id).toBeNull();
    expect(discarded.messages).toEqual([]);
    expect(played.mac.tree.pathTo(played.head()).length).toBe(entriesBefore);

    // Start new brainstorm on Path A, then play a Move -> session reports stale = true.
    const s2 = await played.engine.sendDirectorMessage(played.storyId, "Keep the tension quiet.", false, "t-2");
    await played.play("I pour tea.");
    const staleView = played.engine.directorChatView(played.storyId, "t-stale");
    expect(staleView.session_id).toBe(s2.session_id);
    expect(staleView.stale).toBe(true);

    // Branch to Path B: Path A's draft session is invisible on Path B!
    const pathAId = played.mac.tree.currentPath(played.storyId)!.id;
    played.engine.tryAnotherWay(played.storyId, reply1, played.head(), "t-branch");
    const pathBView = played.engine.directorChatView(played.storyId, "t-pathb");
    expect(pathBView.session_id).toBeNull();
    expect(pathBView.messages).toEqual([]);

    // Commit a brief on Path B, then Rewind to reply1 -> pendingBriefs and guidance revert cleanly on Path B!
    const sb = await played.engine.sendDirectorMessage(played.storyId, "Push Hermione to confront him.", false, "t-bmsg");
    await played.engine.commitDirectorChat(played.storyId, {
      session_id: sb.session_id!,
      after: played.head(),
      summary: "Hermione confronts him.",
      keep_in_mind: [],
      this_scene: "Have Hermione ask straight out.",
      scope: "this_scene_and_future"
    }, "t-bcommit");
    const committedHead = played.head();
    expect(played.state().pendingBriefs).toHaveLength(1);
    expect(played.state().scene?.guidance?.text).toBe("Have Hermione ask straight out.");

    played.engine.rewind(played.storyId, reply1, committedHead, "t-rewind");
    expect(played.state().pendingBriefs).toEqual([]);
    expect(played.state().scene?.guidance).toBeUndefined();
    // Original committed branch head still keeps it intact.
    expect(played.mac.states.at(committedHead).pendingBriefs).toHaveLength(1);

    // Switching back to Path A still shows Path A's own draft session untouched.
    played.engine.openPath(played.storyId, pathAId, "t-open-a");
    expect(played.engine.directorChatView(played.storyId, "t-back-a").session_id).toBe(s2.session_id);
  });

  it("exposes Writers' Room HTTP endpoints cleanly", async () => {
    const story = hogwartsWorldStoryFile({ title: "HTTP", place: "The Great Hall", at: "Day 5 18:00", who: ["Hermione Granger"] });
    const live = await served(playable(story));
    try {
      await live.play("I sit down.");

      const get0 = await live.call(`/stories/${live.storyId}/director-chat`);
      expect(get0.status).toBe(200);
      expect(await get0.json()).toMatchObject({ session_id: null, scene_open: true, messages: [] });

      const msgRes = await live.post<DirectorChatView>("director-chat/message", { text: "Let's slow the pacing." });
      expect(msgRes.status).toBe(200);
      expect(msgRes.body.messages).toHaveLength(2);

      const propRes = await live.post<DirectorChatView>("director-chat/propose", { session_id: msgRes.body.session_id });
      expect(propRes.status).toBe(200);
      expect(propRes.body.proposal?.summary).toBeTruthy();

      const commitRes = await live.post<{ head_entry_id: string }>("director-chat/commit", {
        session_id: msgRes.body.session_id,
        after: msgRes.body.head_entry_id,
        summary: propRes.body.proposal!.summary,
        keep_in_mind: propRes.body.proposal!.keep_in_mind,
        this_scene: propRes.body.proposal!.this_scene,
        scope: "future"
      });
      expect(commitRes.status).toBe(200);
      expect(live.state().pendingBriefs).toHaveLength(1);
    } finally {
      await live.close();
    }
  });

  it("allows committing a Writers' Room brief while a Day View Gap Move failed, then Retry runs Gap + Actor with the brief", async () => {
    const story = hogwartsWorldStoryFile({ title: "After curfew", place: "The Gryffindor common room", at: "Day 3 22:40", who: ["Hermione Granger"] });
    const played = playable(story);
    await played.play("I say goodnight and head up.");
    played.engine.endScene(played.storyId, played.head(), "t-end-1");
    await played.engine.ended(played.storyId);

    // Trigger a Day View choice whose Gap Weaver fails on both tries, leaving an unanswered Gap Move at head.
    played.models.weaver.then({ fail: "gap boom 1" }, { fail: "gap boom 2" });
    played.engine.choose(played.storyId, { after: played.head(), kind: "story", gap: null }, "t-choose-fail");
    await played.engine.settled(played.storyId);
    expect(played.engine.turnState(played.storyId).kind).toBe("failed");

    // Player opens Writers' Room and commits a brief BEFORE retrying the failed choice.
    const chatted = await played.engine.sendDirectorMessage(played.storyId, "Keep the ten-year history understated.", false, "t-dc-fail");
    await played.engine.commitDirectorChat(played.storyId, {
      session_id: chatted.session_id!,
      after: chatted.head_entry_id,
      summary: "Keep the ten-year history understated.",
      keep_in_mind: ["Don't rush reconciliation."],
      this_scene: null,
      scope: "future"
    }, "t-commit-waiting");

    // Brief is saved on the Path without busting waiting/failed state or prematurely re-planning Day View.
    expect(played.state().pendingBriefs).toHaveLength(1);
    expect(played.engine.turnState(played.storyId).kind).toBe("failed");
    expect(played.engine.turnState(played.storyId).reason).toContain("gap boom 2");

    // Retrying now weaves the Gap and opens the Scene with <writers_room_briefs> delivered to the Actor.
    const weavesBefore = played.models.weaver.requests.length;
    played.engine.retry(played.storyId, "t-retry");
    await played.engine.settled(played.storyId);
    expect(played.engine.turnState(played.storyId).kind).toBe("idle");
    expect(played.models.weaver.requests.length).toBeGreaterThan(weavesBefore);
    const actorPrompt = played.models.actor.requests.at(-1)!.prompt;
    expect(actorPrompt).toContain("<writers_room_briefs>");
    expect(actorPrompt).toContain("Keep the ten-year history understated.");
  });

  it("preserves a committed Writers' Room brief when discarding a failed unanswered Move", async () => {
    const story = hogwartsWorldStoryFile({ title: "After curfew", place: "The Gryffindor common room", at: "Day 3 22:40", who: ["Hermione Granger"] });
    const played = playable(story);
    await played.play("I say goodnight and head up.");
    played.engine.endScene(played.storyId, played.head(), "t-end-1");
    await played.engine.ended(played.storyId);

    played.models.weaver.then({ fail: "gap boom 1" }, { fail: "gap boom 2" });
    played.engine.choose(played.storyId, { after: played.head(), kind: "story", gap: null }, "t-choose-fail");
    await played.engine.settled(played.storyId);

    const chatted = await played.engine.sendDirectorMessage(played.storyId, "Shift focus to the library.", false, "t-dc-disc");
    const committed = await played.engine.commitDirectorChat(played.storyId, {
      session_id: chatted.session_id!,
      after: chatted.head_entry_id,
      summary: "Shift focus to the library.",
      keep_in_mind: ["Keep Draconia guarded."],
      this_scene: null,
      scope: "future"
    }, "t-commit-before-discard");

    const discarded = played.engine.discardMove(played.storyId, committed.head_entry_id, "t-discard-move");
    expect(discarded.discarded_text).toBeTruthy();
    expect(played.engine.turnState(played.storyId).kind).toBe("idle");
    expect(played.view().day_view).not.toBeNull();
    expect(played.state().pendingBriefs).toHaveLength(1);
    expect(played.state().pendingBriefs[0]!.summary).toBe("Shift focus to the library.");
  });

  it("preserves a committed Writers' Room brief across Edit & Resend of a failed Move and across Redo of a Reply", async () => {
    const story = hogwartsWorldStoryFile({ title: "After curfew", place: "The Gryffindor common room", at: "Day 3 22:40", who: ["Hermione Granger"] });
    const played = playable(story);
    await played.play("I say goodnight and head up.");
    played.engine.endScene(played.storyId, played.head(), "t-end-1");
    await played.engine.ended(played.storyId);

    // Failed Day View Move -> commit Writers' Room brief -> Edit & Resend -> brief must survive!
    played.models.weaver.then({ fail: "gap boom 1" }, { fail: "gap boom 2" });
    played.engine.choose(played.storyId, { after: played.head(), kind: "story", gap: null }, "t-choose-fail");
    await played.engine.settled(played.storyId);
    const failedMoveId = played.head();

    const chatted = await played.engine.sendDirectorMessage(played.storyId, "Keep the contrast sharp.", false, "t-dc-edit");
    const committed = await played.engine.commitDirectorChat(played.storyId, {
      session_id: chatted.session_id!,
      after: chatted.head_entry_id,
      summary: "Keep the contrast sharp.",
      keep_in_mind: ["Don't soften the history."],
      this_scene: null,
      scope: "future"
    }, "t-commit-before-edit");

    played.engine.edit(played.storyId, failedMoveId, "I head out the next evening instead.", committed.head_entry_id, "t-edit-move");
    await played.engine.settled(played.storyId);
    expect(played.state().pendingBriefs).toHaveLength(1);
    expect(played.state().pendingBriefs[0]!.summary).toBe("Keep the contrast sharp.");

    // Commit another brief after a Reply, then Redo that Reply -> brief must survive Redo too!
    const chatted2 = await played.engine.sendDirectorMessage(played.storyId, "Hold the pause longer.", false, "t-dc-redo");
    const committed2 = await played.engine.commitDirectorChat(played.storyId, {
      session_id: chatted2.session_id!,
      after: chatted2.head_entry_id,
      summary: "Hold the pause longer.",
      keep_in_mind: [],
      this_scene: "Let her hesitate before answering.",
      scope: "this_scene_and_future"
    }, "t-commit-before-redo");

    played.engine.redo(played.storyId, committed2.head_entry_id, "slower pacing", false, "t-redo-after-brief");
    await played.engine.settled(played.storyId);
    expect(played.state().pendingBriefs.map(b => b.summary)).toContain("Hold the pause longer.");
  });

  it("keeps Day View Writers' Room commit atomic on Director failure and preserves prior session when fresh chat fails", async () => {
    const story = hogwartsWorldStoryFile({ title: "After curfew", place: "The Gryffindor common room", at: "Day 3 22:40", who: ["Hermione Granger"] });
    const played = playable(story);
    await played.play("I say goodnight.");
    played.engine.endScene(played.storyId, played.head(), "t-end-1");
    await played.engine.ended(played.storyId);
    const headBefore = played.head();

    const chatted = await played.engine.sendDirectorMessage(played.storyId, "Build tension around the library.", false, "t-dc-1");
    expect(chatted.messages).toHaveLength(2);

    // A failing fresh message must NOT destroy the existing open Writers' Room session.
    played.models.directorChat.then({ fail: "director down 1" }, { fail: "director down 2" });
    await expect(played.engine.sendDirectorMessage(played.storyId, "Start over", true, "t-dc-fresh-fail")).rejects.toThrow();
    const afterFreshFail = played.engine.directorChatView(played.storyId, "t-dc-view");
    expect(afterFreshFail.session_id).toBe(chatted.session_id);
    expect(afterFreshFail.messages).toHaveLength(2);

    // If Day View commit fails during Outline/Stretch generation, nothing is partially written to the Path and the session stays open.
    played.models.outline.then({ fail: "outline boom 1" }, { fail: "outline boom 2" });
    await expect(played.engine.commitDirectorChat(played.storyId, {
      session_id: chatted.session_id!,
      after: headBefore,
      summary: "Build tension around the library.",
      keep_in_mind: ["Keep Hermione suspicious."],
      this_scene: null,
      scope: "future"
    }, "t-commit-fail")).rejects.toThrow();

    expect(played.head()).toBe(headBefore);
    expect(played.state().pendingBriefs).toHaveLength(0);
    expect(played.engine.directorChatView(played.storyId, "t-dc-still-open").session_id).toBe(chatted.session_id);
  });
});
