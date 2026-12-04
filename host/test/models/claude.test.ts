import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SYSTEM_PROMPT_DYNAMIC_BOUNDARY, type HookCallback, type Options, type Query, type SDKMessage, type WarmQuery } from "@anthropic-ai/claude-agent-sdk";
import { describe, expect, it } from "vitest";
import {
  ClaudeRunner,
  claudeEnvironment,
  claudeOptions,
  claudeSystemPrompt,
  formatColdConversation,
  storyToolsFor,
  stripOneShotCues,
  stripStateBlock,
  type Calling,
  type ClaudeSdk
} from "../../src/models/claude.js";
import { Models, NO_LOOKUPS_LEFT, NO_TOOLS, type ModelRequest, type ModelRunner, type Tools } from "../../src/models/model-call.js";
import { ledger } from "../agents/ledger.js";

const request = (extra: Partial<ModelRequest> = {}): ModelRequest => ({
  agent: "writer",
  model: { provider: "claude", model: "claude-sonnet-5-5" },
  system: "You plan each Reply before it starts.",
  prompt: "Plan the Reply.",
  traceId: "trace-claude",
  storyId: null,
  ...extra
});

const asked = (tool: string, input: Record<string, unknown>) =>
  ({ hook_event_name: "PreToolUse", tool_name: tool, tool_input: input, tool_use_id: "use-1", session_id: "session", transcript_path: "", cwd: "" }) as unknown as Parameters<HookCallback>[0];

class AsTheSdk implements ModelRunner {
  readonly canLookUp = { story: true, web: true };
  readonly said: string[] = [];
  async run(sent: ModelRequest, _onText: (delta: string) => void, _signal: AbortSignal, tools: Tools = NO_TOOLS): Promise<string> {
    const calling: Calling = { tools };
    const options = claudeOptions(sent, tools, calling, "/tmp", {});
    const hook = options.hooks?.PreToolUse?.[0]?.hooks[0];
    const server = storyToolsFor(tools.story, calling);
    const search = server.find(item => item.name === "search_story")!;
    const result = await search.handler({ words: "dragon egg" }, {});
    this.said.push(result.content[0]!.type === "text" ? result.content[0]!.text : "");
    for (const query of ["Norwegian Ridgeback", "dragon eggs"]) {
      const decision = await hook!(asked("WebSearch", { query }), "use-1", { signal: new AbortController().signal });
      this.said.push(JSON.stringify(decision));
    }
    return JSON.stringify({ n: [2] });
  }
}

interface FakeCall {
  via: "startup" | "query";
  options: Options;
  prompt: string;
}

function fakeSdk(responses: { sessionId: string; uuid: string; text?: string; fail?: string; cached?: number }[]) {
  const calls: FakeCall[] = [];
  let next = 0;

  const streamFor = (via: "startup" | "query", options: Options, prompt: string): Query => {
    calls.push({ via, options, prompt });
    const plan = responses[next++];
    if (!plan) throw new Error(`Unexpected SDK call #${next}`);
    const gen = (async function* (): AsyncGenerator<SDKMessage> {
      if (plan.fail) throw new Error(plan.fail);
      const text = plan.text ?? "";
      yield { type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } }, parent_tool_use_id: null, uuid: plan.uuid, session_id: plan.sessionId } as unknown as SDKMessage;
      yield { type: "assistant", message: { content: [{ type: "text", text }] }, parent_tool_use_id: null, uuid: plan.uuid, session_id: plan.sessionId } as unknown as SDKMessage;
      yield {
        type: "result",
        subtype: "success",
        is_error: false,
        result: text,
        num_turns: 1,
        total_cost_usd: 0.01,
        usage: { input_tokens: 100, cache_read_input_tokens: plan.cached ?? 0, cache_creation_input_tokens: 500, output_tokens: 50 },
        uuid: plan.uuid,
        session_id: plan.sessionId
      } as unknown as SDKMessage;
    })();
    return Object.assign(gen, { close: () => {}, supportedModels: async () => [] }) as unknown as Query;
  };

  const sdk: ClaudeSdk = {
    startup: (async ({ options }: { options: Options }) => ({
      query: (prompt: string) => streamFor("startup", options, prompt),
      close: () => {}
    }) as unknown as WarmQuery) as unknown as ClaudeSdk["startup"],
    query: (({ prompt, options }: { prompt: string; options: Options }) => streamFor("query", options, prompt)) as unknown as ClaudeSdk["query"]
  };
  return { sdk, calls };
}

describe("Claude with tools, through the Agent SDK (docs/adr/0018)", () => {
  it("starts with no tools, strict MCP isolation, and the turns of an answer, for a call with nothing to look up", () => {
    const options = claudeOptions(request({ schema: { type: "object" } }), NO_TOOLS, { tools: NO_TOOLS }, "/tmp", {});
    expect(options).toMatchObject({ tools: [], maxTurns: 3, strictMcpConfig: true, settingSources: [], persistSession: false });
    expect(options.mcpServers).toBeUndefined();
    expect(options.allowedTools).toBeUndefined();
    expect(options.hooks).toBeUndefined();
    expect(claudeOptions(request({ agent: "actor" }), NO_TOOLS, { tools: NO_TOOLS }, "/tmp", {}).maxTurns).toBe(1);
  });

  it("splits layered Story system prompts at </people> across SYSTEM_PROMPT_DYNAMIC_BOUNDARY without any claude_code preset", () => {
    const layered = "<story>\n<world>Hogwarts</world>\n<people>Hermione</people>\n</people>\n\n<instructions>Write raw prose.</instructions>";
    expect(claudeSystemPrompt(layered)).toEqual([
      "<story>\n<world>Hogwarts</world>\n<people>Hermione</people>\n</people>",
      SYSTEM_PROMPT_DYNAMIC_BOUNDARY,
      "<instructions>Write raw prose.</instructions>"
    ]);
    expect(claudeSystemPrompt("Plain prompt.")).toBe("Plain prompt.");
    const options = claudeOptions(request({ system: layered }), NO_TOOLS, { tools: NO_TOOLS }, "/tmp", {});
    expect(Array.isArray(options.systemPrompt)).toBe(true);
    expect(options.systemPrompt).not.toMatchObject({ type: "preset" });
  });

  it("uses local Claude Code sign-in when no keychain token is stored, and strips ANTHROPIC_API_KEY", () => {
    const localEnv = claudeEnvironment(null, { PATH: "/usr/bin", HOME: "/Users/test", USER: "test", TMPDIR: "/tmp", ANTHROPIC_API_KEY: "sk-ant-api-should-strip" });
    expect(localEnv.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
    expect(localEnv.ANTHROPIC_API_KEY).toBeUndefined();
    expect(localEnv.HOME).toBe("/Users/test");
    expect(localEnv.CLAUDE_CODE_DISABLE_CLAUDE_MDS).toBe("1");

    const tokenEnv = claudeEnvironment("sk-ant-oat01-explicit", { PATH: "/usr/bin", HOME: "/Users/test" });
    expect(tokenEnv.CLAUDE_CODE_OAUTH_TOKEN).toBe("sk-ant-oat01-explicit");
  });

  it("keeps turns[0] verbatim at byte 0 when cold-formatting multi-turn history and normalizes cues/scene_state", () => {
    const cold = formatColdConversation([
      { role: "user", text: "<standing>Stable</standing>\n\nMove 1" },
      { role: "assistant", text: "Reply 1" },
      { role: "user", text: "Move 2" }
    ]);
    expect(cold.startsWith("<standing>Stable</standing>\n\nMove 1")).toBe(true);
    expect(cold).toContain("<prior_reply>\nReply 1\n</prior_reply>");
    expect(cold.endsWith("Move 2")).toBe(true);
    expect(stripOneShotCues("I step forward.\n\n<reply_length>Short</reply_length>\n\n<director_note>Sharper</director_note>")).toBe("I step forward.");
    expect(stripStateBlock("She turns.\n\n<scene_state>{\"place\":\"Hall\"}</scene_state>")).toBe("She turns.");
  });

  it("resumes linearly on consecutive multi-turn Scene Replies, forks on Redo/Rewind, and recovers from stale sessions", async () => {
    const home = mkdtempSync(join(tmpdir(), "fantasia-claude-"));
    try {
      const { sdk, calls } = fakeSdk([
        { sessionId: "sess-1", uuid: "u-1", text: "Reply 2.\n\n<scene_state>{\"place\":\"Hall\"}</scene_state>" },
        { sessionId: "sess-1", uuid: "u-2", text: "Reply 3.\n\n<scene_state>{\"place\":\"Hall\"}</scene_state>", cached: 9000 },
        { sessionId: "sess-fork", uuid: "u-2-redo", text: "Reply 3 redone.\n\n<scene_state>{\"place\":\"Hall\"}</scene_state>", cached: 9000 },
        { sessionId: "sess-fork", uuid: "u-stale", fail: "session not found" },
        { sessionId: "sess-fresh", uuid: "u-fresh", text: "Reply 4 recovered." }
      ]);
      const runner = new ClaudeRunner(home, () => null, sdk);
      const wires: Record<string, unknown>[] = [];
      const system = "<story>\n<people>Draco</people>\n</people>\n\n<instructions>Compose.</instructions>";

      // Turn 2 cold start (multi-turn conversation) -> persists session sess-1
      const r2 = await runner.run(request({
        agent: "actor",
        system,
        conversation: [
          { role: "user", text: "<standing>S</standing>\n\nMove 1" },
          { role: "assistant", text: "Reply 1." },
          { role: "user", text: "Move 2.\n\n<reply_length>Medium</reply_length>" }
        ]
      }), () => {}, new AbortController().signal, NO_TOOLS, undefined, w => wires.push(w as Record<string, unknown>));
      expect(r2).toContain("Reply 2.");
      expect(calls[0]!.options.persistSession).toBe(true);
      expect(calls[0]!.options.resume).toBeUndefined();
      expect(wires[0]!.mode).toBe("new-session");

      // Turn 3: lens replays Move 2 without <reply_length> and Reply 2 without <scene_state> -> resumes sess-1 linearly!
      const r3 = await runner.run(request({
        agent: "actor",
        system,
        conversation: [
          { role: "user", text: "<standing>S</standing>\n\nMove 1" },
          { role: "assistant", text: "Reply 1." },
          { role: "user", text: "Move 2." },
          { role: "assistant", text: "Reply 2." },
          { role: "user", text: "Move 3." }
        ]
      }), () => {}, new AbortController().signal, NO_TOOLS, undefined, w => wires.push(w as Record<string, unknown>));
      expect(r3).toContain("Reply 3.");
      expect(calls[1]!.via).toBe("query");
      expect(calls[1]!.options.resume).toBe("sess-1");
      expect(calls[1]!.options.forkSession).toBeUndefined();
      expect(calls[1]!.prompt).toBe("Move 3.");
      expect(wires[1]!.mode).toBe("resume");

      // Redo Turn 3: same prefix as Turn 3, but sess-1 tip is now u-2 -> forks at u-1!
      const r3Redo = await runner.run(request({
        agent: "actor",
        system,
        conversation: [
          { role: "user", text: "<standing>S</standing>\n\nMove 1" },
          { role: "assistant", text: "Reply 1." },
          { role: "user", text: "Move 2." },
          { role: "assistant", text: "Reply 2." },
          { role: "user", text: "Move 3.\n\n<direction>Redo direction: sharper</direction>" }
        ]
      }), () => {}, new AbortController().signal, NO_TOOLS, undefined, w => wires.push(w as Record<string, unknown>));
      expect(r3Redo).toContain("Reply 3 redone.");
      expect(calls[2]!.options.resume).toBe("sess-1");
      expect(calls[2]!.options.resumeSessionAt).toBe("u-1");
      expect(calls[2]!.options.forkSession).toBe(true);
      expect(calls[2]!.prompt).toBe("Move 3.\n\n<direction>Redo direction: sharper</direction>");
      expect(wires[2]!.mode).toBe("fork");

      // Turn 4 on the forked branch: first attempt fails with stale session -> recovers automatically in a fresh session!
      const r4 = await runner.run(request({
        agent: "actor",
        system,
        conversation: [
          { role: "user", text: "<standing>S</standing>\n\nMove 1" },
          { role: "assistant", text: "Reply 1." },
          { role: "user", text: "Move 2." },
          { role: "assistant", text: "Reply 2." },
          { role: "user", text: "Move 3." },
          { role: "assistant", text: "Reply 3 redone." },
          { role: "user", text: "Move 4." }
        ]
      }), () => {}, new AbortController().signal, NO_TOOLS);
      expect(r4).toBe("Reply 4 recovered.");
      expect(calls[3]!.options.resume).toBe("sess-fork");
      expect(calls[4]!.options.resume).toBeUndefined();
      expect(calls[4]!.prompt).toContain("<prior_reply>\nReply 3 redone.\n</prior_reply>");
      runner.close();
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("starts with the web's search and fetch and the Story's tools for a call that may use them, in its turns and two for the answer", () => {
    const tools: Tools = { ...NO_TOOLS, web: true, story: [{ name: "search_story", description: "Search the Story.", params: { words: { type: "string", description: "The words." } } }] };
    const options = claudeOptions(request({ schema: { type: "object" }, turns: 5 }), tools, { tools }, "/tmp", {});
    expect(options).toMatchObject({ tools: ["WebSearch", "WebFetch"], maxTurns: 7, allowedTools: ["WebSearch", "WebFetch", "mcp__story__search_story"] });
    expect(options.mcpServers?.story).toMatchObject({ type: "sdk", name: "story" });
    expect(options.hooks?.PreToolUse?.[0]?.matcher).toBe("WebSearch|WebFetch");
    const storyOnly = claudeOptions(request({ turns: 5 }), { ...tools, web: false }, { tools }, "/tmp", {});
    expect(storyOnly).toMatchObject({ tools: [], allowedTools: ["mcp__story__search_story"] });
    expect(storyOnly.hooks).toBeUndefined();
  });

  it("answers the Story's tools from the call that took the process, counts the web, and refuses it once the lookups are used up", async () => {
    const story = ledger();
    story.move("I ask Hermione what Hagrid is hiding.");
    story.reply("\"Hagrid has a dragon egg,\" Hermione whispers.");
    const claude = new AsTheSdk();
    const models = new Models(story.mac.db, { claude });
    const answer = await models.call(request({ schema: { type: "object" }, turns: 3, storyId: story.storyId, tools: { story: { storyId: story.storyId, head: story.head() }, web: true } }));
    expect(claude.said[0]).toContain("Scene 1, “After curfew”, a Reply: \"Hagrid has a dragon egg,\" Hermione whispers.");
    expect(JSON.parse(claude.said[1]!)).toEqual({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow" } });
    expect(JSON.parse(claude.said[2]!)).toEqual({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: NO_LOOKUPS_LEFT } });
    expect(answer.lookups).toEqual(["searched the Story for “dragon egg”: 1 passage", "searched the web for “Norwegian Ridgeback”"]);
    expect(models.lookedUp(answer.callId)).toEqual(answer.lookups);
  });
});
