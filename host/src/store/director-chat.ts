import { randomUUID } from "node:crypto";
import type { Mac } from "../mac.js";
import type { Db } from "./db.js";

/**
 * Off-Path draft storage for Writers' Room ("Talk to the Director") sessions (docs/adr/0027).
 * Brainstorm threads stay off the immutable `entries` tree until committed so discarded chats leave zero clutter,
 * and every session is strictly scoped to `(story_id, path_id)` so sibling Paths never cross-contaminate.
 */
const SCHEMA = `
CREATE TABLE IF NOT EXISTS director_sessions (
  id TEXT PRIMARY KEY,
  story_id TEXT NOT NULL REFERENCES stories(id) ON DELETE CASCADE,
  path_id TEXT NOT NULL REFERENCES paths(id) ON DELETE CASCADE,
  anchor_entry_id TEXT NOT NULL REFERENCES entries(id) ON DELETE CASCADE,
  status TEXT NOT NULL DEFAULT 'open',
  standing_snapshot TEXT NOT NULL,
  proposal_json TEXT,
  committed_entry_id TEXT REFERENCES entries(id),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS director_sessions_story_path ON director_sessions(story_id, path_id, status);

CREATE TABLE IF NOT EXISTS director_messages (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL REFERENCES director_sessions(id) ON DELETE CASCADE,
  role TEXT NOT NULL,
  text TEXT NOT NULL,
  call_id TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS director_messages_session ON director_messages(session_id, seq);
`;

export interface DirectorBriefDraft {
  summary: string;
  keepInMind: string[];
  thisScene: string | null;
}

export interface DirectorSession {
  id: string;
  storyId: string;
  pathId: string;
  anchorEntryId: string;
  status: "open" | "committed" | "discarded";
  standingSnapshot: string;
  proposal: DirectorBriefDraft | null;
  committedEntryId: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface DirectorChatMsg {
  seq: number;
  sessionId: string;
  role: "user" | "assistant";
  text: string;
  callId: string | null;
  createdAt: string;
}

type Store = Pick<Mac, "db">;
const made = new WeakSet<Db>();

function tables({ db }: Store): Db {
  if (!made.has(db)) {
    db.exec(SCHEMA);
    made.add(db);
  }
  return db;
}

interface SessionRow {
  id: string;
  storyId: string;
  pathId: string;
  anchorEntryId: string;
  status: "open" | "committed" | "discarded";
  standingSnapshot: string;
  proposalJson: string | null;
  committedEntryId: string | null;
  createdAt: string;
  updatedAt: string;
}

function toSession(row: SessionRow | undefined): DirectorSession | null {
  if (!row) return null;
  return {
    id: row.id,
    storyId: row.storyId,
    pathId: row.pathId,
    anchorEntryId: row.anchorEntryId,
    status: row.status,
    standingSnapshot: row.standingSnapshot,
    proposal: row.proposalJson ? JSON.parse(row.proposalJson) as DirectorBriefDraft : null,
    committedEntryId: row.committedEntryId,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt
  };
}

const SELECT_SESSION = `
  SELECT id, story_id AS storyId, path_id AS pathId, anchor_entry_id AS anchorEntryId,
         status, standing_snapshot AS standingSnapshot, proposal_json AS proposalJson,
         committed_entry_id AS committedEntryId, created_at AS createdAt, updated_at AS updatedAt
  FROM director_sessions
`;

/** The latest open Writers' Room session on [pathId], or null when none is open. */
export function openDirectorSession(store: Store, storyId: string, pathId: string): DirectorSession | null {
  const row = tables(store)
    .prepare(`${SELECT_SESSION} WHERE story_id = ? AND path_id = ? AND status = 'open' ORDER BY updated_at DESC LIMIT 1`)
    .get(storyId, pathId) as SessionRow | undefined;
  return toSession(row);
}

/** Loads a Writers' Room session by id, verified against [storyId]. */
export function directorSessionById(store: Store, storyId: string, sessionId: string): DirectorSession | null {
  const row = tables(store)
    .prepare(`${SELECT_SESSION} WHERE story_id = ? AND id = ?`)
    .get(storyId, sessionId) as SessionRow | undefined;
  return toSession(row);
}

/** Starts a new open Writers' Room session anchored at [anchorEntryId] with its frozen Turn 0 snapshot. */
export function createDirectorSession(
  store: Store,
  storyId: string,
  pathId: string,
  anchorEntryId: string,
  standingSnapshot: string,
  now: Date = new Date()
): DirectorSession {
  const db = tables(store);
  const id = `dc-${randomUUID()}`;
  const iso = now.toISOString();
  db.transaction(() => {
    // Discard any prior open draft on the same Path so each Path has at most one active Writers' Room thread.
    db.prepare("UPDATE director_sessions SET status = 'discarded', updated_at = ? WHERE story_id = ? AND path_id = ? AND status = 'open'")
      .run(iso, storyId, pathId);
    db.prepare(`
      INSERT INTO director_sessions (id, story_id, path_id, anchor_entry_id, status, standing_snapshot, proposal_json, committed_entry_id, created_at, updated_at)
      VALUES (?, ?, ?, ?, 'open', ?, NULL, NULL, ?, ?)
    `).run(id, storyId, pathId, anchorEntryId, standingSnapshot, iso, iso);
  })();
  return {
    id, storyId, pathId, anchorEntryId, status: "open", standingSnapshot,
    proposal: null, committedEntryId: null, createdAt: iso, updatedAt: iso
  };
}

/** Every message in [sessionId], oldest first. */
export function directorMessages(store: Store, sessionId: string): DirectorChatMsg[] {
  return tables(store)
    .prepare("SELECT seq, session_id AS sessionId, role, text, call_id AS callId, created_at AS createdAt FROM director_messages WHERE session_id = ? ORDER BY seq")
    .all(sessionId) as DirectorChatMsg[];
}

/** Appends a message to [sessionId] and invalidates any stale drafted proposal. */
export function appendDirectorMessage(
  store: Store,
  sessionId: string,
  role: "user" | "assistant",
  text: string,
  callId: string | null = null,
  now: Date = new Date()
): DirectorChatMsg {
  const db = tables(store);
  const iso = now.toISOString();
  const clean = text.trim();
  const info = db.transaction(() => {
    const res = db.prepare("INSERT INTO director_messages (session_id, role, text, call_id, created_at) VALUES (?, ?, ?, ?, ?)")
      .run(sessionId, role, clean, callId, iso);
    db.prepare("UPDATE director_sessions SET proposal_json = NULL, updated_at = ? WHERE id = ?").run(iso, sessionId);
    return res;
  })();
  return { seq: Number(info.lastInsertRowid), sessionId, role, text: clean, callId, createdAt: iso };
}

/** Stores a synthesized proposal preview on [sessionId]. */
export function saveDirectorProposal(store: Store, sessionId: string, proposal: DirectorBriefDraft, now: Date = new Date()): void {
  tables(store)
    .prepare("UPDATE director_sessions SET proposal_json = ?, updated_at = ? WHERE id = ?")
    .run(JSON.stringify(proposal), now.toISOString(), sessionId);
}

/** Marks [sessionId] committed to [entryId]. */
export function commitDirectorSession(store: Store, sessionId: string, entryId: string, now: Date = new Date()): void {
  tables(store)
    .prepare("UPDATE director_sessions SET status = 'committed', committed_entry_id = ?, updated_at = ? WHERE id = ?")
    .run(entryId, now.toISOString(), sessionId);
}

/** Discards [sessionId] without writing anything to the Story's Path. */
export function discardDirectorSession(store: Store, sessionId: string, now: Date = new Date()): void {
  tables(store)
    .prepare("UPDATE director_sessions SET status = 'discarded', updated_at = ? WHERE id = ?")
    .run(now.toISOString(), sessionId);
}
