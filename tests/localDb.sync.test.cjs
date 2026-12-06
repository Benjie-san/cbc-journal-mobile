const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const ts = require("typescript");
const { DatabaseSync } = require("node:sqlite");

const source = fs.readFileSync(path.join("src", "db", "localDb.ts"), "utf8");
const code = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText;
const storeSource = fs.readFileSync(path.join("src", "store", "journalStore.ts"), "utf8");
const storeCode = ts.transpileModule(storeSource, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText;

function loadDb(legacy = true, options = {}) {
  const database = new DatabaseSync(":memory:");
  let failRevisionMigrationOnce = options.failRevisionMigrationOnce === true;
  if (legacy) {
    database.exec(`CREATE TABLE journals (
      local_id TEXT PRIMARY KEY, server_id TEXT, title TEXT, scripture_ref TEXT,
      passage_ref TEXT, content_json TEXT, tags_json TEXT, deleted INTEGER DEFAULT 0,
      version INTEGER DEFAULT 1, sync_status TEXT, last_saved_at TEXT,
      created_at TEXT, updated_at TEXT
    )`);
  }
  const wrapper = {
    async execAsync(sql) {
      if (failRevisionMigrationOnce && sql.includes("ADD COLUMN local_revision")) {
        failRevisionMigrationOnce = false;
        throw new Error("temporary migration lock");
      }
      database.exec(sql);
    },
    async runAsync(sql, params = []) { return database.prepare(sql).run(...params); },
    async getAllAsync(sql, params = []) { return database.prepare(sql).all(...params); },
    async getFirstAsync(sql, params = []) { return database.prepare(sql).get(...params); },
  };
  const module = { exports: {} };
  vm.runInNewContext(code, {
    module,
    exports: module.exports,
    require(name) {
      if (name === "expo-sqlite") return { openDatabaseAsync: async () => wrapper };
      if (name === "../types/Journal") return {};
      throw new Error(`Unexpected import ${name}`);
    },
    Date,
    Math,
    JSON,
  }, { filename: "localDb.js" });
  return { db: module.exports, database };
}

const row = (fields = {}) => ({
  local_id: "local-a",
  server_id: "server-a",
  title: "Local title",
  scripture_ref: "John 1:1",
  passage_ref: "John 1",
  content_json: JSON.stringify({ question: "local", observation: "", application: "", prayer: "" }),
  tags_json: JSON.stringify(["local"]),
  deleted: 0,
  version: 7,
  sync_status: "pending_update",
  last_saved_at: "2026-01-01T00:00:00.000Z",
  created_at: "2026-01-01T00:00:00.000Z",
  updated_at: "2026-01-02T00:00:00.000Z",
  local_revision: 2,
  ...fields,
});

function insert(db, value) {
  db.prepare(`INSERT INTO journals (
    local_id, server_id, title, scripture_ref, passage_ref, content_json, tags_json,
    deleted, version, sync_status, last_saved_at, created_at, updated_at, local_revision
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(value.local_id, value.server_id, value.title, value.scripture_ref, value.passage_ref,
      value.content_json, value.tags_json, value.deleted, value.version, value.sync_status,
      value.last_saved_at, value.created_at, value.updated_at, value.local_revision);
}

function loadStore(localDb, api) {
  const zustand = {
    create: (initializer) => {
      let state;
      const set = (next) => { state = { ...state, ...(typeof next === "function" ? next(state) : next) }; };
      const get = () => state;
      state = initializer(set, get);
      return { getState: get, setState: set };
    },
  };
  const imports = {
    zustand,
    "../api/client": api,
    "../firebase/config": { auth: { currentUser: null } },
    "../types/Journal": {},
    "../db/localDb": localDb,
    "./streakStore": { useStreakStore: { getState: () => ({ async recalculateFromEntries() {}, async recordEntry() {} }) } },
    "../storage/secureStorage": { async getSecureItem() { return "test-token"; }, async setSecureItem() {} },
  };
  const module = { exports: {} };
  vm.runInNewContext(storeCode, {
    module,
    exports: module.exports,
    require(name) {
      if (!(name in imports)) throw new Error(`Unexpected import ${name}`);
      return imports[name];
    },
    console,
    Date,
    Promise,
    setTimeout,
    clearTimeout,
  }, { filename: "journalStore.js" });
  return module.exports.useJournalStore;
}

const serverEntry = (fields = {}) => ({
  _id: "server-a",
  title: "Server title",
  scriptureRef: "John 1:2",
  content: { question: "server", observation: "", application: "", prayer: "" },
  tags: ["server"],
  deleted: false,
  version: 8,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-03T00:00:00.000Z",
  ...fields,
});

test("legacy schema migrates once under concurrent initialization", async () => {
  const { db, database } = loadDb(true);
  try {
    const legacy = row({
      title: "Existing entry",
      content_json: JSON.stringify({ question: "kept question", observation: "kept observation", application: "kept application", prayer: "kept prayer" }),
      tags_json: JSON.stringify(["kept-tag"]),
      version: 6,
      deleted: 1,
    });
    database.prepare(`INSERT INTO journals (
      local_id, server_id, title, scripture_ref, passage_ref, content_json, tags_json,
      deleted, version, sync_status, last_saved_at, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(legacy.local_id, legacy.server_id, legacy.title, legacy.scripture_ref, legacy.passage_ref,
        legacy.content_json, legacy.tags_json, legacy.deleted, legacy.version, legacy.sync_status,
        legacy.last_saved_at, legacy.created_at, legacy.updated_at);
    await Promise.all([db.initDb(), db.initDb(), db.initDb()]);
    const columns = database.prepare("PRAGMA table_info(journals)").all().map((column) => column.name);
    assert.ok(columns.includes("local_revision"));
    assert.equal(columns.filter((name) => name === "local_revision").length, 1);
    const migrated = database.prepare("SELECT * FROM journals WHERE local_id = ?").get(legacy.local_id);
    assert.equal(migrated.local_revision, 0);
    assert.equal(migrated.title, legacy.title);
    assert.equal(migrated.content_json, legacy.content_json);
    assert.equal(migrated.tags_json, legacy.tags_json);
    assert.equal(migrated.version, legacy.version);
    assert.equal(migrated.deleted, legacy.deleted);
  } finally { database.close(); }
});

test("failed initialization clears its cached promise so additive migration can retry", async () => {
  const { db, database } = loadDb(true, { failRevisionMigrationOnce: true });
  try {
    await assert.rejects(db.initDb(), /temporary migration lock/);
    await db.initDb();
    const columns = database.prepare("PRAGMA table_info(journals)").all();
    assert(columns.some((column) => column.name === "local_revision"));
  } finally { database.close(); }
});

test("conditional SQLite acknowledgements preserve newer revisions and advance only the base version", async () => {
  const { db, database } = loadDb(false);
  try {
    await db.initDb();
    insert(database, row());
    await db.acknowledgeJournalWrite("local-a", 1, "pending_update", serverEntry());
    let saved = database.prepare("SELECT * FROM journals WHERE local_id = ?").get("local-a");
    assert.equal(saved.title, "Local title");
    assert.equal(saved.sync_status, "pending_update");
    assert.equal(saved.version, 8, "successful PUT advances base version despite a newer local draft");

    await db.acknowledgeJournalWrite("local-a", 2, "pending_update", serverEntry());
    saved = database.prepare("SELECT * FROM journals WHERE local_id = ?").get("local-a");
    assert.equal(saved.title, "Server title");
    assert.equal(saved.sync_status, "synced");
    assert.equal(saved.version, 8);
  } finally { database.close(); }
});

test("create replay attaches identity without overwriting a changed draft and detects server divergence", async () => {
  const { db, database } = loadDb(false);
  try {
    await db.initDb();
    insert(database, row({ local_id: "local-create", server_id: null, sync_status: "pending_create", local_revision: 3 }));
    const created = serverEntry({ _id: "server-create", content: { question: "old", observation: "", application: "", prayer: "" } });
    await db.acknowledgeJournalCreate("local-create", 2, created, true);
    let saved = database.prepare("SELECT * FROM journals WHERE local_id = ?").get("local-create");
    assert.equal(saved.server_id, "server-create");
    assert.equal(saved.title, "Local title");
    assert.equal(saved.sync_status, "pending_update");

    await db.acknowledgeJournalCreate("local-create", 3, created, false);
    saved = database.prepare("SELECT * FROM journals WHERE local_id = ?").get("local-create");
    assert.equal(saved.title, "Local title");
    assert.equal(saved.sync_status, "conflict");
  } finally { database.close(); }
});

test("restore acknowledgement retains local content while advancing restored state and version", async () => {
  const { db, database } = loadDb(false);
  try {
    await db.initDb();
    insert(database, row({
      deleted: 1,
      sync_status: "pending_restore",
      local_revision: 4,
      version: 8,
      title: "Current local restore draft",
    }));
    await db.acknowledgeJournalRestore(
      "local-a",
      4,
      serverEntry({ title: "Older server draft", deleted: false }),
      false
    );
    const saved = database.prepare("SELECT * FROM journals WHERE local_id = ?").get("local-a");
    assert.equal(saved.title, "Current local restore draft");
    assert.equal(saved.deleted, 0, "successful restore clears the local trash state");
    assert.equal(saved.version, 8);
    assert.equal(saved.sync_status, "pending_update");
  } finally { database.close(); }
});

test("restore with remote version advance stores a conflict instead of overwriting unseen content", async () => {
  const { db, database } = loadDb(false);
  try {
    await db.initDb();
    insert(database, row({
      deleted: 1,
      sync_status: "pending_restore",
      local_revision: 4,
      version: 7,
      title: "Private local draft B",
      content_json: JSON.stringify({ question: "B", observation: "", application: "", prayer: "" }),
    }));
    const restoredRemote = serverEntry({
      title: "Other-device draft A",
      content: { question: "A", observation: "", application: "", prayer: "" },
      version: 8,
      deleted: false,
    });

    const persisted = await db.acknowledgeJournalRestore("local-a", 4, restoredRemote, false);
    const saved = database.prepare("SELECT * FROM journals WHERE local_id = ?").get("local-a");
    assert.equal(saved.title, "Private local draft B");
    assert.equal(JSON.parse(saved.content_json).question, "B");
    assert.equal(saved.version, 8);
    assert.equal(saved.deleted, 0);
    assert.equal(saved.sync_status, "conflict");
    assert.equal(persisted.syncStatus, "conflict");

    await db.updateLocalJournal("local-a", { title: "Edited after conflict", content: { question: "C" } }, "pending_restore");
    assert.equal(database.prepare("SELECT sync_status FROM journals WHERE local_id = ?").get("local-a").sync_status, "conflict");
    await db.updateLocalJournal("local-a", { title: "User chose restore intent", deleted: false }, "pending_restore", { explicitIntent: true });
    assert.equal(database.prepare("SELECT sync_status FROM journals WHERE local_id = ?").get("local-a").sync_status, "pending_restore");
  } finally { database.close(); }
});

test("pull hydration matches a dirty clientId row and leaves it untouched", async () => {
  const { db, database } = loadDb(false);
  try {
    await db.initDb();
    insert(database, row({ local_id: "local-client", server_id: null, sync_status: "pending_create", local_revision: 1 }));
    await db.upsertJournalFromServer(serverEntry({ _id: "server-client", clientId: "local-client" }));
    const rows = database.prepare("SELECT * FROM journals").all();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].local_id, "local-client");
    assert.equal(rows[0].server_id, null);
    assert.equal(rows[0].title, "Local title");
    assert.equal(rows[0].sync_status, "pending_create");
  } finally { database.close(); }
});

test("background hydration cannot replace a newer acknowledged server version", async () => {
  const { db, database } = loadDb(false);
  try {
    await db.initDb();
    insert(database, row({
      title: "Keep Mine v9",
      version: 9,
      sync_status: "synced",
      local_revision: 5,
    }));
    await db.upsertJournalFromServer(serverEntry({
      title: "Delayed GET v8",
      version: 8,
    }));
    let saved = database.prepare("SELECT * FROM journals WHERE local_id = ?").get("local-a");
    assert.equal(saved.title, "Keep Mine v9");
    assert.equal(saved.version, 9);

    await db.upsertJournalFromServer(serverEntry({
      title: "Explicit historical restore",
      version: 4,
    }), true);
    saved = database.prepare("SELECT * FROM journals WHERE local_id = ?").get("local-a");
    assert.equal(saved.title, "Explicit historical restore");
    assert.equal(saved.version, 4);

    insert(database, row({
      local_id: "local-clean-newer",
      server_id: "server-clean-newer",
      title: "Newer clean row",
      version: 12,
      sync_status: "synced",
      local_revision: 9,
    }));
    await db.upsertJournalFromServer(serverEntry({
      _id: "server-clean-newer",
      title: "Stale forced restore",
      version: 4,
    }), true, 8);
    const protectedClean = database.prepare("SELECT * FROM journals WHERE local_id = ?").get("local-clean-newer");
    assert.equal(protectedClean.title, "Newer clean row");
    assert.equal(protectedClean.version, 12);
  } finally { database.close(); }
});

test("a deleted row cannot be recreated by a late conditional acknowledgement", async () => {
  const { db, database } = loadDb(false);
  try {
    await db.initDb();
    insert(database, row());
    await db.deleteLocalJournal("local-a");
    await db.acknowledgeJournalWrite("local-a", 2, "pending_update", serverEntry());
    assert.equal(database.prepare("SELECT * FROM journals").all().length, 0);
  } finally { database.close(); }
});

test("the real store scrubs and removes a permanent-delete marker without reinserting its GET result", async () => {
  const { db, database } = loadDb(false);
  const deletes = [];
  const posts = [];
  const remote = serverEntry({ _id: "server-a", clientId: "local-a" });
  try {
    await db.initDb();
    insert(database, row({ local_id: "local-a", server_id: null, deleted: 1, sync_status: "pending_create", local_revision: 3 }));
    const api = {
      async apiGet(url) { return url === "/journals" ? [remote] : []; },
      async apiDelete(url) { deletes.push(url); },
      async apiPost(...args) { posts.push(args); throw new Error("unexpected POST"); },
      async apiPut() { throw new Error("unexpected PUT"); },
    };
    const store = loadStore(db, api);
    await store.getState().loadTrash();
    await store.getState().permanentDelete("local-a");
    const marker = database.prepare("SELECT * FROM journals WHERE local_id = ?").get("local-a");
    assert.equal(marker.title, "");
    assert.equal(marker.scripture_ref, null);
    assert.equal(marker.passage_ref, null);
    assert.deepEqual(JSON.parse(marker.content_json), { question: "", observation: "", application: "", prayer: "" });
    assert.deepEqual(JSON.parse(marker.tags_json), []);
    assert.equal(marker.sync_status, "pending_permanent_delete");
    assert.equal(store.getState().trash.length, 0);

    await store.getState().syncJournals();

    assert.deepEqual(deletes, ["/journals/server-a/permanent"]);
    assert.equal(posts.length, 0);
    assert.equal(database.prepare("SELECT COUNT(*) AS count FROM journals").get().count, 0);
    assert.equal(store.getState().trash.length, 0);
  } finally { database.close(); }
});

test("explicit history replacement keeps the local row identity so the next edit persists", async () => {
  const { db, database } = loadDb(false);
  const api = {
    async apiGet() { return []; },
    async apiDelete() {},
    async apiPost() { return {}; },
    async apiPut() { return {}; },
  };
  try {
    await db.initDb();
    insert(database, row({ sync_status: "synced", local_revision: 5 }));
    const store = loadStore(db, api);
    await store.getState().loadJournals();
    await store.getState().replaceJournal(serverEntry({
      title: "Restored historical version",
      version: 4,
      deleted: false,
    }));

    const afterRestore = database.prepare("SELECT * FROM journals WHERE local_id = ?").get("local-a");
    assert.equal(afterRestore.local_revision, 6);
    assert.equal(store.getState().journals[0].localId, "local-a");
    assert.equal(store.getState().journals[0].serverId, "server-a");

    await store.getState().updateJournal("server-a", { title: "Edited after restore" });
    const afterEdit = database.prepare("SELECT * FROM journals").all();
    assert.equal(afterEdit.length, 1);
    assert.equal(afterEdit[0].local_id, "local-a");
    assert.equal(afterEdit[0].title, "Edited after restore");
    assert.equal(afterEdit[0].sync_status, "pending_update");

    await db.upsertJournalFromServer(serverEntry({
      title: "Stale queued restore",
      version: 3,
    }), true, 6);
    const guarded = database.prepare("SELECT * FROM journals WHERE local_id = ?").get("local-a");
    assert.equal(guarded.title, "Edited after restore", "an old explicit restore revision cannot replace a later edit");
  } finally { database.close(); }
});

test("unchanged and repeated journal saves preserve the complete SQLite row", async () => {
  const { db, database } = loadDb(false);
  const api = {
    async apiGet() { return []; }, async apiDelete() {},
    async apiPost() { return {}; }, async apiPut() { return {}; },
  };
  try {
    await db.initDb();
    insert(database, row({ sync_status: "synced", local_revision: 5 }));
    const store = loadStore(db, api);
    await store.getState().loadJournals();
    const initial = database.prepare("SELECT * FROM journals WHERE local_id = ?").get("local-a");
    const entry = store.getState().journals[0];

    await store.getState().updateJournal(entry._id, {
      title: entry.title,
      scriptureRef: entry.scriptureRef,
      passageRef: entry.passageRef,
      tags: entry.tags,
      content: entry.content,
    });
    assert.deepEqual(database.prepare("SELECT * FROM journals WHERE local_id = ?").get("local-a"), initial);

    await store.getState().updateJournal(entry._id, { title: "Edited title" });
    const afterEdit = database.prepare("SELECT * FROM journals WHERE local_id = ?").get("local-a");
    assert.equal(afterEdit.title, "Edited title");
    assert.equal(afterEdit.sync_status, "pending_update");
    assert.equal(afterEdit.local_revision, initial.local_revision + 1);

    await store.getState().updateJournal(entry._id, { title: "Edited title" });
    assert.deepEqual(database.prepare("SELECT * FROM journals WHERE local_id = ?").get("local-a"), afterEdit);
  } finally { database.close(); }
});
