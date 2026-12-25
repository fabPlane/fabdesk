/** SQLite (bun:sqlite, WAL) with versioned migrations and typed repositories. */
import { Database, type SQLQueryBindings } from "bun:sqlite";
import { randomBytes } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { RunRetention, type RunCapture } from "./run-retention";
import { FabQuoteRepo } from "./opensource/fab-quote-repo";
export { RUN_DUMP_RETENTION } from "./run-retention";
import {
  Job,
  Message,
  Run,
  Settings,
  Thread,
  type FinishItCommit,
  type FinishItMilestone,
  type FinishItMilestoneId,
  type FinishItSession,
  type FunnelEventRecord,
  type FinishItStatus,
  type JobStatus,
  type MessagePart,
  type ProjectSummary,
  type RuntimeMode,
} from "@fabdesk/protocol";
import type { RouteRunRecord } from "@fabdesk/tools";
import type { RouteResult } from "@fabdesk/protocol";

/**
 * Migrations are applied once each, in order, keyed by `version`. Never edit a migration that has
 * shipped: databases created by that build already have its schema, and a later migration that
 * re-adds the same thing fails at startup for every existing user (0.2.109 did exactly that with
 * `runs.log_path`, see version 7). `up` runs before `sql` for the checks a plain DDL string cannot express.
 */
export interface Migration {
  version: number;
  sql: string;
  up?: (db: Database) => void;
}

export const MIGRATIONS: Migration[] = [
  {
    version: 1,
    sql: `
      CREATE TABLE projects (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        slug TEXT NOT NULL UNIQUE,
        path TEXT NOT NULL UNIQUE,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE folders (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        parent_id TEXT REFERENCES folders(id) ON DELETE SET NULL,
        created_at TEXT NOT NULL
      );
      CREATE TABLE threads (
        id TEXT PRIMARY KEY,
        project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
        folder_id TEXT REFERENCES folders(id) ON DELETE SET NULL,
        title TEXT NOT NULL,
        pinned INTEGER NOT NULL DEFAULT 0,
        archived INTEGER NOT NULL DEFAULT 0,
        agent_id TEXT NOT NULL,
        model TEXT,
        parent_thread_id TEXT REFERENCES threads(id) ON DELETE SET NULL,
        branch_from_message_id TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX threads_updated ON threads(updated_at DESC);
      CREATE TABLE messages (
        id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
        role TEXT NOT NULL,
        content_md TEXT NOT NULL,
        parts_json TEXT NOT NULL DEFAULT '[]',
        run_id TEXT,
        created_at TEXT NOT NULL
      );
      CREATE INDEX messages_thread ON messages(thread_id, created_at);
      CREATE VIRTUAL TABLE messages_fts USING fts5(content_md, content='messages', content_rowid='rowid');
      CREATE TRIGGER messages_ai AFTER INSERT ON messages BEGIN
        INSERT INTO messages_fts(rowid, content_md) VALUES (new.rowid, new.content_md);
      END;
      CREATE TRIGGER messages_ad AFTER DELETE ON messages BEGIN
        INSERT INTO messages_fts(messages_fts, rowid, content_md) VALUES('delete', old.rowid, old.content_md);
      END;
      CREATE TRIGGER messages_au AFTER UPDATE ON messages BEGIN
        INSERT INTO messages_fts(messages_fts, rowid, content_md) VALUES('delete', old.rowid, old.content_md);
        INSERT INTO messages_fts(rowid, content_md) VALUES (new.rowid, new.content_md);
      END;
      CREATE TABLE runs (
        id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
        agent_id TEXT NOT NULL,
        agent_session_id TEXT,
        status TEXT NOT NULL,
        started_at TEXT NOT NULL,
        ended_at TEXT,
        exit_code INTEGER,
        cost_json TEXT
      );
      CREATE TABLE jobs (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        project_id TEXT,
        status TEXT NOT NULL,
        progress REAL,
        note TEXT,
        result_json TEXT,
        error TEXT,
        created_at TEXT NOT NULL,
        started_at TEXT,
        ended_at TEXT
      );
      CREATE TABLE route_runs (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        router TEXT NOT NULL,
        status TEXT NOT NULL,
        frames_path TEXT NOT NULL,
        result_json TEXT,
        error TEXT,
        started_at TEXT NOT NULL,
        ended_at TEXT
      );
      CREATE INDEX route_runs_project ON route_runs(project_id, started_at DESC);
      CREATE TABLE settings (
        key TEXT PRIMARY KEY,
        value_json TEXT NOT NULL
      );
    `,
  },
  {
    version: 2,
    sql: `
      CREATE TABLE devices (
        id TEXT PRIMARY KEY,
        label TEXT NOT NULL,
        platform TEXT NOT NULL,
        token_sha256 TEXT NOT NULL UNIQUE,
        created_at TEXT NOT NULL,
        last_seen_at TEXT,
        revoked_at TEXT
      );
      CREATE INDEX devices_token ON devices(token_sha256);
    `,
  },
  {
    // Push registration per paired device (docs/mobile-notifications.md §4.1). The Expo token is
    // stored in the clear: it is opaque, useless without our Expo project's credentials, and the
    // daemon needs it verbatim to send.
    version: 3,
    sql: `
      ALTER TABLE devices ADD COLUMN push_token TEXT;
      ALTER TABLE devices ADD COLUMN push_platform TEXT;
      ALTER TABLE devices ADD COLUMN push_prefs TEXT;
      ALTER TABLE devices ADD COLUMN push_registered_at INTEGER;
    `,
  },
  {
    // Supervised runtime mode per thread; queued user messages (sent when the live run ends).
    version: 4,
    sql: `
      ALTER TABLE threads ADD COLUMN runtime_mode TEXT NOT NULL DEFAULT 'full';
      ALTER TABLE messages ADD COLUMN status TEXT;
    `,
  },
  {
    // Which service a stored push token is for (`apns` | `fcm`).
    version: 5,
    sql: `
      ALTER TABLE devices ADD COLUMN push_token_kind TEXT;
    `,
  },
  {
    // The path a device last authenticated over (`direct` | `relay`), for `fabdesk-core devices`.
    version: 6,
    sql: `
      ALTER TABLE devices ADD COLUMN last_via TEXT;
    `,
  },
  {
    // Portable OpenTelemetry agent-run dumps and the path to their JSONL log.
    // `runs.log_path` shipped inside migration 1 up to 0.2.99 and was moved here afterwards, so a
    // database created by those builds already has the column; adding it again is the
    // "duplicate column name: log_path" crash loop that 0.2.109 through 0.2.112 hit on upgrade.
    version: 7,
    up: (db) => {
      if (!hasColumn(db, "runs", "log_path")) db.run("ALTER TABLE runs ADD COLUMN log_path TEXT");
    },
    sql: `
      CREATE TABLE run_dumps (
        run_id TEXT PRIMARY KEY,
        trace_id TEXT NOT NULL,
        thread_id TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        project_id TEXT,
        created_at TEXT NOT NULL,
        dump_json TEXT NOT NULL
      );
      CREATE INDEX run_dumps_created ON run_dumps(created_at DESC);
    `,
  },
  {
    // Durable asynchronous routing lifecycle. The legacy columns stay queryable by older clients;
    // record_json carries the revision-bound progress/candidate/application contract atomically.
    version: 8,
    sql: `
      ALTER TABLE route_runs ADD COLUMN record_json TEXT;
    `,
  },
  {
    // What the usage archive has already written to each destination, by content hash, so a
    // backfill skips unchanged conversations and run dumps instead of re-sending all history.
    version: 9,
    sql: `
      CREATE TABLE usage_archive_uploads (
        destination TEXT NOT NULL,
        record_id TEXT NOT NULL,
        sha256 TEXT NOT NULL,
        uploaded_at TEXT NOT NULL,
        PRIMARY KEY (destination, record_id)
      );
    `,
  },
  {
    version: 10,
    sql: `ALTER TABLE run_dumps ADD COLUMN archive_destinations_json TEXT NOT NULL DEFAULT '[]';`,
  },
  {
    version: 11,
    sql: `CREATE TABLE run_dump_history (
      run_id TEXT PRIMARY KEY, created_at TEXT NOT NULL, run_directory TEXT, file_path TEXT,
      destinations_json TEXT NOT NULL DEFAULT '[]'
    );
    CREATE TABLE run_backup_drops (
      run_id TEXT PRIMARY KEY, bytes INTEGER NOT NULL, reason TEXT NOT NULL, dropped_at TEXT NOT NULL
    );`,
  },
  {
    version: 12,
    // Immutable capture footprint, independent of SQLite payload eviction. NULL means legacy/unmeasured.
    sql: `ALTER TABLE run_dump_history ADD COLUMN directory_bytes INTEGER;
      ALTER TABLE run_dump_history ADD COLUMN file_bytes INTEGER;
      ALTER TABLE run_dump_history ADD COLUMN shared_bytes INTEGER;`,
  },
  {
    version: 13,
    // An earlier draft of #344 used version 10 for this index. Repair that development
    // database too, without changing main's already-shipped migration numbering.
    up(db) {
      if (!db.query<{ name: string }, []>("PRAGMA table_info(run_dumps)").all().some((c) => c.name === "archive_destinations_json")) {
        db.run("ALTER TABLE run_dumps ADD COLUMN archive_destinations_json TEXT NOT NULL DEFAULT '[]'");
      }
    },
    sql: "CREATE INDEX IF NOT EXISTS runs_thread_started ON runs(thread_id, started_at DESC);",
  },
  {
    // One-click Finish it sessions (autonomous schematic → place → route → verify).
    version: 14,
    sql: `
      CREATE TABLE finish_it_sessions (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        thread_id TEXT NOT NULL,
        run_id TEXT,
        status TEXT NOT NULL,
        current_milestone TEXT,
        milestones_json TEXT NOT NULL,
        commits_json TEXT NOT NULL,
        error TEXT,
        started_at TEXT NOT NULL,
        ended_at TEXT
      );
      CREATE INDEX finish_it_sessions_project ON finish_it_sessions(project_id, started_at DESC);
    `,
  },
  {
    version: 15,
    sql: `
      CREATE TABLE funnel_events (
        distinct_id TEXT NOT NULL,
        event TEXT NOT NULL,
        recorded_at TEXT NOT NULL,
        PRIMARY KEY (distinct_id, event)
      );
    `,
  },
  {
    version: 16,
    sql: `
      CREATE TABLE IF NOT EXISTS fab_quotes (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        recorded_at TEXT NOT NULL,
        quote_json TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS fab_quotes_project ON fab_quotes(project_id, recorded_at DESC);
    `,
  },
  {
    // Track owning OS PID per job and route run so startup stale-recovery preserves live
    // standalone MCP / headless jobs while still recovering unrelated crashed jobs.
    version: 17,
    up: (db) => {
      if (!hasColumn(db, "jobs", "owner_pid")) db.run("ALTER TABLE jobs ADD COLUMN owner_pid INTEGER");
      if (!hasColumn(db, "route_runs", "owner_pid")) db.run("ALTER TABLE route_runs ADD COLUMN owner_pid INTEGER");
    },
    sql: "",
  },
];

function withSqliteBusyRetry<T>(fn: () => T, attempts = 25, delayMs = 40): T {
  for (let i = 0; ; i++) {
    try {
      return fn();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (i >= attempts - 1 || !/database is locked|SQLITE_BUSY/i.test(msg)) throw err;
      Bun.sleepSync(delayMs);
    }
  }
}

export function openDatabase(path: string): Database {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const db = new Database(path, { create: true, strict: true });
  // Set busy_timeout before WAL/schema operations so concurrent CLI startups wait instead of failing.
  db.run("PRAGMA busy_timeout = 5000");
  withSqliteBusyRetry(() => {
    const mode = db.query<{ journal_mode: string }, []>("PRAGMA journal_mode").get()?.journal_mode;
    if (mode?.toLowerCase() !== "wal") db.run("PRAGMA journal_mode = WAL");
  });
  db.run("PRAGMA foreign_keys = ON");
  withSqliteBusyRetry(() => migrate(db));
  return db;
}

export function migrate(db: Database): number {
  const hasMigrations = Boolean(
    db
      .query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'")
      .get(),
  );
  if (!hasMigrations) {
    db.run(
      "CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)",
    );
  }
  const applied = new Set(
    db
      .query<{ version: number }, []>("SELECT version FROM schema_migrations")
      .all()
      .map((r) => r.version),
  );
  // Early installations recorded version 2 without the device-pairing schema. Repair that
  // specific legacy state before version 3 tries to ALTER devices; keep the recorded history.
  if (
    applied.size === 2 &&
    applied.has(1) &&
    applied.has(2) &&
    !db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'devices'").get()
  ) {
    db.transaction(() => db.run(MIGRATIONS.find((m) => m.version === 2)!.sql))();
  }
  let current = Math.max(0, ...applied);
  for (const m of MIGRATIONS) {
    if (applied.has(m.version)) continue;
    db.transaction(() => {
      m.up?.(db);
      if (m.sql.trim()) db.run(m.sql);
      db.run("INSERT INTO schema_migrations(version, applied_at) VALUES (?, ?)", [
        m.version,
        new Date().toISOString(),
      ]);
    })();
    current = m.version;
  }
  return current;
}

export function hasColumn(db: Database, table: string, column: string): boolean {
  return db
    .query<{ name: string }, []>(`PRAGMA table_info(${table})`)
    .all()
    .some((c) => c.name === column);
}

export function schemaVersion(db: Database): number {
  const row = db
    .query<{ v: number | null }, []>("SELECT MAX(version) AS v FROM schema_migrations")
    .get();
  return row?.v ?? 0;
}

export function newId(prefix: string): string {
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  return `${prefix}_${Date.now().toString(36)}${Buffer.from(bytes).toString("hex").slice(0, 10)}`;
}

const nowIso = () => new Date().toISOString();

/* ---------- projects ---------- */

type ProjectRow = {
  id: string;
  name: string;
  slug: string;
  path: string;
  created_at: string;
  updated_at: string;
};

export class ProjectRepo {
  constructor(private readonly db: Database) {}
  private toSummary(r: ProjectRow): ProjectSummary & { slug: string } {
    return {
      id: r.id,
      name: r.name,
      slug: r.slug,
      path: r.path,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    };
  }
  list(): Array<ProjectSummary & { slug: string }> {
    return this.db
      .query<ProjectRow, []>("SELECT * FROM projects ORDER BY updated_at DESC")
      .all()
      .map((r) => this.toSummary(r));
  }
  get(id: string): (ProjectSummary & { slug: string }) | null {
    const r = this.db.query<ProjectRow, [string]>("SELECT * FROM projects WHERE id = ?").get(id);
    return r ? this.toSummary(r) : null;
  }
  find(ref: string): (ProjectSummary & { slug: string }) | null {
    const r = this.db
      .query<
        ProjectRow,
        [string, string, string, string]
      >("SELECT * FROM projects WHERE id = ? OR slug = ? OR path = ? OR name = ? ORDER BY updated_at DESC")
      .get(ref, ref, ref, ref);
    return r ? this.toSummary(r) : null;
  }
  upsert(p: {
    id: string;
    name: string;
    slug: string;
    path: string;
    createdAt: string;
    updatedAt: string;
  }): void {
    this.db.run(
      "INSERT INTO projects(id, name, slug, path, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET name = excluded.name, slug = excluded.slug, path = excluded.path, updated_at = excluded.updated_at",
      [p.id, p.name, p.slug, p.path, p.createdAt, p.updatedAt],
    );
  }
  /** Free unique paths and slugs together so even two swapped folders keep their IDs. */
  reconcilePaths(moved: ReadonlySet<string>, stale: string[], register: () => void): void {
    // Reserve the writer before register reads so concurrent startups cannot upgrade stale WAL snapshots.
    this.db.transaction(() => {
      for (const id of stale) this.delete(id);
      for (const id of moved) {
        const temporary = newId("moving");
        this.db.run("UPDATE projects SET path = ?, slug = ? WHERE id = ?", [temporary, temporary, id]);
      }
      register();
    }).immediate();
  }
  touch(id: string): void {
    this.db.run("UPDATE projects SET updated_at = ? WHERE id = ?", [nowIso(), id]);
  }
  delete(id: string): void {
    this.db.run("DELETE FROM projects WHERE id = ?", [id]);
  }
}

/* ---------- threads & messages ---------- */

type ThreadRow = {
  id: string;
  project_id: string | null;
  folder_id: string | null;
  title: string;
  pinned: number;
  archived: number;
  agent_id: string;
  model: string | null;
  parent_thread_id: string | null;
  branch_from_message_id: string | null;
  runtime_mode: string;
  created_at: string;
  updated_at: string;
};
type MessageRow = {
  id: string;
  thread_id: string;
  role: string;
  content_md: string;
  parts_json: string;
  run_id: string | null;
  status: string | null;
  created_at: string;
};

export type ThreadQuery = {
  q?: string;
  projectId?: string;
  archived?: boolean;
  folderId?: string | null;
  limit?: number;
};

export class ThreadRepo {
  constructor(private readonly db: Database) {}

  private toThread(r: ThreadRow): Thread {
    return Thread.parse({
      id: r.id,
      projectId: r.project_id,
      folderId: r.folder_id,
      title: r.title,
      pinned: r.pinned === 1,
      archived: r.archived === 1,
      agentId: r.agent_id,
      model: r.model,
      parentThreadId: r.parent_thread_id,
      branchFromMessageId: r.branch_from_message_id,
      runtimeMode: r.runtime_mode,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    });
  }
  private toMessage(r: MessageRow): Message {
    return Message.parse({
      id: r.id,
      threadId: r.thread_id,
      role: r.role,
      contentMd: r.content_md,
      parts: JSON.parse(r.parts_json),
      runId: r.run_id,
      ...(r.status ? { status: r.status } : {}),
      createdAt: r.created_at,
    });
  }

  list(q: ThreadQuery = {}): Thread[] {
    const where: string[] = [];
    const params: unknown[] = [];
    if (q.q) {
      where.push(
        "t.id IN (SELECT m.thread_id FROM messages_fts f JOIN messages m ON m.rowid = f.rowid WHERE messages_fts MATCH ?) OR t.title LIKE ?",
      );
      params.push(ftsQuery(q.q), `%${q.q}%`);
    }
    if (q.projectId) {
      where.push("t.project_id = ?");
      params.push(q.projectId);
    }
    if (q.archived !== undefined) {
      where.push("t.archived = ?");
      params.push(q.archived ? 1 : 0);
    }
    if (q.folderId !== undefined) {
      if (q.folderId === null) where.push("t.folder_id IS NULL");
      else {
        where.push("t.folder_id = ?");
        params.push(q.folderId);
      }
    }
    const sql = `SELECT t.* FROM threads t ${where.length ? "WHERE " + where.map((w) => `(${w})`).join(" AND ") : ""} ORDER BY t.pinned DESC, t.updated_at DESC LIMIT ?`;
    params.push(q.limit ?? 200);
    return this.db
      .query<ThreadRow, SQLQueryBindings[]>(sql)
      .all(...(params as SQLQueryBindings[]))
      .map((r) => this.toThread(r));
  }

  get(id: string): Thread | null {
    const r = this.db.query<ThreadRow, [string]>("SELECT * FROM threads WHERE id = ?").get(id);
    return r ? this.toThread(r) : null;
  }

  create(input: {
    projectId?: string | null;
    title?: string;
    agentId: string;
    model?: string;
    parentThreadId?: string;
    branchFromMessageId?: string;
    folderId?: string | null;
    runtimeMode?: RuntimeMode;
  }): Thread {
    const id = newId("th");
    const ts = nowIso();
    const parent = input.parentThreadId ? this.get(input.parentThreadId) : null;
    const title = input.title ?? (parent ? `${parent.title} (branch)` : "New chat");
    this.db.run(
      "INSERT INTO threads(id, project_id, folder_id, title, pinned, archived, agent_id, model, parent_thread_id, branch_from_message_id, runtime_mode, created_at, updated_at) VALUES (?, ?, ?, ?, 0, 0, ?, ?, ?, ?, ?, ?, ?)",
      [
        id,
        input.projectId ?? parent?.projectId ?? null,
        input.folderId ?? parent?.folderId ?? null,
        title,
        input.agentId,
        input.model ?? parent?.model ?? null,
        input.parentThreadId ?? null,
        input.branchFromMessageId ?? null,
        input.runtimeMode ?? parent?.runtimeMode ?? "full",
        ts,
        ts,
      ],
    );
    // Branching copies the parent's messages up to (and including) the branch point.
    if (parent) {
      const msgs = this.messages(parent.id);
      const cut = input.branchFromMessageId
        ? msgs.findIndex((m) => m.id === input.branchFromMessageId)
        : msgs.length - 1;
      for (const m of msgs.slice(0, cut + 1))
        this.addMessage({
          threadId: id,
          role: m.role,
          contentMd: m.contentMd,
          parts: m.parts,
          runId: m.runId,
        });
    }
    return this.get(id)!;
  }

  patch(
    id: string,
    patch: {
      title?: string;
      pinned?: boolean;
      archived?: boolean;
      folderId?: string | null;
      agentId?: string;
      model?: string | null;
      projectId?: string | null;
      runtimeMode?: RuntimeMode;
    },
  ): Thread | null {
    const sets: string[] = [];
    const params: unknown[] = [];
    const add = (col: string, v: unknown) => {
      sets.push(`${col} = ?`);
      params.push(v);
    };
    if (patch.title !== undefined) add("title", patch.title);
    if (patch.pinned !== undefined) add("pinned", patch.pinned ? 1 : 0);
    if (patch.archived !== undefined) add("archived", patch.archived ? 1 : 0);
    if (patch.folderId !== undefined) add("folder_id", patch.folderId);
    if (patch.agentId !== undefined) add("agent_id", patch.agentId);
    if (patch.model !== undefined) add("model", patch.model);
    if (patch.projectId !== undefined) add("project_id", patch.projectId);
    if (patch.runtimeMode !== undefined) add("runtime_mode", patch.runtimeMode);
    add("updated_at", nowIso());
    params.push(id);
    this.db.run(`UPDATE threads SET ${sets.join(", ")} WHERE id = ?`, params as []);
    return this.get(id);
  }

  touch(id: string): void {
    this.db.run("UPDATE threads SET updated_at = ? WHERE id = ?", [nowIso(), id]);
  }

  delete(id: string): boolean {
    const r = this.db.run("DELETE FROM threads WHERE id = ?", [id]);
    return r.changes > 0;
  }

  messages(threadId: string): Message[] {
    return this.db
      .query<MessageRow, [string]>(
        "SELECT * FROM messages WHERE thread_id = ? ORDER BY created_at, rowid",
      )
      .all(threadId)
      .map((r) => this.toMessage(r));
  }

  getMessage(id: string): Message | null {
    const r = this.db.query<MessageRow, [string]>("SELECT * FROM messages WHERE id = ?").get(id);
    return r ? this.toMessage(r) : null;
  }

  addMessage(input: {
    threadId: string;
    role: Message["role"];
    contentMd: string;
    parts?: MessagePart[];
    runId?: string | null;
    id?: string;
    status?: "queued";
  }): Message {
    const id = input.id ?? newId("msg");
    const ts = nowIso();
    this.db.run(
      "INSERT INTO messages(id, thread_id, role, content_md, parts_json, run_id, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      [
        id,
        input.threadId,
        input.role,
        input.contentMd,
        JSON.stringify(input.parts ?? []),
        input.runId ?? null,
        input.status ?? null,
        ts,
      ],
    );
    this.touch(input.threadId);
    return this.getMessage(id)!;
  }

  updateMessage(
    id: string,
    patch: { contentMd?: string; parts?: MessagePart[]; status?: "queued" | null },
  ): void {
    const sets: string[] = [];
    const params: unknown[] = [];
    if (patch.contentMd !== undefined) {
      sets.push("content_md = ?");
      params.push(patch.contentMd);
    }
    if (patch.parts !== undefined) {
      sets.push("parts_json = ?");
      params.push(JSON.stringify(patch.parts));
    }
    if (patch.status !== undefined) {
      sets.push("status = ?");
      params.push(patch.status);
    }
    if (!sets.length) return;
    params.push(id);
    this.db.run(`UPDATE messages SET ${sets.join(", ")} WHERE id = ?`, params as []);
  }

  deleteMessage(id: string): boolean {
    const m = this.getMessage(id);
    if (!m) return false;
    this.db.run("DELETE FROM messages WHERE id = ?", [id]);
    this.touch(m.threadId);
    return true;
  }

  search(q: string, limit = 50): Array<{ message: Message; snippet: string }> {
    const rows = this.db
      .query<
        MessageRow & { snippet: string },
        [string, number]
      >("SELECT m.*, snippet(messages_fts, 0, '[', ']', '…', 12) AS snippet FROM messages_fts f JOIN messages m ON m.rowid = f.rowid WHERE messages_fts MATCH ? ORDER BY rank LIMIT ?")
      .all(ftsQuery(q), limit);
    return rows.map((r) => ({ message: this.toMessage(r), snippet: r.snippet }));
  }

  searchResults(
    q: string,
    limit = 30,
    offset = 0,
  ): {
    titles: Thread[];
    messages: Array<{ message: Message; snippet: string; thread: Thread }>;
    nextOffset: number | null;
  } {
    const like = q.replace(/[\\%_]/g, "\\$&");
    const titles = this.db
      .query<ThreadRow, [string, string, string, number]>(
        "SELECT * FROM threads WHERE title LIKE ? ESCAPE '\\' ORDER BY CASE WHEN lower(title) = lower(?) THEN 0 WHEN lower(title) LIKE lower(?) ESCAPE '\\' THEN 1 ELSE 2 END, updated_at DESC, id LIMIT ?",
      )
      .all(`%${like}%`, q, `${like}%`, 20)
      .map((row) => this.toThread(row));
    const hits = this.db
      .query<
        MessageRow & { snippet: string },
        [string, number, number]
      >("SELECT m.*, snippet(messages_fts, 0, '', '', '…', 12) AS snippet FROM messages_fts f JOIN messages m ON m.rowid = f.rowid WHERE messages_fts MATCH ? ORDER BY rank, m.created_at DESC, m.id LIMIT ? OFFSET ?")
      .all(ftsQuery(q), limit + 1, offset);
    const messages = hits.slice(0, limit).flatMap((row) => {
      const thread = this.get(row.thread_id);
      return thread ? [{ message: this.toMessage(row), snippet: row.snippet, thread }] : [];
    });
    return { titles, messages, nextOffset: hits.length > limit ? offset + limit : null };
  }
}

/** Quote user text for FTS5 so punctuation cannot break the query; prefix-match the last token. */
export function ftsQuery(q: string): string {
  const tokens = q
    .split(/\s+/)
    .map((t) => t.replace(/["']/g, "").trim())
    .filter(Boolean);
  if (tokens.length === 0) return '""';
  return tokens.map((t, i) => `"${t}"${i === tokens.length - 1 ? "*" : ""}`).join(" ");
}

/* ---------- folders ---------- */

export type Folder = { id: string; name: string; parentId: string | null; createdAt: string };

export class FolderRepo {
  constructor(private readonly db: Database) {}
  list(): Folder[] {
    return this.db
      .query<{ id: string; name: string; parent_id: string | null; created_at: string }, []>(
        "SELECT * FROM folders ORDER BY name",
      )
      .all()
      .map((r) => ({ id: r.id, name: r.name, parentId: r.parent_id, createdAt: r.created_at }));
  }
  create(name: string, parentId: string | null = null): Folder {
    const id = newId("fld");
    const ts = nowIso();
    this.db.run("INSERT INTO folders(id, name, parent_id, created_at) VALUES (?, ?, ?, ?)", [
      id,
      name,
      parentId,
      ts,
    ]);
    return { id, name, parentId, createdAt: ts };
  }
  rename(id: string, name: string): void {
    this.db.run("UPDATE folders SET name = ? WHERE id = ?", [name, id]);
  }
  delete(id: string): boolean {
    return this.db.run("DELETE FROM folders WHERE id = ?", [id]).changes > 0;
  }
}

/* ---------- runs ---------- */

type RunRow = {
  id: string;
  thread_id: string;
  agent_id: string;
  agent_session_id: string | null;
  status: string;
  started_at: string;
  ended_at: string | null;
  exit_code: number | null;
  cost_json: string | null;
  log_path: string | null;
};

export class RunRepo {
  constructor(private readonly db: Database) {}
  private toRun(r: RunRow): Run {
    return Run.parse({
      id: r.id,
      threadId: r.thread_id,
      agentId: r.agent_id,
      agentSessionId: r.agent_session_id,
      status: r.status,
      startedAt: r.started_at,
      endedAt: r.ended_at,
      exitCode: r.exit_code,
    });
  }
  create(input: { threadId: string; agentId: string; logPath?: string }): Run {
    const id = newId("run");
    this.db.run(
      "INSERT INTO runs(id, thread_id, agent_id, status, started_at, log_path) VALUES (?, ?, ?, 'running', ?, ?)",
      [id, input.threadId, input.agentId, nowIso(), input.logPath ?? null],
    );
    return this.get(id)!;
  }
  get(id: string): Run | null {
    const r = this.db.query<RunRow, [string]>("SELECT * FROM runs WHERE id = ?").get(id);
    return r ? this.toRun(r) : null;
  }
  setSession(id: string, sessionId: string): void {
    this.db.run("UPDATE runs SET agent_session_id = ? WHERE id = ?", [sessionId, id]);
  }
  setLogPath(id: string, logPath: string): void {
    this.db.run("UPDATE runs SET log_path = ? WHERE id = ?", [logPath, id]);
  }
  finish(
    id: string,
    patch: { status: Run["status"]; exitCode?: number | null; cost?: unknown },
  ): void {
    this.db.run(
      "UPDATE runs SET status = ?, ended_at = ?, exit_code = ?, cost_json = COALESCE(?, cost_json) WHERE id = ?",
      [
        patch.status,
        nowIso(),
        patch.exitCode ?? null,
        patch.cost === undefined ? null : JSON.stringify(patch.cost),
        id,
      ],
    );
  }
  /**
   * Runs still marked running belong to a previous daemon process (their agent subprocess died with it);
   * without this they stay "running" forever and the thread keeps its badge. Returns the affected thread ids.
   */
  failStale(): string[] {
    const rows = this.db
      .query<
        { thread_id: string },
        []
      >("SELECT DISTINCT thread_id FROM runs WHERE status = 'running'")
      .all();
    this.db.run(
      "UPDATE runs SET status = 'failed', ended_at = ?, exit_code = COALESCE(exit_code, -1) WHERE status = 'running'",
      [nowIso()],
    );
    return rows.map((r) => r.thread_id);
  }
  latestForThread(threadId: string): Run | null {
    const r = this.db
      .query<
        RunRow,
        [string]
      >("SELECT * FROM runs WHERE thread_id = ? ORDER BY started_at DESC LIMIT 1")
      .get(threadId);
    return r ? this.toRun(r) : null;
  }
  /** Include runs referenced by copied messages so branched chats retain their timing. */
  historyForThread(threadId: string): Run[] {
    return this.db.query<RunRow, [string, string]>(
      `SELECT * FROM runs WHERE thread_id = ? UNION SELECT * FROM runs WHERE id IN (
        SELECT run_id FROM messages WHERE thread_id = ? AND run_id IS NOT NULL
      ) ORDER BY started_at DESC, id DESC`,
    ).all(threadId, threadId).map((r) => this.toRun(r));
  }
  /** Most recent agent session id for resume, per thread + agent. */
  lastSession(threadId: string, agentId: string): string | null {
    const r = this.db
      .query<
        { agent_session_id: string | null },
        [string, string]
      >("SELECT agent_session_id FROM runs WHERE thread_id = ? AND agent_id = ? AND agent_session_id IS NOT NULL ORDER BY started_at DESC LIMIT 1")
      .get(threadId, agentId);
    return r?.agent_session_id ?? null;
  }
}

/* ---------- complete agent-run dumps ---------- */

export type RunDump = {
  runId: string;
  traceId: string;
  threadId: string;
  agentId: string;
  projectId: string | null;
  createdAt: string;
  dumpJson: string;
  runDirectory?: string;
};

type RunDumpRow = {
  run_id: string;
  trace_id: string;
  thread_id: string;
  agent_id: string;
  project_id: string | null;
  created_at: string;
  dump_json: string;
};

export class RunDumpRepo {
  readonly retention: RunRetention;
  constructor(private readonly db: Database) { this.retention = new RunRetention(db); this.retention.prune(); }
  begin(runId: string, capture?: RunCapture, destinations: readonly string[] = []): void { this.retention.begin(runId, capture, destinations); }
  end(runId: string): void { this.retention.end(runId); this.retention.prune(); }
  /**
   * Stores a dump and applies retention. Dumps not yet recorded in `usage_archive_uploads` for every
   * one of `archiveDestinations` survive retention until every destination accepts them.
   */
  put(dump: RunDump, archiveDestinations: readonly string[] = []): void {
    if (this.db.query("SELECT 1 FROM run_backup_drops WHERE run_id = ?").get(dump.runId)) return;
    this.db.transaction(() => {
      this.db.run(
        "INSERT INTO run_dumps(run_id, trace_id, thread_id, agent_id, project_id, created_at, dump_json) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(run_id) DO UPDATE SET trace_id = excluded.trace_id, thread_id = excluded.thread_id, agent_id = excluded.agent_id, project_id = excluded.project_id, created_at = excluded.created_at, dump_json = excluded.dump_json",
        [
          dump.runId,
          dump.traceId,
          dump.threadId,
          dump.agentId,
          dump.projectId,
          dump.createdAt,
          dump.dumpJson,
        ],
      );
      const capture = this.db.query<{ destinations_json: string }, [string]>(
        "SELECT destinations_json FROM run_dump_history WHERE run_id = ?").get(dump.runId);
      const required = [...new Set([...(capture ? JSON.parse(capture.destinations_json) as string[] : []), ...archiveDestinations])];
      if (required.length)
        this.db.run("UPDATE run_dumps SET archive_destinations_json = ? WHERE run_id = ? AND archive_destinations_json = '[]'",
          [JSON.stringify(required), dump.runId]);
      const destinations = this.db.query<{ archive_destinations_json: string }, [string]>(
        "SELECT archive_destinations_json FROM run_dumps WHERE run_id = ?").get(dump.runId)!;
      this.retention.register(dump.runId, dump.createdAt, dump.runDirectory ?? null, dump.dumpJson,
        JSON.parse(destinations.archive_destinations_json) as string[]);
    })();
    this.retention.prune();
  }
  get(runId: string): RunDump | null {
    const row = this.db
      .query<RunDumpRow, [string]>("SELECT * FROM run_dumps WHERE run_id = ?")
      .get(runId);
    return row
      ? {
          runId: row.run_id,
          traceId: row.trace_id,
          threadId: row.thread_id,
          agentId: row.agent_id,
          projectId: row.project_id,
          createdAt: row.created_at,
          dumpJson: row.dump_json,
        }
      : null;
  }
  list(limit = 100): Omit<RunDump, "dumpJson">[] {
    return this.db
      .query<Omit<RunDumpRow, "dump_json">, [number]>(
        "SELECT run_id, trace_id, thread_id, agent_id, project_id, created_at FROM run_dumps ORDER BY created_at DESC LIMIT ?",
      )
      .all(limit)
      .map((row) => ({
        runId: row.run_id,
        traceId: row.trace_id,
        threadId: row.thread_id,
        agentId: row.agent_id,
        projectId: row.project_id,
        createdAt: row.created_at,
      }));
  }
}

/* ---------- jobs ---------- */

type JobRow = {
  id: string;
  kind: string;
  project_id: string | null;
  status: string;
  progress: number | null;
  note: string | null;
  result_json: string | null;
  error: string | null;
  created_at: string;
  started_at: string | null;
  ended_at: string | null;
};

export class JobRepo {
  constructor(private readonly db: Database) {}
  private toJob(r: JobRow): Job {
    return Job.parse({
      id: r.id,
      kind: r.kind,
      projectId: r.project_id,
      status: r.status,
      progress: r.progress,
      note: r.note,
      result: r.result_json ? JSON.parse(r.result_json) : null,
      error: r.error,
      startedAt: r.started_at,
      endedAt: r.ended_at,
    });
  }
  insert(j: { id: string; kind: string; projectId: string | null; ownerPid?: number }): void {
    this.db.run(
      "INSERT INTO jobs(id, kind, project_id, status, created_at, owner_pid) VALUES (?, ?, ?, 'queued', ?, ?)",
      [j.id, j.kind, j.projectId, nowIso(), j.ownerPid ?? process.pid],
    );
  }
  update(
    id: string,
    patch: {
      status?: JobStatus;
      progress?: number | null;
      note?: string | null;
      result?: unknown;
      error?: string | null;
      startedAt?: string;
      endedAt?: string;
    },
  ): void {
    const sets: string[] = [];
    const params: unknown[] = [];
    const add = (c: string, v: unknown) => {
      sets.push(`${c} = ?`);
      params.push(v);
    };
    if (patch.status !== undefined) add("status", patch.status);
    if (patch.progress !== undefined) add("progress", patch.progress);
    if (patch.note !== undefined) add("note", patch.note);
    if (patch.result !== undefined) add("result_json", JSON.stringify(patch.result ?? null));
    if (patch.error !== undefined) add("error", patch.error);
    if (patch.startedAt !== undefined) add("started_at", patch.startedAt);
    if (patch.endedAt !== undefined) add("ended_at", patch.endedAt);
    if (!sets.length) return;
    params.push(id);
    this.db.run(`UPDATE jobs SET ${sets.join(", ")} WHERE id = ?`, params as []);
  }
  get(id: string): Job | null {
    const r = this.db.query<JobRow, [string]>("SELECT * FROM jobs WHERE id = ?").get(id);
    return r ? this.toJob(r) : null;
  }
  list(limit = 100, projectId?: string): Job[] {
    const rows = projectId
      ? this.db.query<JobRow, [string, number]>("SELECT * FROM jobs WHERE project_id = ? ORDER BY created_at DESC LIMIT ?").all(projectId, limit)
      : this.db.query<JobRow, [number]>("SELECT * FROM jobs ORDER BY created_at DESC LIMIT ?").all(limit);
    return rows.map((r) => this.toJob(r));
  }
  /**
   * Fail jobs still marked running/queued whose owning process is no longer alive.
   * Preserves live jobs owned by another running process (e.g. a headless standalone MCP runtime).
   */
  failStale(opts: { isAlive?: (pid: number) => boolean; preserveUnowned?: boolean } = {}): number {
    const rows = this.db
      .query<{ id: string; owner_pid: number | null }, []>(
        "SELECT id, owner_pid FROM jobs WHERE status IN ('queued', 'running')",
      )
      .all();
    const endedAt = nowIso();
    let failed = 0;
    for (const row of rows) {
      if (row.owner_pid !== null && opts.isAlive?.(row.owner_pid)) continue;
      if (row.owner_pid === null && opts.preserveUnowned) continue;
      failed += this.db.run(
        "UPDATE jobs SET status = 'failed', error = 'daemon restarted', ended_at = ? WHERE id = ? AND status IN ('queued', 'running')",
        [endedAt, row.id],
      ).changes;
    }
    return failed;
  }
}

/* ---------- route runs ---------- */

type RouteRunRow = {
  id: string;
  project_id: string;
  router: string;
  status: string;
  frames_path: string;
  result_json: string | null;
  error: string | null;
  started_at: string;
  ended_at: string | null;
  record_json: string | null;
};

export class RouteRunRepo {
  constructor(private readonly db: Database) {}
  private toRec(r: RouteRunRow): RouteRunRecord {
    if (r.record_json) {
      const record = JSON.parse(r.record_json) as RouteRunRecord;
      return {
        ...record,
        router: record.router === "capacity" ? "fab_router" : record.router,
        ...(record.result
          ? {
              result: {
                ...record.result,
                router:
                  (record.result.router as string) === "capacity"
                    ? "fab_router"
                    : record.result.router,
              },
            }
          : {}),
      };
    }
    const legacyResult = r.result_json ? (JSON.parse(r.result_json) as RouteResult) : null;
    const state =
      r.status === "done"
        ? "completed"
        : r.status === "running"
          ? "interrupted"
          : (r.status as RouteRunRecord["state"]);
    const emptyArtifact = r.frames_path.replace(/\/frames\.jsonl$/, "");
    return {
      id: r.id,
      projectId: r.project_id,
      router: r.router === "capacity" ? "fab_router" : r.router,
      runtimeId: null,
      state,
      status: state,
      framesPath: r.frames_path,
      artifacts: {
        runDir: emptyArtifact,
        request: "",
        progress: "",
        frames: r.frames_path,
        log: "",
        result: "",
        candidate: "",
        diff: "",
      },
      request: {
        timeoutMs: 0,
        deadlineAt: r.started_at,
        onlyConnections: null,
        targets: null,
        rules: null,
        settings: null,
        applyPolicy: "auto",
      },
      startingPcbRevision: "",
      currentPcbRevision: null,
      canonicalMatchesStart: false,
      progress: {
        phase: state,
        pass: null,
        routed: null,
        total: null,
        remaining: null,
        violations: null,
        elapsedMs: 0,
        measuredAt: r.ended_at ?? r.started_at,
        heartbeatAt: r.ended_at ?? r.started_at,
        diagnostics: [],
      },
      candidate: {
        available: false,
        identity: null,
        sha256: null,
        bytes: null,
        path: "",
        reopenable: false,
        inspectedAt: null,
        limitation: "legacy synchronous route record",
        diff: null,
      },
      application: {
        policy: "auto",
        state: legacyResult ? "applied" : "not_available",
        expectedPcbRevision: "",
        resultingPcbRevision: null,
        appliedAt: r.ended_at,
        reason: "legacy synchronous route record",
      },
      startedAt: r.started_at,
      updatedAt: r.ended_at ?? r.started_at,
      endedAt: r.ended_at,
      result: legacyResult
        ? ({
            ...legacyResult,
            changedGeometryCount: legacyResult.changedGeometry?.length ?? 0,
            changedGeometry: undefined,
          } as RouteRunRecord["result"])
        : null,
      error: r.error,
      terminalReason: r.error,
    };
  }
  start(rec: RouteRunRecord, ownerPid = process.pid): void {
    this.db.run(
      "INSERT INTO route_runs(id, project_id, router, status, frames_path, result_json, error, started_at, ended_at, record_json, owner_pid) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      [
        rec.id,
        rec.projectId,
        rec.router,
        rec.state,
        rec.framesPath,
        rec.result ? JSON.stringify(rec.result) : null,
        rec.error,
        rec.startedAt,
        rec.endedAt,
        JSON.stringify(rec),
        ownerPid,
      ],
    );
  }
  update(id: string, patch: Partial<RouteRunRecord>): void {
    const current = this.get(id);
    if (!current) return;
    const next = {
      ...current,
      ...patch,
      status: patch.state ?? patch.status ?? current.state,
      updatedAt: patch.updatedAt ?? nowIso(),
    };
    this.db.run(
      "UPDATE route_runs SET status = ?, result_json = ?, error = ?, ended_at = ?, record_json = ?, router = ? WHERE id = ?",
      [
        next.state,
        next.result ? JSON.stringify(next.result) : null,
        next.error,
        next.endedAt,
        JSON.stringify(next),
        next.router,
        id,
      ],
    );
  }
  /**
   * Mark route runs still marked running as interrupted when their owning process is no longer alive.
   * Preserves live route runs owned by another running process.
   */
  failStale(opts: { isAlive?: (pid: number) => boolean; preserveUnowned?: boolean } = {}): number {
    const rows = this.db
      .query<
        RouteRunRow & { owner_pid?: number | null },
        []
      >("SELECT * FROM route_runs WHERE status IN ('queued', 'running', 'cancel_requested', 'cancelling')")
      .all();
    const endedAt = nowIso();
    let failed = 0;
    for (const row of rows) {
      const ownerPid = row.owner_pid ?? null;
      if (ownerPid !== null && opts.isAlive?.(ownerPid)) continue;
      if (ownerPid === null && opts.preserveUnowned) continue;
      const rec = this.toRec(row);
      this.update(rec.id, {
        state: "interrupted",
        status: "interrupted",
        endedAt,
        error: "daemon restarted while routing",
        terminalReason:
          "daemon restarted while routing; any durable candidate and artifacts were preserved",
        progress: {
          ...rec.progress,
          phase: "interrupted",
          measuredAt: endedAt,
          heartbeatAt: rec.progress.heartbeatAt,
        },
      });
      failed++;
    }
    return failed;
  }
  get(id: string): RouteRunRecord | null {
    const r = this.db.query<RouteRunRow, [string]>("SELECT * FROM route_runs WHERE id = ?").get(id);
    return r ? this.toRec(r) : null;
  }
  latest(projectId: string): RouteRunRecord | null {
    const r = this.db
      .query<
        RouteRunRow,
        [string]
      >("SELECT * FROM route_runs WHERE project_id = ? ORDER BY started_at DESC LIMIT 1")
      .get(projectId);
    return r ? this.toRec(r) : null;
  }
  list(projectId: string, limit = 50): RouteRunRecord[] {
    return this.db
      .query<RouteRunRow, [string, number]>(
        "SELECT * FROM route_runs WHERE project_id = ? ORDER BY started_at DESC LIMIT ?",
      )
      .all(projectId, limit)
      .map((r) => this.toRec(r));
  }
}

/* ---------- settings ---------- */

export class SettingsRepo {
  private cache: Settings | null = null;
  constructor(private readonly db: Database) {}
  get(): Settings {
    if (this.cache) return this.cache;
    const rows = this.db
      .query<{ key: string; value_json: string }, []>("SELECT key, value_json FROM settings")
      .all();
    const raw: Record<string, unknown> = {};
    for (const r of rows) {
      try {
        raw[r.key] = JSON.parse(r.value_json);
      } catch {
        /* ignore corrupt value */
      }
    }
    const parsed = Settings.safeParse(raw);
    this.cache = parsed.success ? parsed.data : Settings.parse({});
    return this.cache;
  }
  patch(patch: Record<string, unknown>): Settings {
    const next = Settings.parse({ ...this.get(), ...patch });
    this.db.transaction(() => {
      for (const [k, v] of Object.entries(next))
        this.db.run(
          "INSERT INTO settings(key, value_json) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json",
          [k, JSON.stringify(v)],
        );
    })();
    this.cache = next;
    return next;
  }
  /**
   * Stable daemon identity (docs/mobile-notifications.md §4.4), minted on first use and kept in
   * the settings table under its own key. It is not part of `Settings`: it is not user-editable and
   * `Settings.parse` strips unknown keys, so `patch()` never touches it.
   */
  coreId(): string {
    if (this.coreIdCache) return this.coreIdCache;
    const row = this.db
      .query<{ value_json: string }, [string]>("SELECT value_json FROM settings WHERE key = ?")
      .get(CORE_ID_KEY);
    let id: string | null = null;
    if (row) {
      try {
        const v: unknown = JSON.parse(row.value_json);
        if (typeof v === "string" && v.startsWith("core_")) id = v;
      } catch {
        /* corrupt value: mint again */
      }
    }
    if (!id) {
      id = `core_${randomBytes(9)
        .toString("base64url")
        .replace(/[^A-Za-z0-9]/g, "a")
        .slice(0, 12)}`;
      this.db.run(
        "INSERT INTO settings(key, value_json) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json",
        [CORE_ID_KEY, JSON.stringify(id)],
      );
    }
    this.coreIdCache = id;
    return id;
  }
  private coreIdCache: string | null = null;

  /** Opaque settings-table value used for stamps that are not part of `Settings`. */
  readRaw(key: string): unknown {
    const row = this.db
      .query<{ value_json: string }, [string]>("SELECT value_json FROM settings WHERE key = ?")
      .get(key);
    if (!row) return undefined;
    try {
      return JSON.parse(row.value_json) as unknown;
    } catch {
      return undefined;
    }
  }

  deleteRaw(key: string): void { this.db.run("DELETE FROM settings WHERE key = ?", [key]); }

  writeRaw(key: string, value: unknown): void {
    this.db.run(
      "INSERT INTO settings(key, value_json) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json",
      [key, JSON.stringify(value)],
    );
  }
}

const CORE_ID_KEY = "core_id";

type FinishItRow = {
  id: string;
  project_id: string;
  thread_id: string;
  run_id: string | null;
  status: string;
  current_milestone: string | null;
  milestones_json: string;
  commits_json: string;
  error: string | null;
  started_at: string;
  ended_at: string | null;
};

export class FinishItRepo {
  constructor(private readonly db: Database) {}

  private toSession(r: FinishItRow): FinishItSession {
    return {
      id: r.id,
      projectId: r.project_id,
      threadId: r.thread_id,
      runId: r.run_id,
      status: r.status as FinishItStatus,
      currentMilestone: (r.current_milestone as FinishItMilestoneId | null) ?? null,
      milestones: JSON.parse(r.milestones_json) as FinishItMilestone[],
      commits: JSON.parse(r.commits_json) as FinishItCommit[],
      error: r.error,
      startedAt: r.started_at,
      endedAt: r.ended_at,
    };
  }

  insert(session: FinishItSession): void {
    this.db.run(
      "INSERT INTO finish_it_sessions(id, project_id, thread_id, run_id, status, current_milestone, milestones_json, commits_json, error, started_at, ended_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      [
        session.id,
        session.projectId,
        session.threadId,
        session.runId,
        session.status,
        session.currentMilestone,
        JSON.stringify(session.milestones),
        JSON.stringify(session.commits),
        session.error,
        session.startedAt,
        session.endedAt,
      ],
    );
  }

  update(session: FinishItSession): void {
    this.db.run(
      "UPDATE finish_it_sessions SET thread_id = ?, run_id = ?, status = ?, current_milestone = ?, milestones_json = ?, commits_json = ?, error = ?, ended_at = ? WHERE id = ?",
      [
        session.threadId,
        session.runId,
        session.status,
        session.currentMilestone,
        JSON.stringify(session.milestones),
        JSON.stringify(session.commits),
        session.error,
        session.endedAt,
        session.id,
      ],
    );
  }

  get(id: string): FinishItSession | null {
    const r = this.db
      .query<FinishItRow, [string]>("SELECT * FROM finish_it_sessions WHERE id = ?")
      .get(id);
    return r ? this.toSession(r) : null;
  }

  latestForProject(projectId: string): FinishItSession | null {
    const r = this.db
      .query<FinishItRow, [string]>(
        "SELECT * FROM finish_it_sessions WHERE project_id = ? ORDER BY started_at DESC LIMIT 1",
      )
      .get(projectId);
    return r ? this.toSession(r) : null;
  }

  activeForProject(projectId: string): FinishItSession | null {
    const r = this.db
      .query<FinishItRow, [string]>(
        "SELECT * FROM finish_it_sessions WHERE project_id = ? AND status IN ('running', 'stopping') ORDER BY started_at DESC LIMIT 1",
      )
      .get(projectId);
    return r ? this.toSession(r) : null;
  }

  failStale(): number {
    const rows = this.db
      .query<{ n: number }, []>(
        "SELECT COUNT(*) AS n FROM finish_it_sessions WHERE status IN ('running', 'stopping')",
      )
      .get();
    this.db.run(
      "UPDATE finish_it_sessions SET status = 'failed', error = COALESCE(error, 'interrupted by daemon restart'), ended_at = ? WHERE status IN ('running', 'stopping')",
      [nowIso()],
    );
    return rows?.n ?? 0;
  }
}

export class FunnelRepo {
  constructor(private readonly db: Database) {}

  insert(distinctId: string, event: string, recordedAt: string): boolean {
    const result = this.db.run(
      "INSERT OR IGNORE INTO funnel_events(distinct_id, event, recorded_at) VALUES (?, ?, ?)",
      [distinctId, event, recordedAt],
    );
    return result.changes > 0;
  }

  list(): FunnelEventRecord[] {
    return this.db
      .query<{ distinct_id: string; event: string; recorded_at: string }, []>(
        "SELECT distinct_id, event, recorded_at FROM funnel_events ORDER BY recorded_at ASC, event ASC",
      )
      .all()
      .map((row) => ({
        distinctId: row.distinct_id,
        event: row.event,
        recordedAt: row.recorded_at,
      }));
  }
}

export class Store {
  readonly projects: ProjectRepo;
  readonly threads: ThreadRepo;
  readonly folders: FolderRepo;
  readonly runs: RunRepo;
  readonly runDumps: RunDumpRepo;
  readonly jobs: JobRepo;
  readonly routeRuns: RouteRunRepo;
  readonly settings: SettingsRepo;
  readonly finishIt: FinishItRepo;
  readonly funnel: FunnelRepo;
  readonly fabQuotes: FabQuoteRepo;
  constructor(readonly db: Database) {
    this.projects = new ProjectRepo(db);
    this.threads = new ThreadRepo(db);
    this.folders = new FolderRepo(db);
    this.runs = new RunRepo(db);
    this.runDumps = new RunDumpRepo(db);
    this.jobs = new JobRepo(db);
    this.routeRuns = new RouteRunRepo(db);
    this.settings = new SettingsRepo(db);
    this.finishIt = new FinishItRepo(db);
    this.funnel = new FunnelRepo(db);
    this.fabQuotes = new FabQuoteRepo(db);
  }
  static open(path: string): Store {
    return new Store(openDatabase(path));
  }
  close(): void {
    this.db.close();
  }
}
