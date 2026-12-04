import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import {
  SYSTEM_PROMPT_DYNAMIC_BOUNDARY, createSdkMcpServer, query, startup, tool,
  type HookCallback, type ModelInfo, type Options, type SDKMessage, type WarmQuery
} from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import type { OfferedModel } from "./catalog.js";
import { NO_LOOKUPS_LEFT, NO_TOOLS, webLookup, type ModelRequest, type ModelRunner, type ModelUsage, type ToolSpec, type Tools } from "./model-call.js";
import { splitStorySystem } from "./opencode-wire.js";

const MAX_WARM = 4;
const MAX_CHECKPOINTS = 128;
const WEB = ["WebSearch", "WebFetch"];
const STORY = "story";
const ONE_SHOT_CUE = /\n\n<(day_view_task|scene_that_matters|writers_room_briefs|now|scene_now|scene_controls|director_guidance|reply_length|mentioned|director_note|direction|revision|sent_back|draft_to_rephrase)>[\s\S]*?<\/\1>\s*$/;
const SCENE_STATE_BLOCK = /\s*<scene_state\b[^>]*>[\s\S]*?(?:<\/scene_state>|$)/gi;

export interface Calling { tools: Tools; }
export interface ClaudeSessionOptions { persist?: boolean; resume?: string; resumeSessionAt?: string; forkSession?: boolean; }
export interface ClaudeSdk { startup: typeof startup; query: typeof query; }
interface Warm { handle: Promise<WarmQuery>; calling: Calling; }
interface Checkpoint { sessionId: string; uuid: string; }
type Turn = { role: "user" | "assistant"; text: string };

/**
 * Claude, through the official unmodified Claude Agent SDK (docs/adr/0005): replaces Claude Code's system prompt
 * with Open Fantasia's prompt split at `\n</people>` across `SYSTEM_PROMPT_DYNAMIC_BOUNDARY` for cross-session KV
 * caching, isolates MCP/plugins via `strictMcpConfig: true`, resumes/forks persistent multi-turn sessions for Scene
 * and Writers' Room KV caching, and uses the local signed-in `claude` CLI when no keychain token is stored.
 */
export class ClaudeRunner implements ModelRunner {
  readonly canLookUp = { story: true, web: true };
  private readonly warm = new Map<string, Warm>();
  private readonly checkpoints = new Map<string, Checkpoint>();
  private readonly sessionTips = new Map<string, string>();
  private readonly workdir: string;

  constructor(home: string, private readonly token: () => string | null, private readonly sdk: ClaudeSdk = { startup, query }) {
    this.workdir = join(home, "claude-workdir");
    mkdirSync(this.workdir, { recursive: true });
  }

  async run(
    request: ModelRequest,
    onText: (delta: string) => void,
    signal: AbortSignal,
    tools: Tools = NO_TOOLS,
    onUsage?: (usage: ModelUsage) => void,
    onWire?: (body: unknown) => void
  ): Promise<string> {
    const turns = request.conversation?.length ? request.conversation : null;
    const scopeKey = JSON.stringify([request.model.model, request.model.effort ?? null, request.system, request.schema ?? null, request.turns ?? 1, tools.story.map(spec => spec.name), tools.web]);
    if (!turns) return (await this.execute(request, request.prompt, scopeKey, { persist: false }, tools, onText, signal, onUsage, onWire)).answer;

    const lastTurn = turns.at(-1);
    const prefixKey = turns.length > 1 ? checkpointKey(scopeKey, turns.slice(0, -1)) : null;
    const matched = prefixKey ? this.checkpoints.get(prefixKey) ?? null : null;
    if (matched && lastTurn) {
      const isTip = this.sessionTips.get(matched.sessionId) === matched.uuid;
      const session: ClaudeSessionOptions = isTip
        ? { persist: true, resume: matched.sessionId }
        : { persist: true, resume: matched.sessionId, resumeSessionAt: matched.uuid, forkSession: true };
      let emitted = false;
      try {
        const outcome = await this.execute(request, lastTurn.text, scopeKey, session, tools, delta => { emitted = true; onText(delta); }, signal, onUsage, onWire);
        this.remember(scopeKey, turns, outcome);
        return outcome.answer;
      } catch (error) {
        if (emitted || signal.aborted) throw error;
        if (prefixKey) this.checkpoints.delete(prefixKey);
      }
    }

    const outcome = await this.execute(request, formatColdConversation(turns), scopeKey, { persist: true }, tools, onText, signal, onUsage, onWire);
    this.remember(scopeKey, turns, outcome);
    return outcome.answer;
  }

  async listModels(): Promise<OfferedModel[]> {
    const listing = this.sdk.query({
      prompt: never(),
      options: { cwd: this.workdir, settingSources: [], strictMcpConfig: true, persistSession: false, tools: [], env: this.environment() }
    });
    try {
      return claudeModels(await listing.supportedModels());
    } finally {
      listing.close();
    }
  }

  close(): void {
    for (const warm of this.warm.values()) void warm.handle.then(handle => handle.close(), () => {});
    this.warm.clear();
  }

  private async execute(
    request: ModelRequest,
    prompt: string,
    scopeKey: string,
    session: ClaudeSessionOptions,
    tools: Tools,
    onText: (delta: string) => void,
    signal: AbortSignal,
    onUsage?: (usage: ModelUsage) => void,
    onWire?: (body: unknown) => void
  ): Promise<{ answer: string; sessionId: string | null; lastUuid: string | null }> {
    const env = this.environment();
    const systemPrompt = claudeSystemPrompt(request.system);
    onWire?.({
      provider: "claude-agent-sdk",
      model: request.model.model,
      effort: request.model.effort ?? null,
      mode: session.resume ? (session.forkSession ? "fork" : "resume") : (session.persist ? "new-session" : "stateless"),
      resume: session.resume ?? null,
      resumeSessionAt: session.resumeSessionAt ?? null,
      systemPrompt,
      prompt,
      tools: { story: tools.story.map(spec => spec.name), web: tools.web },
      schema: request.schema ?? null
    });

    const warmKey = `${session.persist ? "persist" : "ephemeral"}:${scopeKey}`;
    let stream: AsyncIterable<SDKMessage>;
    let closeHandle: () => void;
    if (session.resume) {
      const active = this.sdk.query({ prompt, options: claudeOptions(request, tools, { tools }, this.workdir, env, session) });
      stream = active;
      closeHandle = () => active.close();
    } else {
      const warm = this.take(warmKey) ?? this.start(request, tools, session, env);
      warm.calling.tools = tools;
      const handle = await warm.handle;
      stream = handle.query(prompt);
      closeHandle = () => handle.close();
    }

    const abort = () => closeHandle();
    signal.addEventListener("abort", abort, { once: true });
    let streamed = "";
    let result: string | null = null;
    let sessionId: string | null = session.forkSession ? null : (session.resume ?? null);
    let lastUuid: string | null = null;
    try {
      for await (const message of stream) {
        if ("session_id" in message && typeof message.session_id === "string" && message.session_id) sessionId = message.session_id;
        if (message.type === "assistant" && message.parent_tool_use_id === null && message.uuid) lastUuid = message.uuid;
        const delta = textDelta(message);
        if (delta) {
          streamed += delta;
          onText(delta);
        }
        if (message.type === "result") {
          const u = (message.usage ?? {}) as { input_tokens?: number; output_tokens?: number; cache_read_input_tokens?: number; cache_creation_input_tokens?: number };
          const cached = u.cache_read_input_tokens ?? 0;
          const input = (u.input_tokens ?? 0) + cached + (u.cache_creation_input_tokens ?? 0);
          const requests = "num_turns" in message && typeof message.num_turns === "number" ? message.num_turns : 1;
          onUsage?.({ input_tokens: input, cached_tokens: cached, output_tokens: u.output_tokens ?? 0, reasoning_tokens: 0, requests, totalCostUSD: message.total_cost_usd });
          if (message.subtype !== "success" || message.is_error) throw new Error(failureOf(message));
          result = request.schema ? JSON.stringify(message.structured_output ?? null) : message.result;
        }
      }
    } finally {
      signal.removeEventListener("abort", abort);
      closeHandle();
    }

    if (!session.resume) this.prewarm(warmKey, request, tools, session, env);
    return { answer: result ?? streamed, sessionId, lastUuid };
  }

  private remember(scopeKey: string, turns: Turn[], outcome: { answer: string; sessionId: string | null; lastUuid: string | null }): void {
    const lastTurn = turns.at(-1);
    if (!outcome.sessionId || !outcome.lastUuid || !lastTurn) return;
    const checkpoint: Checkpoint = { sessionId: outcome.sessionId, uuid: outcome.lastUuid };
    this.sessionTips.set(checkpoint.sessionId, checkpoint.uuid);
    this.storeCheckpoint(checkpointKey(scopeKey, [...turns, { role: "assistant", text: outcome.answer }]), checkpoint);
    const cleanLast = stripOneShotCues(lastTurn.text);
    const cleanAnswer = stripStateBlock(outcome.answer);
    if (cleanLast !== lastTurn.text || cleanAnswer !== outcome.answer) {
      this.storeCheckpoint(checkpointKey(scopeKey, [...turns.slice(0, -1), { role: "user", text: cleanLast }, { role: "assistant", text: cleanAnswer }]), checkpoint);
    }
  }

  private storeCheckpoint(key: string, checkpoint: Checkpoint): void {
    this.checkpoints.delete(key);
    this.checkpoints.set(key, checkpoint);
    while (this.checkpoints.size > MAX_CHECKPOINTS) this.checkpoints.delete(this.checkpoints.keys().next().value as string);
  }

  private take(key: string): Warm | null {
    const warm = this.warm.get(key) ?? null;
    this.warm.delete(key);
    return warm;
  }

  private prewarm(key: string, request: ModelRequest, tools: Tools, session: ClaudeSessionOptions, env: Record<string, string>): void {
    this.warm.set(key, this.start(request, tools, session, env));
    while (this.warm.size > MAX_WARM) void this.take(this.warm.keys().next().value as string)?.handle.then(handle => handle.close(), () => {});
  }

  private start(request: ModelRequest, tools: Tools, session: ClaudeSessionOptions, env: Record<string, string>): Warm {
    const calling: Calling = { tools: NO_TOOLS };
    return { handle: this.sdk.startup({ options: claudeOptions(request, tools, calling, this.workdir, env, session) }), calling };
  }

  private environment(): Record<string, string> { return claudeEnvironment(this.token()); }
}

/** Splits a Story system prompt at `\n</people>` across `SYSTEM_PROMPT_DYNAMIC_BOUNDARY` for cross-session caching. */
export function claudeSystemPrompt(system: string): string | string[] {
  const [bible, tail] = splitStorySystem(system);
  return bible !== undefined && tail !== undefined ? [bible, SYSTEM_PROMPT_DYNAMIC_BOUNDARY, tail] : system;
}

/** Clean CLI env: omits `ANTHROPIC_API_KEY`, disables auto-memory/CLAUDE.md, and uses local sign-in when token is null. */
export function claudeEnvironment(token: string | null, base: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const env: Record<string, string> = {
    PATH: base.PATH ?? "/usr/bin:/bin",
    HOME: base.HOME ?? "",
    CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
    CLAUDE_CODE_DISABLE_CLAUDE_MDS: "1"
  };
  if (base.USER) env.USER = base.USER;
  if (base.TMPDIR) env.TMPDIR = base.TMPDIR;
  const trimmed = token?.trim();
  if (trimmed) env.CLAUDE_CODE_OAUTH_TOKEN = trimmed;
  return env;
}

/** Cold multi-turn prompt keeping `turns[0].text` verbatim at byte 0 so Turn 1 and Turn 2 share the standing prefix. */
export function formatColdConversation(turns: readonly Turn[]): string {
  const first = turns[0];
  const last = turns.at(-1);
  if (!first || !last || turns.length <= 1) return first?.text ?? "";
  const parts = [first.text];
  for (const turn of turns.slice(1, -1)) {
    const tag = turn.role === "assistant" ? "prior_reply" : "prior_move";
    parts.push(`<${tag}>\n${turn.text}\n</${tag}>`);
  }
  parts.push(last.text);
  return parts.join("\n\n");
}

export function stripOneShotCues(text: string): string {
  let out = text.trim();
  for (;;) {
    const next = out.replace(ONE_SHOT_CUE, "").trim();
    if (next === out) return out;
    out = next;
  }
}

export function stripStateBlock(text: string): string {
  return text.replace(SCENE_STATE_BLOCK, "").trim();
}

function checkpointKey(scopeKey: string, turns: readonly Turn[]): string {
  return createHash("sha256").update(scopeKey).update("\0").update(JSON.stringify(turns)).digest("hex");
}

export function claudeOptions(
  request: ModelRequest,
  tools: Tools,
  calling: Calling,
  cwd: string,
  env: Record<string, string>,
  session: ClaudeSessionOptions = {}
): Options {
  const options: Options = {
    model: request.model.model,
    systemPrompt: claudeSystemPrompt(request.system),
    tools: tools.web ? [...WEB] : [],
    maxTurns: (request.turns ?? 1) + (request.schema ? 2 : 0),
    persistSession: Boolean(session.persist),
    strictMcpConfig: true,
    settingSources: [],
    includePartialMessages: true,
    cwd,
    env
  };
  if (session.resume) options.resume = session.resume;
  if (session.resumeSessionAt) options.resumeSessionAt = session.resumeSessionAt;
  if (session.forkSession) options.forkSession = true;
  if (tools.story.length) options.mcpServers = { [STORY]: storyServer(tools.story, calling) };
  if (tools.story.length || tools.web) {
    options.allowedTools = [...(tools.web ? WEB : []), ...tools.story.map(spec => `mcp__${STORY}__${spec.name}`)];
    if (tools.web) options.hooks = { PreToolUse: [{ matcher: WEB.join("|"), hooks: [webCounted(calling)] }] };
  }
  if (request.schema) options.outputFormat = { type: "json_schema", schema: request.schema };
  if (request.model.effort) options.effort = request.model.effort as NonNullable<Options["effort"]>;
  return options;
}

function storyServer(specs: ToolSpec[], calling: Calling) {
  return createSdkMcpServer({ name: STORY, alwaysLoad: true, tools: storyToolsFor(specs, calling) });
}
export function storyToolsFor(specs: ToolSpec[], calling: Calling) {
  return specs.map(spec => tool(spec.name, spec.description, shape(spec), async args => ({ content: [{ type: "text" as const, text: calling.tools.use(spec.name, args) }] })));
}
function shape(spec: ToolSpec): Record<string, z.ZodType> {
  return Object.fromEntries(Object.entries(spec.params).map(([name, param]) => {
    const type = (param.type === "integer" ? z.number().int() : z.string()).describe(param.description);
    return [name, param.optional ? type.optional() : type];
  }));
}

function webCounted(calling: Calling): HookCallback {
  return async input => {
    if (input.hook_event_name !== "PreToolUse") return {};
    const asked = (input.tool_input ?? {}) as { query?: unknown; url?: unknown };
    const line = input.tool_name === "WebSearch" ? webLookup.searched(String(asked.query ?? "")) : webLookup.read(String(asked.url ?? ""));
    return calling.tools.ask(line)
      ? { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow" } }
      : { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: NO_LOOKUPS_LEFT } };
  };
}

function textDelta(message: SDKMessage): string | null {
  if (message.type !== "stream_event") return null;
  const event = message.event;
  return event.type === "content_block_delta" && event.delta.type === "text_delta" ? event.delta.text : null;
}

function failureOf(message: Extract<SDKMessage, { type: "result" }>): string {
  return message.subtype === "success" ? (message.result || "Claude reported an error") : `Claude stopped: ${message.subtype}`;
}

async function* never(): AsyncGenerator<never> {
  await new Promise(() => {});
}

export function claudeModels(infos: readonly ModelInfo[]): OfferedModel[] {
  const models = new Map<string, OfferedModel>();
  for (const info of infos) {
    if (info.value === "default") continue;
    const id = info.resolvedModel ?? info.value;
    const known = models.get(id);
    if (known) {
      if (!known.aliases.includes(info.value) && info.value !== id) known.aliases.push(info.value);
      continue;
    }
    models.set(id, { id, aliases: info.value === id ? [] : [info.value], name: info.displayName.replace(/^Claude\s+/, ""), efforts: info.supportsEffort ? [...(info.supportedEffortLevels ?? [])] : [], defaultEffort: null });
  }
  return [...models.values()];
}
