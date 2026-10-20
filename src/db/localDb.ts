import * as SQLite from "expo-sqlite";
import { JournalEntry } from "../types/Journal";

type LocalJournalRow = {
  local_id: string;
  server_id: string | null;
  title: string | null;
  scripture_ref: string | null;
  passage_ref: string | null;
  content_json: string | null;
  tags_json: string | null;
  deleted: number;
  version: number | null;
  sync_status: JournalEntry["syncStatus"] | null;
  last_saved_at: string | null;
  created_at: string | null;
  updated_at: string | null;
  local_revision: number | null;
};

export type LocalPlanDay = {
  year: number;
  month: string;
  date: number;
  order: number;
  verse: string;
  isSermonNotes: boolean;
};

let dbPromise: Promise<SQLite.SQLiteDatabase> | null = null;
let initPromise: Promise<void> | null = null;

async function getDb() {
  if (!dbPromise) {
    dbPromise = SQLite.openDatabaseAsync("journal.db");
  }
  return dbPromise;
}

export async function initDb() {
  if (!initPromise) {
    const initializing = (async () => {
      const db = await getDb();
      await db.execAsync(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS journals (
      local_id TEXT PRIMARY KEY,
      server_id TEXT,
      title TEXT,
      scripture_ref TEXT,
      passage_ref TEXT,
      content_json TEXT,
      tags_json TEXT,
      deleted INTEGER DEFAULT 0,
      version INTEGER DEFAULT 1,
      sync_status TEXT,
      last_saved_at TEXT,
      created_at TEXT,
      updated_at TEXT,
      local_revision INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS idx_journals_server_id ON journals(server_id);
    CREATE INDEX IF NOT EXISTS idx_journals_deleted ON journals(deleted);
    CREATE TABLE IF NOT EXISTS plan_days (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      year INTEGER NOT NULL,
      month TEXT NOT NULL,
      date INTEGER NOT NULL,
      order_num INTEGER NOT NULL,
      verse TEXT NOT NULL,
      is_sermon_notes INTEGER DEFAULT 0,
      UNIQUE(year, month, date)
    );
      `);
      const columns = await db.getAllAsync<{ name: string }>(
        "PRAGMA table_info(journals)"
      );
      const hasPassageRef = columns.some((col) => col.name === "passage_ref");
      if (!hasPassageRef) {
        await db.execAsync("ALTER TABLE journals ADD COLUMN passage_ref TEXT");
      }
      const hasLocalRevision = columns.some((col) => col.name === "local_revision");
      if (!hasLocalRevision) {
        await db.execAsync("ALTER TABLE journals ADD COLUMN local_revision INTEGER NOT NULL DEFAULT 0");
      }
    })();
    initPromise = initializing;
    try {
      await initializing;
    } catch (error) {
      if (initPromise === initializing) initPromise = null;
      throw error;
    }
  }
  await initPromise;
}

function mapRowToEntry(row: LocalJournalRow): JournalEntry {
  const content = row.content_json
    ? JSON.parse(row.content_json)
    : { question: "", observation: "", application: "", prayer: "" };
  const tags = row.tags_json ? JSON.parse(row.tags_json) : [];
  const id = row.server_id ?? row.local_id;

  return {
    _id: id,
    localId: row.local_id,
    serverId: row.server_id ?? undefined,
    title: row.title ?? "",
    scriptureRef: row.scripture_ref ?? undefined,
    passageRef: row.passage_ref ?? undefined,
    content,
    tags,
    deleted: row.deleted === 1,
    version: row.version ?? 1,
    createdAt: row.created_at ?? new Date().toISOString(),
    updatedAt: row.updated_at ?? new Date().toISOString(),
    lastSavedAt: row.last_saved_at ?? undefined,
    syncStatus: row.sync_status ?? "synced",
    localRevision: row.local_revision ?? 0,
  };
}

export async function getLocalJournals(deleted = false): Promise<JournalEntry[]> {
  await initDb();
  const db = await getDb();
  const rows = await db.getAllAsync<LocalJournalRow>(
    "SELECT * FROM journals WHERE deleted = ? ORDER BY created_at DESC",
    [deleted ? 1 : 0]
  );
  return rows.map(mapRowToEntry);
}

export async function upsertJournalFromServer(
  entry: JournalEntry,
  force = false,
  expectedRevision?: number
) {
  await initDb();
  const db = await getDb();
  const contentJson = JSON.stringify(entry.content ?? {});
  const tagsJson = JSON.stringify(entry.tags ?? []);

  const existing = await db.getFirstAsync<LocalJournalRow>(
    "SELECT * FROM journals WHERE server_id = ? OR local_id = ? LIMIT 1",
    [entry._id, entry.clientId ?? ""]
  );

  const localId = existing?.local_id ?? entry.clientId ?? entry._id;
  const passageRef = existing?.passage_ref ?? null;

  await db.runAsync(
    `INSERT INTO journals (
      local_id, server_id, title, scripture_ref, passage_ref, content_json, tags_json,
      deleted, version, sync_status, last_saved_at, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(local_id) DO UPDATE SET
      server_id=excluded.server_id,
      title=excluded.title,
      scripture_ref=excluded.scripture_ref,
      passage_ref=excluded.passage_ref,
      content_json=excluded.content_json,
      tags_json=excluded.tags_json,
      deleted=excluded.deleted,
      version=excluded.version,
      sync_status=excluded.sync_status,
      last_saved_at=excluded.last_saved_at,
      created_at=excluded.created_at,
      updated_at=excluded.updated_at,
      local_revision=CASE WHEN ? = 1 THEN journals.local_revision + 1 ELSE journals.local_revision END
    WHERE (? = 1 AND (? IS NULL OR journals.local_revision = ?)) OR (? = 0 AND (
      (journals.sync_status IS NULL OR journals.sync_status = 'synced')
      AND excluded.version >= journals.version
    ))
    `,
    [
      localId,
      entry._id,
      entry.title ?? "",
      entry.scriptureRef ?? null,
      passageRef,
      contentJson,
      tagsJson,
      entry.deleted ? 1 : 0,
      entry.version ?? 1,
      "synced",
      entry.lastSavedAt ?? entry.updatedAt ?? null,
      entry.createdAt ?? null,
      entry.updatedAt ?? null,
      force ? 1 : 0,
      force ? 1 : 0,
      expectedRevision ?? null,
      expectedRevision ?? null,
      force ? 1 : 0,
    ]
  );
}

export async function createLocalJournal(payload: Partial<JournalEntry>) {
  await initDb();
  const db = await getDb();
  const localId = `local-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const now = new Date().toISOString();
  const contentJson = JSON.stringify(payload.content ?? {});
  const tagsJson = JSON.stringify(payload.tags ?? []);

  await db.runAsync(
    `INSERT INTO journals (
      local_id, server_id, title, scripture_ref, passage_ref, content_json, tags_json,
      deleted, version, sync_status, last_saved_at, created_at, updated_at, local_revision
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      localId,
      null,
      payload.title ?? "",
      payload.scriptureRef ?? null,
      payload.passageRef ?? null,
      contentJson,
      tagsJson,
      payload.deleted ? 1 : 0,
      payload.version ?? 1,
      "pending_create",
      now,
      now,
      now,
      0,
    ]
  );

  return {
    _id: localId,
    localId,
    serverId: undefined,
    title: payload.title ?? "",
    scriptureRef: payload.scriptureRef,
    passageRef: payload.passageRef,
    content: (payload.content ?? {
      question: "",
      observation: "",
      application: "",
      prayer: "",
    }) as JournalEntry["content"],
    tags: payload.tags ?? [],
    deleted: payload.deleted ?? false,
    version: payload.version ?? 1,
    createdAt: now,
    updatedAt: now,
    lastSavedAt: now,
    syncStatus: "pending_create",
  } satisfies JournalEntry;
}

export async function updateLocalJournal(
  localId: string,
  payload: Partial<JournalEntry>,
  syncStatus: string,
  options: { explicitIntent?: boolean } = {}
) {
  await initDb();
  const db = await getDb();
  const now = new Date().toISOString();
  const contentJson = JSON.stringify(payload.content ?? {});
  const tagsJson = JSON.stringify(payload.tags ?? []);

  await db.runAsync(
    `UPDATE journals SET
      title = ?,
      scripture_ref = ?,
      passage_ref = ?,
      content_json = ?,
      tags_json = ?,
      deleted = ?,
      version = version,
      sync_status = CASE
        WHEN sync_status = 'conflict' AND NOT (? = 1 AND ? IN ('pending_delete', 'pending_restore', 'pending_permanent_delete')) THEN 'conflict'
        WHEN sync_status = 'pending_restore' AND ? = 'pending_update' THEN 'pending_restore'
        WHEN ? = 'pending_create' AND server_id IS NOT NULL THEN 'pending_update'
        ELSE ?
      END,
      last_saved_at = ?,
      updated_at = ?,
      local_revision = local_revision + 1
    WHERE local_id = ?`,
    [
      payload.title ?? "",
      payload.scriptureRef ?? null,
      payload.passageRef ?? null,
      contentJson,
      tagsJson,
      payload.deleted ? 1 : 0,
      options.explicitIntent ? 1 : 0,
      syncStatus,
      syncStatus,
      syncStatus,
      syncStatus,
      now,
      now,
      localId,
    ]
  );
  return getLocalJournal(localId);
}

export async function getLocalJournal(localId: string): Promise<JournalEntry | undefined> {
  await initDb();
  const db = await getDb();
  const row = await db.getFirstAsync<LocalJournalRow>(
    "SELECT * FROM journals WHERE local_id = ?",
    [localId]
  );
  return row ? mapRowToEntry(row) : undefined;
}

export async function updateLocalJournalPassageRef(
  localId: string,
  passageRef: string
) {
  await initDb();
  const db = await getDb();
  await db.runAsync(
    "UPDATE journals SET passage_ref = ?, local_revision = local_revision + 1 WHERE local_id = ?",
    [passageRef || null, localId]
  );
}

export async function updateLocalJournalMeta(
  localId: string,
  fields: {
    serverId?: string | null;
    syncStatus?: string;
    version?: number;
    deleted?: boolean;
    createdAt?: string;
    updatedAt?: string;
    lastSavedAt?: string;
  }
) {
  await initDb();
  const db = await getDb();
  const sets: string[] = [];
  const values: any[] = [];

  if (fields.serverId !== undefined) {
    sets.push("server_id = ?");
    values.push(fields.serverId);
  }
  if (fields.syncStatus !== undefined) {
    sets.push("sync_status = ?");
    values.push(fields.syncStatus);
  }
  if (fields.version !== undefined) {
    sets.push("version = ?");
    values.push(fields.version);
  }
  if (fields.deleted !== undefined) {
    sets.push("deleted = ?");
    values.push(fields.deleted ? 1 : 0);
  }
  if (fields.createdAt !== undefined) {
    sets.push("created_at = ?");
    values.push(fields.createdAt);
  }
  if (fields.updatedAt !== undefined) {
    sets.push("updated_at = ?");
    values.push(fields.updatedAt);
  }
  if (fields.lastSavedAt !== undefined) {
    sets.push("last_saved_at = ?");
    values.push(fields.lastSavedAt);
  }

  sets.push("local_revision = local_revision + 1");

  if (!sets.length) return;

  values.push(localId);
  await db.runAsync(
    `UPDATE journals SET ${sets.join(", ")} WHERE local_id = ?`,
    values
  );
}

/** A create response may identify the server row without being allowed to replace a newer draft. */
export async function acknowledgeJournalCreate(
  localId: string,
  expectedRevision: number,
  entry: JournalEntry,
  responseMatchesSubmitted: boolean
) {
  await initDb();
  const db = await getDb();
  const unchanged = responseMatchesSubmitted ? 1 : 0;
  await db.runAsync(
    `UPDATE journals SET
      server_id = COALESCE(server_id, ?),
      title = CASE WHEN local_revision = ? AND ? = 1 THEN ? ELSE title END,
      scripture_ref = CASE WHEN local_revision = ? AND ? = 1 THEN ? ELSE scripture_ref END,
      content_json = CASE WHEN local_revision = ? AND ? = 1 THEN ? ELSE content_json END,
      tags_json = CASE WHEN local_revision = ? AND ? = 1 THEN ? ELSE tags_json END,
      deleted = CASE WHEN local_revision = ? AND ? = 1 THEN ? ELSE deleted END,
      version = ?,
      sync_status = CASE
        WHEN sync_status IN ('pending_delete', 'pending_permanent_delete') THEN sync_status
        WHEN ? = 0 THEN 'conflict'
        WHEN local_revision = ? THEN 'synced'
        WHEN deleted = 1 THEN 'pending_delete'
        WHEN sync_status = 'pending_create' THEN 'pending_update'
        ELSE sync_status
      END,
      created_at = COALESCE(created_at, ?),
      updated_at = CASE WHEN local_revision = ? AND ? = 1 THEN ? ELSE updated_at END,
      last_saved_at = CASE WHEN local_revision = ? AND ? = 1 THEN ? ELSE last_saved_at END
    WHERE local_id = ? AND (server_id IS NULL OR server_id = ?)`,
    [
      entry._id,
      expectedRevision, unchanged, entry.title ?? "",
      expectedRevision, unchanged, entry.scriptureRef ?? null,
      expectedRevision, unchanged, JSON.stringify(entry.content ?? {}),
      expectedRevision, unchanged, JSON.stringify(entry.tags ?? []),
      expectedRevision, unchanged, entry.deleted ? 1 : 0,
      entry.version ?? 1,
      unchanged, expectedRevision,
      entry.createdAt ?? null,
      expectedRevision, unchanged, entry.updatedAt ?? null,
      expectedRevision, unchanged, entry.lastSavedAt ?? entry.updatedAt ?? null,
      localId, entry._id,
    ]
  );
}

/** Apply an acknowledged remote mutation only while the exact local draft is still current. */
export async function acknowledgeJournalWrite(
  localId: string,
  expectedRevision: number,
  expectedStatus: string,
  entry: JournalEntry
) {
  await initDb();
  const db = await getDb();
  await db.runAsync(
    `UPDATE journals SET
      server_id = COALESCE(server_id, ?),
      title = CASE WHEN local_revision = ? AND sync_status = ? THEN ? ELSE title END,
      scripture_ref = CASE WHEN local_revision = ? AND sync_status = ? THEN ? ELSE scripture_ref END,
      content_json = CASE WHEN local_revision = ? AND sync_status = ? THEN ? ELSE content_json END,
      tags_json = CASE WHEN local_revision = ? AND sync_status = ? THEN ? ELSE tags_json END,
      deleted = CASE WHEN local_revision = ? AND sync_status = ? THEN ? ELSE deleted END,
      version = ?,
      sync_status = CASE WHEN local_revision = ? AND sync_status = ? THEN 'synced' ELSE sync_status END,
      created_at = COALESCE(created_at, ?),
      updated_at = CASE WHEN local_revision = ? AND sync_status = ? THEN ? ELSE updated_at END,
      last_saved_at = CASE WHEN local_revision = ? AND sync_status = ? THEN ? ELSE last_saved_at END
    WHERE local_id = ? AND (server_id IS NULL OR server_id = ?)
      AND (sync_status = ? OR sync_status IN ('pending_update', 'pending_delete', 'pending_restore', 'pending_permanent_delete'))`,
    [
      entry._id,
      expectedRevision, expectedStatus, entry.title ?? "",
      expectedRevision, expectedStatus, entry.scriptureRef ?? null,
      expectedRevision, expectedStatus, JSON.stringify(entry.content ?? {}),
      expectedRevision, expectedStatus, JSON.stringify(entry.tags ?? []),
      expectedRevision, expectedStatus, entry.deleted ? 1 : 0,
      entry.version ?? 1,
      expectedRevision, expectedStatus,
      entry.createdAt ?? null,
      expectedRevision, expectedStatus, entry.updatedAt ?? null,
      expectedRevision, expectedStatus, entry.lastSavedAt ?? entry.updatedAt ?? null,
      localId, entry._id, expectedStatus,
    ]
  );
}

/** Restore confirms server identity/version while preserving any draft that differs from the submitted one. */
export async function acknowledgeJournalRestore(
  localId: string,
  expectedRevision: number,
  entry: JournalEntry,
  responseMatchesSubmitted: boolean
): Promise<JournalEntry | undefined> {
  await initDb();
  const db = await getDb();
  const matches = responseMatchesSubmitted ? 1 : 0;
  await db.runAsync(
    `UPDATE journals SET
      server_id = COALESCE(server_id, ?),
      title = CASE WHEN local_revision = ? AND ? = 1 THEN ? ELSE title END,
      scripture_ref = CASE WHEN local_revision = ? AND ? = 1 THEN ? ELSE scripture_ref END,
      content_json = CASE WHEN local_revision = ? AND ? = 1 THEN ? ELSE content_json END,
      tags_json = CASE WHEN local_revision = ? AND ? = 1 THEN ? ELSE tags_json END,
      deleted = CASE WHEN sync_status = 'pending_restore' THEN 0 ELSE deleted END,
      version = ?,
      sync_status = CASE
        WHEN sync_status IN ('pending_delete', 'pending_permanent_delete') THEN sync_status
        WHEN sync_status = 'conflict' THEN 'conflict'
        WHEN local_revision = ? AND ? = 1 THEN 'synced'
        WHEN ? = 0 AND ? != version THEN 'conflict'
        ELSE 'pending_update'
      END,
      updated_at = CASE WHEN local_revision = ? AND ? = 1 THEN ? ELSE updated_at END,
      last_saved_at = CASE WHEN local_revision = ? AND ? = 1 THEN ? ELSE last_saved_at END
    WHERE local_id = ? AND (server_id IS NULL OR server_id = ?)`,
    [
      entry._id,
      expectedRevision, matches, entry.title ?? "",
      expectedRevision, matches, entry.scriptureRef ?? null,
      expectedRevision, matches, JSON.stringify(entry.content ?? {}),
      expectedRevision, matches, JSON.stringify(entry.tags ?? []),
      entry.version ?? 1,
      expectedRevision, matches,
      matches, entry.version ?? 1,
      expectedRevision, matches, entry.updatedAt ?? null,
      expectedRevision, matches, entry.lastSavedAt ?? entry.updatedAt ?? null,
      localId, entry._id,
    ]
  );
  return getLocalJournal(localId);
}

/** Persist a 409 only if the user still has an ordinary update to resolve. */
export async function markJournalConflict(localId: string, serverId: string) {
  await initDb();
  const db = await getDb();
  await db.runAsync(
    `UPDATE journals SET sync_status = 'conflict', local_revision = local_revision + 1
     WHERE local_id = ? AND server_id = ? AND sync_status = 'pending_update'`,
    [localId, serverId]
  );
  return getLocalJournal(localId);
}

export async function applyServerConflictResolution(
  localId: string,
  payload: Partial<JournalEntry>,
  serverVersion: number
) {
  await initDb();
  const db = await getDb();
  const now = new Date().toISOString();
  await db.runAsync(
    `UPDATE journals SET title = ?, scripture_ref = ?, content_json = ?, tags_json = ?,
      version = ?, sync_status = 'synced', updated_at = ?, last_saved_at = ?,
      local_revision = local_revision + 1
     WHERE local_id = ?`,
    [
      payload.title ?? "", payload.scriptureRef ?? null,
      JSON.stringify(payload.content ?? {}), JSON.stringify(payload.tags ?? []),
      serverVersion, now, now, localId,
    ]
  );
  return getLocalJournal(localId);
}

/** Acknowledge status-only operations such as delete without touching the draft fields. */
export async function acknowledgeJournalStatus(
  localId: string,
  expectedRevision: number,
  expectedStatus: string,
  fields: { syncStatus: string; deleted?: boolean; version?: number }
) {
  await initDb();
  const db = await getDb();
  const sets = ["sync_status = ?"];
  const values: any[] = [fields.syncStatus];
  if (fields.deleted !== undefined) {
    sets.push("deleted = ?");
    values.push(fields.deleted ? 1 : 0);
  }
  if (fields.version !== undefined) {
    sets.push("version = ?");
    values.push(fields.version);
  }
  values.push(localId, expectedRevision, expectedStatus);
  await db.runAsync(
    `UPDATE journals SET ${sets.join(", ")} WHERE local_id = ? AND local_revision = ? AND sync_status = ?`,
    values
  );
}

export async function deleteLocalJournalIfCurrent(
  localId: string,
  expectedRevision: number,
  expectedStatus: string
) {
  await initDb();
  const db = await getDb();
  await db.runAsync(
    "DELETE FROM journals WHERE local_id = ? AND local_revision = ? AND sync_status = ?",
    [localId, expectedRevision, expectedStatus]
  );
}

export async function deleteLocalJournal(localId: string) {
  await initDb();
  const db = await getDb();
  await db.runAsync("DELETE FROM journals WHERE local_id = ?", [localId]);
}

export async function getPendingLocalJournals() {
  await initDb();
  const db = await getDb();
  const rows = await db.getAllAsync<LocalJournalRow>(
    "SELECT * FROM journals WHERE sync_status IS NOT NULL AND sync_status != ?",
    ["synced"]
  );
  return rows.map(mapRowToEntry);
}

export async function savePlanDays(days: LocalPlanDay[]) {
  if (!days.length) return;
  await initDb();
  const db = await getDb();
  await db.execAsync("BEGIN TRANSACTION");
  try {
    for (const day of days) {
      await db.runAsync(
        `INSERT INTO plan_days (year, month, date, order_num, verse, is_sermon_notes)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(year, month, date) DO UPDATE SET
           order_num=excluded.order_num,
           verse=excluded.verse,
           is_sermon_notes=excluded.is_sermon_notes`,
        [
          day.year,
          day.month,
          day.date,
          day.order,
          day.verse,
          day.isSermonNotes ? 1 : 0,
        ]
      );
    }
    await db.execAsync("COMMIT");
  } catch (err) {
    await db.execAsync("ROLLBACK");
    throw err;
  }
}

export async function getPlanDaysByYear(year: number): Promise<LocalPlanDay[]> {
  await initDb();
  const db = await getDb();
  const rows = await db.getAllAsync<{
    year: number;
    month: string;
    date: number;
    order_num: number;
    verse: string;
    is_sermon_notes: number;
  }>(
    "SELECT year, month, date, order_num, verse, is_sermon_notes FROM plan_days WHERE year = ?",
    [year]
  );
  return rows.map((row) => ({
    year: row.year,
    month: row.month,
    date: row.date,
    order: row.order_num,
    verse: row.verse,
    isSermonNotes: row.is_sermon_notes === 1,
  }));
}

export async function clearLocalJournals() {
  await initDb();
  const db = await getDb();
  await db.runAsync("DELETE FROM journals");
}
