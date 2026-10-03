const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const ts = require("typescript");

const storeSource = fs.readFileSync(
  path.join("tests", "..", "src", "store", "journalStore.ts"),
  "utf8"
);
const storeCode = ts.transpileModule(storeSource, {
  compilerOptions: {
    module: ts.ModuleKind.CommonJS,
    target: ts.ScriptTarget.ES2020,
  },
}).outputText;

function createHarness() {
  const localRows = new Map();
  const calls = { puts: [], gets: [], posts: [] };
  let conflictOnce = false;
  let serverEntries = [];

  const clone = (value) => JSON.parse(JSON.stringify(value));
  const database = {
    async initDb() {},
    async getPendingLocalJournals() {
      return [...localRows.values()]
        .filter((entry) => entry.syncStatus && entry.syncStatus !== "synced")
        .map(clone);
    },
    async getLocalJournals(deleted = false) {
      return [...localRows.values()]
        .filter((entry) => entry.deleted === deleted)
        .map(clone);
    },
    async updateLocalJournalMeta(localId, fields) {
      const entry = [...localRows.values()].find((row) => row.localId === localId);
      if (entry) Object.assign(entry, fields);
    },
    async updateLocalJournal(localId, fields, syncStatus) {
      const entry = [...localRows.values()].find((row) => row.localId === localId);
      if (entry) Object.assign(entry, fields, { syncStatus });
    },
    async upsertJournalFromServer(serverEntry) {
      const existing = [...localRows.values()].find(
        (entry) => entry.serverId === serverEntry._id
      );
      const entry = {
        ...serverEntry,
        localId: existing?.localId ?? serverEntry._id,
        serverId: serverEntry._id,
        passageRef: existing?.passageRef,
        syncStatus: "synced",
      };
      localRows.set(entry.localId, entry);
    },
    async deleteLocalJournal(localId) {
      localRows.delete(localId);
    },
    async createLocalJournal() {},
    async updateLocalJournalPassageRef() {},
  };

  const api = {
    async apiPost(url, body) {
      calls.posts.push({ url, body: clone(body) });
      return {};
    },
    async apiPut(url, body) {
      calls.puts.push({ url, body: clone(body) });
      if (conflictOnce) {
        conflictOnce = false;
        const error = new Error("version conflict");
        error.status = 409;
        error.data = {
          error: "VERSION_CONFLICT",
          serverVersion: 8,
          serverEntry: clone(serverEntries[0]),
        };
        throw error;
      }
      const updated = { ...serverEntries[0], ...body, version: 9 };
      serverEntries = [updated, ...serverEntries.slice(1)];
      return clone(updated);
    },
    async apiGet(url) {
      calls.gets.push(url);
      return url === "/journals" ? serverEntries.map(clone) : [];
    },
    async apiDelete() {},
  };

  const streak = {
    getState: () => ({
      async recalculateFromEntries() {},
      async recordEntry() {},
    }),
  };
  const secureStorage = {
    async getSecureItem() { return "test-token"; },
    async setSecureItem() {},
  };
  const firebase = { auth: { currentUser: null } };
  const zustand = {
    create: (initializer) => {
      let state;
      const set = (next) => {
        state = { ...state, ...(typeof next === "function" ? next(state) : next) };
      };
      const get = () => state;
      state = initializer(set, get);
      return { getState: get, setState: set };
    },
  };

  const imports = {
    zustand,
    "../api/client": api,
    "../firebase/config": firebase,
    "../types/Journal": {},
    "../db/localDb": database,
    "./streakStore": { useStreakStore: streak },
    "../storage/secureStorage": secureStorage,
  };
  const module = { exports: {} };
  const context = {
    module,
    exports: module.exports,
    require(name) {
      if (!(name in imports)) throw new Error(`Unexpected import: ${name}`);
      return imports[name];
    },
    console,
    setTimeout,
    clearTimeout,
    Date,
    Promise,
  };
  vm.runInNewContext(storeCode, context, { filename: "journalStore.js" });

  return {
    store: module.exports.useJournalStore,
    localRows,
    calls,
    setServerEntries(entries) { serverEntries = entries.map(clone); },
    triggerConflict() { conflictOnce = true; },
  };
}

const localConflict = {
  _id: "server-1",
  localId: "local-1",
  serverId: "server-1",
  title: "Local title",
  scriptureRef: "John 1:1",
  passageRef: "John 1",
  content: { question: "mine?", observation: "mine", application: "mine", prayer: "mine" },
  tags: ["local"],
  deleted: false,
  version: 7,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-02T00:00:00.000Z",
  syncStatus: "pending_update",
};
const serverConflict = {
  _id: "server-1",
  title: "Server title",
  scriptureRef: "John 1:2",
  content: { question: "theirs?", observation: "theirs", application: "theirs", prayer: "theirs" },
  tags: ["server"],
  deleted: false,
  version: 8,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-03T00:00:00.000Z",
  syncStatus: "synced",
};
const unrelatedServer = {
  ...serverConflict,
  _id: "server-2",
  title: "Unrelated server journal",
  version: 2,
};
const secondLocalConflict = {
  ...localConflict,
  _id: "server-3",
  localId: "local-3",
  serverId: "server-3",
  title: "Second local conflict",
  content: { question: "second local", observation: "", application: "", prayer: "" },
  tags: ["second-local"],
  syncStatus: "conflict",
};
const secondServerConflict = {
  ...serverConflict,
  _id: "server-3",
  title: "Second server conflict",
};
const assertJsonEqual = (actual, expected) =>
  assert.deepEqual(JSON.parse(JSON.stringify(actual)), expected);

test("sync preserves conflicts across pulls and reload, while keeping explicit resolution", async () => {
  const harness = createHarness();
  harness.localRows.set(localConflict.localId, { ...localConflict });
  harness.setServerEntries([serverConflict, unrelatedServer]);
  harness.triggerConflict();

  await harness.store.getState().syncJournals();
  const firstConflict = harness.store.getState().conflict;
  assertJsonEqual(firstConflict.clientPayload, {
    title: localConflict.title,
    scriptureRef: localConflict.scriptureRef,
    content: localConflict.content,
    tags: localConflict.tags,
  });
  assert.equal(harness.localRows.get(localConflict.localId).syncStatus, "conflict");
  assert.equal(harness.store.getState().journals.find((entry) => entry._id === "server-2").title,
    "Unrelated server journal");

  await harness.store.getState().syncJournals();
  assert.equal(harness.calls.puts.length, 1, "persisted conflicts must not be uploaded again");
  assert.equal(harness.localRows.get(localConflict.localId).title, localConflict.title);
  assert.deepEqual(harness.localRows.get(localConflict.localId).content, localConflict.content);
  assert.deepEqual(harness.localRows.get(localConflict.localId).tags, localConflict.tags);
  assert.equal(harness.localRows.get(localConflict.localId).version, localConflict.version);
  assert.equal(harness.localRows.get(localConflict.localId).passageRef, localConflict.passageRef);

  harness.localRows.set(secondLocalConflict.localId, { ...secondLocalConflict });
  const reloaded = createHarness();
  for (const [id, entry] of harness.localRows) reloaded.localRows.set(id, { ...entry });
  reloaded.setServerEntries([serverConflict, secondServerConflict, unrelatedServer]);
  await reloaded.store.getState().loadJournals();
  await reloaded.store.getState().syncJournals();
  const restoredConflict = reloaded.store.getState().conflict;
  assert.equal(restoredConflict.id, "server-1");
  assert.equal(restoredConflict.serverVersion, serverConflict.version);
  assert.equal(restoredConflict.serverEntry.title, serverConflict.title);
  assert.equal(restoredConflict.clientPayload.title, localConflict.title);
  assert.deepEqual(restoredConflict.clientPayload.content, localConflict.content);
  assert.equal(reloaded.calls.puts.length, 0, "a reloaded conflict must not be uploaded");
  assert.equal(reloaded.localRows.get(localConflict.localId).title, localConflict.title);
  assert.equal(reloaded.localRows.get(secondLocalConflict.localId).title, secondLocalConflict.title);
  assert.equal(reloaded.localRows.get(secondLocalConflict.localId).syncStatus, "conflict");
  assert.equal(reloaded.store.getState().journals.find((entry) => entry._id === "server-2").title,
    "Unrelated server journal");

  reloaded.store.getState().applyServerEntry(
    restoredConflict.id,
    restoredConflict.serverEntry,
    restoredConflict.serverVersion
  );
  await Promise.resolve();
  assert.equal(reloaded.store.getState().conflict, null);
  assert.equal(reloaded.localRows.get(localConflict.localId).syncStatus, "synced");
  assert.equal(reloaded.localRows.get(localConflict.localId).title, serverConflict.title);
  assert.deepEqual(reloaded.localRows.get(localConflict.localId).content, serverConflict.content);
});

test("a persisted conflict survives its first sync in a fresh store", async () => {
  const harness = createHarness();
  harness.localRows.set(localConflict.localId, {
    ...localConflict,
    syncStatus: "conflict",
  });
  harness.setServerEntries([serverConflict, unrelatedServer]);

  await harness.store.getState().syncJournals();

  assert.equal(harness.calls.puts.length, 0);
  assert.equal(harness.localRows.get(localConflict.localId).syncStatus, "conflict");
  assert.equal(harness.localRows.get(localConflict.localId).title, localConflict.title);
  assert.deepEqual(harness.localRows.get(localConflict.localId).content, localConflict.content);
  assert.equal(harness.localRows.get(localConflict.localId).version, localConflict.version);
  assert.equal(harness.store.getState().conflict.serverVersion, serverConflict.version);
  assert.equal(harness.store.getState().journals.find((entry) => entry._id === "server-2").title,
    "Unrelated server journal");
});

test("Keep Mine resolution clears the active conflict after the explicit server update", async () => {
  const harness = createHarness();
  harness.localRows.set(localConflict.localId, { ...localConflict, syncStatus: "conflict" });
  harness.setServerEntries([serverConflict]);
  await harness.store.getState().syncJournals();
  const conflict = harness.store.getState().conflict;

  await harness.store.getState().resolveConflictKeepMine(
    conflict.id,
    conflict.clientPayload,
    conflict.serverVersion
  );
  assert.equal(harness.calls.puts.length, 1);
  assert.equal(harness.calls.puts[0].body.baseVersion, serverConflict.version);
  assert.equal(harness.store.getState().conflict, null);
  assert.equal(harness.localRows.get(localConflict.localId).syncStatus, "synced");
  assert.equal(harness.localRows.get(localConflict.localId).version, 9);
  assert.deepEqual(harness.localRows.get(localConflict.localId).content, localConflict.content);
});
