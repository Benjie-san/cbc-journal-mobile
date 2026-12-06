const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const ts = require("typescript");
const clone = (value) => JSON.parse(JSON.stringify(value));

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
  let postImplementation;
  let putImplementation;
  let getImplementation;
  let deleteImplementation;
  let localGetImplementation;

  const clone = (value) => JSON.parse(JSON.stringify(value));
  const database = {
    async initDb() {},
    async getPendingLocalJournals() {
      return [...localRows.values()]
        .filter((entry) => entry.syncStatus && entry.syncStatus !== "synced")
        .map(clone);
    },
    async getLocalJournals(deleted = false) {
      if (localGetImplementation) return localGetImplementation(deleted);
      return [...localRows.values()]
        .filter((entry) => entry.deleted === deleted)
        .map(clone);
    },
    async updateLocalJournalMeta(localId, fields) {
      const entry = [...localRows.values()].find((row) => row.localId === localId);
      if (entry) Object.assign(entry, fields, { localRevision: (entry.localRevision ?? 0) + 1 });
    },
    async updateLocalJournal(localId, fields, syncStatus, options = {}) {
      const entry = [...localRows.values()].find((row) => row.localId === localId);
      if (entry) Object.assign(entry, fields, {
        syncStatus: entry.syncStatus === "conflict" && !(options.explicitIntent && ["pending_delete", "pending_restore", "pending_permanent_delete"].includes(syncStatus)) ? "conflict" :
          syncStatus === "pending_create" && entry.serverId ? "pending_update" : syncStatus,
        localRevision: (entry.localRevision ?? 0) + 1,
      });
      return entry && clone(entry);
    },
    async upsertJournalFromServer(serverEntry, force = false) {
      const existing = [...localRows.values()].find(
        (entry) => entry.serverId === serverEntry._id ||
          (serverEntry.clientId && entry.localId === serverEntry.clientId)
      );
      if (existing && !force && existing.syncStatus && existing.syncStatus !== "synced") return;
      if (existing && !force && (serverEntry.version ?? 1) < (existing.version ?? 1)) return;
      const entry = {
        ...serverEntry,
        localId: existing?.localId ?? serverEntry._id,
        serverId: serverEntry._id,
        passageRef: existing?.passageRef,
        syncStatus: "synced",
      };
      localRows.set(entry.localId, entry);
    },
    async acknowledgeJournalCreate(localId, expectedRevision, serverEntry, matches) {
      const entry = localRows.get(localId);
      if (!entry || (entry.serverId && entry.serverId !== serverEntry._id)) return;
      entry.serverId = serverEntry._id;
      entry.version = serverEntry.version;
      if (entry.syncStatus === "pending_delete" || entry.syncStatus === "pending_permanent_delete") return;
      if (entry.deleted) entry.syncStatus = "pending_delete";
      else if (!matches) entry.syncStatus = "conflict";
      else if ((entry.localRevision ?? 0) === expectedRevision) {
        Object.assign(entry, serverEntry, { localId, serverId: serverEntry._id, syncStatus: "synced" });
      } else if (entry.syncStatus === "pending_create") entry.syncStatus = "pending_update";
      entry.createdAt ??= serverEntry.createdAt;
    },
    async acknowledgeJournalWrite(localId, expectedRevision, expectedStatus, serverEntry) {
      const entry = localRows.get(localId);
      if (!entry || (entry.serverId && entry.serverId !== serverEntry._id) ||
        ![expectedStatus, "pending_update", "pending_delete", "pending_restore", "pending_permanent_delete"].includes(entry.syncStatus)) return;
      entry.version = serverEntry.version;
      if ((entry.localRevision ?? 0) !== expectedRevision || entry.syncStatus !== expectedStatus) return;
      const passageRef = entry.passageRef;
      Object.assign(entry, serverEntry, { localId, serverId: serverEntry._id, passageRef, syncStatus: "synced" });
    },
    async acknowledgeJournalRestore(localId, expectedRevision, serverEntry, matches) {
      const entry = localRows.get(localId);
      if (!entry || (entry.serverId && entry.serverId !== serverEntry._id)) return;
      const knownVersion = entry.version;
      entry.serverId = serverEntry._id;
      entry.version = serverEntry.version;
      if (["pending_delete", "pending_permanent_delete"].includes(entry.syncStatus)) return;
      if ((entry.localRevision ?? 0) === expectedRevision && matches) {
        Object.assign(entry, serverEntry, { localId, serverId: serverEntry._id, syncStatus: "synced" });
      } else if (!matches && serverEntry.version !== knownVersion) entry.syncStatus = "conflict";
      else if (entry.syncStatus !== "conflict") entry.syncStatus = "pending_update";
      if (entry.syncStatus !== "pending_delete" && entry.syncStatus !== "pending_permanent_delete") entry.deleted = false;
      return clone(entry);
    },
    async markJournalConflict(localId, serverId) {
      const entry = localRows.get(localId);
      if (entry && entry.serverId === serverId && entry.syncStatus === "pending_update") {
        entry.syncStatus = "conflict";
        entry.localRevision = (entry.localRevision ?? 0) + 1;
      }
      return entry && clone(entry);
    },
    async acknowledgeJournalStatus(localId, expectedRevision, expectedStatus, fields) {
      const entry = localRows.get(localId);
      if (entry && entry.localRevision === expectedRevision && entry.syncStatus === expectedStatus) Object.assign(entry, fields);
    },
    async deleteLocalJournal(localId) {
      localRows.delete(localId);
    },
    async deleteLocalJournalIfCurrent(localId, revision, status) {
      const row = localRows.get(localId);
      if (row && row.localRevision === revision && row.syncStatus === status) localRows.delete(localId);
    },
    async applyServerConflictResolution(localId, payload, serverVersion) {
      const row = localRows.get(localId);
      if (row) Object.assign(row, payload, { version: serverVersion, syncStatus: "synced", localRevision: (row.localRevision ?? 0) + 1 });
      return row && clone(row);
    },
    async getLocalJournal(localId) { const row = localRows.get(localId); return row && clone(row); },
    async createLocalJournal() {},
    async updateLocalJournalPassageRef() {},
  };

  const api = {
    async apiPost(url, body) {
      calls.posts.push({ url, body: clone(body) });
      if (postImplementation) return postImplementation(url, body);
      if (url === "/journals") return {
        ...body,
        _id: `server-${body.clientId}`,
        clientId: body.clientId,
        version: 1,
        deleted: false,
        createdAt: "2026-01-04T00:00:00.000Z",
        updatedAt: "2026-01-04T00:00:00.000Z",
      };
      return {};
    },
    async apiPut(url, body) {
      calls.puts.push({ url, body: clone(body) });
      if (putImplementation) return putImplementation(url, body);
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
      if (getImplementation) return getImplementation(url);
      return url === "/journals" ? serverEntries.map(clone) : [];
    },
    async apiDelete(...args) { calls.deletes ??= []; calls.deletes.push(args); if (deleteImplementation) return deleteImplementation(...args); },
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
    setPostImplementation(fn) { postImplementation = fn; },
    setPutImplementation(fn) { putImplementation = fn; },
    setGetImplementation(fn) { getImplementation = fn; },
    setDeleteImplementation(fn) { deleteImplementation = fn; },
    setLocalGetImplementation(fn) { localGetImplementation = fn; },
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
const deferred = () => {
  let resolve;
  let reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
};

function serverEntryFrom(payload, id, version = 1) {
  return {
    ...clone(payload),
    _id: id,
    clientId: payload.clientId,
    deleted: false,
    version,
    createdAt: "2026-01-04T00:00:00.000Z",
    updatedAt: "2026-01-04T00:00:00.000Z",
  };
}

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

test("an unchanged create acknowledgement marks the local entry synced", async () => {
  const harness = createHarness();
  const entry = { ...localConflict, _id: "local-create", localId: "local-create", serverId: undefined, syncStatus: "pending_create", localRevision: 0 };
  harness.localRows.set(entry.localId, clone(entry));
  await harness.store.getState().loadJournals();

  await harness.store.getState().syncJournals();

  const saved = harness.localRows.get(entry.localId);
  assert.equal(saved.syncStatus, "synced");
  assert.equal(saved.serverId, "server-local-create");
  assert.equal(saved.title, entry.title);
});

test("an edit during create survives a delayed acknowledgement and remains pending", async () => {
  const harness = createHarness();
  const entry = { ...localConflict, _id: "local-create-race", localId: "local-create-race", serverId: undefined, syncStatus: "pending_create", localRevision: 0 };
  harness.localRows.set(entry.localId, clone(entry));
  await harness.store.getState().loadJournals();
  const started = deferred();
  const response = deferred();
  harness.setPostImplementation(async (_url, body) => {
    started.resolve(clone(body));
    return response.promise;
  });

  const syncing = harness.store.getState().syncJournals();
  const submitted = await started.promise;
  await harness.store.getState().updateJournal(entry.localId, {
    title: "Edited while create was in flight",
    content: { ...entry.content, prayer: "new prayer" },
  });
  response.resolve(serverEntryFrom(submitted, "server-create-race"));
  await syncing;

  const saved = harness.localRows.get(entry.localId);
  assert.equal(saved.title, "Edited while create was in flight");
  assert.equal(saved.content.prayer, "new prayer");
  assert.equal(saved.serverId, "server-create-race");
  assert.equal(saved.syncStatus, "pending_update");
});

test("a delete during a create prevents a delayed mismatch from activating a conflict", async () => {
  const harness = createHarness();
  const entry = { ...localConflict, _id: "local-delete-create-race", localId: "local-delete-create-race", serverId: undefined, syncStatus: "pending_create", localRevision: 0 };
  harness.localRows.set(entry.localId, clone(entry));
  await harness.store.getState().loadJournals();
  const started = deferred();
  const response = deferred();
  harness.setPostImplementation(async (_url, body) => {
    started.resolve(clone(body));
    return response.promise;
  });
  harness.setGetImplementation(async () => { throw new Error("pull unavailable"); });

  const syncing = harness.store.getState().syncJournals();
  const submitted = await started.promise;
  await harness.store.getState().softDelete(entry.localId);
  response.resolve(serverEntryFrom({ ...submitted, title: "Different committed server draft" }, "server-delete-create-race"));
  await syncing;

  const saved = harness.localRows.get(entry.localId);
  assert.equal(saved.syncStatus, "pending_delete");
  assert.equal(saved.deleted, true);
  assert.equal(harness.store.getState().conflict, null);
});

test("a timed out create replay with an older server payload becomes an explicit conflict", async () => {
  const harness = createHarness();
  const entry = { ...localConflict, _id: "local-timeout", localId: "local-timeout", serverId: undefined, syncStatus: "pending_create", localRevision: 0 };
  harness.localRows.set(entry.localId, clone(entry));
  await harness.store.getState().loadJournals();
  const firstBody = deferred();
  let postCount = 0;
  harness.setPostImplementation(async (_url, body) => {
    postCount += 1;
    if (postCount === 1) {
      firstBody.resolve(clone(body));
      throw new Error("timeout after server commit");
    }
    return serverEntryFrom(await firstBody.promise, "server-timeout", 3);
  });
  await harness.store.getState().syncJournals();
  await harness.store.getState().updateJournal(entry.localId, {
    title: "Newer local draft after timeout",
    content: { ...entry.content, observation: "new observation" },
  });

  await harness.store.getState().syncJournals();

  const saved = harness.localRows.get(entry.localId);
  assert.equal(harness.localRows.size, 1, "replay must not make a duplicate local row");
  assert.equal(saved.title, "Newer local draft after timeout");
  assert.equal(saved.content.observation, "new observation");
  assert.equal(saved.serverId, "server-timeout");
  assert.equal(saved.syncStatus, "conflict");
  assert.equal(harness.store.getState().conflict.id, "server-timeout");
  assert.equal(harness.store.getState().conflict.clientPayload.title, "Newer local draft after timeout");
  assert.equal(harness.store.getState().conflict.clientPayload.content.observation, "new observation");
});

test("Keep Mine resolves a replay conflict addressed by its original local ID", async () => {
  const harness = createHarness();
  const entry = { ...localConflict, _id: "local-timeout-local-id", localId: "local-timeout-local-id", serverId: undefined, syncStatus: "pending_create", localRevision: 0 };
  harness.localRows.set(entry.localId, clone(entry));
  await harness.store.getState().loadJournals();
  let createCalls = 0;
  harness.setPostImplementation(async (_url, body) => {
    createCalls += 1;
    if (createCalls === 1) throw new Error("timeout after server commit");
    return serverEntryFrom({ ...body, title: "Older server draft" }, "server-timeout-local-id", 3);
  });
  await harness.store.getState().syncJournals();

  await harness.store.getState().updateJournal(entry.localId, { title: "Newer local draft" });
  await harness.store.getState().syncJournals();
  const conflict = harness.store.getState().conflict;
  assert.equal(conflict.id, "server-timeout-local-id");

  harness.setPutImplementation(async (url, body) => {
    assert.equal(url, "/journals/server-timeout-local-id");
    return { ...serverEntryFrom(body, "server-timeout-local-id", 9), version: 9 };
  });
  await harness.store.getState().resolveConflictKeepMine(
    entry.localId,
    conflict.clientPayload,
    conflict.serverVersion
  );

  assert.equal(harness.calls.puts.at(-1).url, "/journals/server-timeout-local-id");
  assert.equal(harness.store.getState().conflict, null);
  assert.equal(harness.localRows.get(entry.localId).syncStatus, "synced");
});

test("a PUT acknowledgement advances the base version but leaves a newer edit pending", async () => {
  const harness = createHarness();
  const entry = { ...localConflict, localRevision: 0 };
  harness.localRows.set(entry.localId, clone(entry));
  harness.setServerEntries([serverConflict]);
  await harness.store.getState().loadJournals();
  const started = deferred();
  const response = deferred();
  let puts = 0;
  harness.setPutImplementation(async (_url, body) => {
    puts += 1;
    if (puts === 1) { started.resolve(clone(body)); return response.promise; }
    return { ...serverConflict, ...body, version: 10 };
  });

  const syncing = harness.store.getState().syncJournals();
  const submitted = await started.promise;
  await harness.store.getState().updateJournal(entry._id, { title: "Latest local edit" });
  response.resolve({ ...serverConflict, ...submitted, version: 9 });
  await syncing;

  let saved = harness.localRows.get(entry.localId);
  assert.equal(saved.title, "Latest local edit");
  assert.equal(saved.version, 9);
  assert.equal(saved.syncStatus, "pending_update");

  await harness.store.getState().syncJournals();
  saved = harness.localRows.get(entry.localId);
  assert.equal(puts, 2);
  assert.equal(harness.calls.puts[1].body.title, "Latest local edit");
  assert.equal(harness.calls.puts[1].body.baseVersion, 9);
  assert.equal(saved.syncStatus, "synced");
});

test("GET hydration skips a draft edited in flight and matches clientId to avoid duplicates", async () => {
  const harness = createHarness();
  const entry = { ...localConflict, syncStatus: "synced", localRevision: 0 };
  harness.localRows.set(entry.localId, clone(entry));
  await harness.store.getState().loadJournals();
  const started = deferred();
  const response = deferred();
  harness.setGetImplementation(async (url) => {
    if (url === "/journals") { started.resolve(); return response.promise; }
    return [];
  });

  const syncing = harness.store.getState().syncJournals();
  await started.promise;
  await harness.store.getState().updateJournal(entry._id, { title: "Draft during GET" });
  response.resolve([{ ...serverConflict, clientId: entry.localId }]);
  await syncing;

  assert.equal(harness.localRows.size, 1);
  assert.equal(harness.localRows.get(entry.localId).title, "Draft during GET");
  assert.equal(harness.localRows.get(entry.localId).syncStatus, "pending_update");
});

test("a late delete acknowledgement cannot undo a restore", async () => {
  const harness = createHarness();
  const entry = { ...localConflict, deleted: true, syncStatus: "pending_delete", localRevision: 0 };
  harness.localRows.set(entry.localId, clone(entry));
  await harness.store.getState().loadTrash();
  const started = deferred();
  const response = deferred();
  harness.setDeleteImplementation(async () => { started.resolve(); return response.promise; });

  const syncing = harness.store.getState().syncJournals();
  await started.promise;
  await harness.store.getState().restore(entry._id);
  response.resolve();
  await syncing;

  assert.equal(harness.localRows.get(entry.localId).deleted, false);
  assert.equal(harness.localRows.get(entry.localId).syncStatus, "pending_restore");
});

test("a late restore acknowledgement cannot undo a subsequent delete", async () => {
  const harness = createHarness();
  const entry = { ...localConflict, deleted: false, syncStatus: "pending_restore", localRevision: 0 };
  harness.localRows.set(entry.localId, clone(entry));
  await harness.store.getState().loadJournals();
  const started = deferred();
  const response = deferred();
  harness.setPostImplementation(async (url) => {
    if (url.endsWith("/restore")) { started.resolve(); return response.promise; }
    return {};
  });

  const syncing = harness.store.getState().syncJournals();
  await started.promise;
  await harness.store.getState().softDelete(entry._id);
  response.resolve({ ...serverConflict, deleted: false });
  await syncing;

  assert.equal(harness.localRows.get(entry.localId).deleted, true);
  assert.equal(harness.localRows.get(entry.localId).syncStatus, "pending_delete");
});

test("a 409 conflict reports the latest persisted draft", async () => {
  const harness = createHarness();
  const entry = { ...localConflict, localRevision: 0 };
  harness.localRows.set(entry.localId, clone(entry));
  harness.setServerEntries([serverConflict]);
  await harness.store.getState().loadJournals();
  const started = deferred();
  const response = deferred();
  harness.setPutImplementation(async () => { started.resolve(); return response.promise; });

  const syncing = harness.store.getState().syncJournals();
  await started.promise;
  await harness.store.getState().updateJournal(entry._id, {
    title: "Latest draft for conflict",
    content: { ...entry.content, prayer: "latest prayer" },
  });
  const error = new Error("version conflict");
  error.status = 409;
  error.data = { error: "VERSION_CONFLICT", serverVersion: 8, serverEntry: clone(serverConflict) };
  response.reject(error);
  await syncing;

  assert.equal(harness.localRows.get(entry.localId).syncStatus, "conflict");
  assert.equal(harness.store.getState().conflict.clientPayload.title, "Latest draft for conflict");
  assert.equal(harness.store.getState().conflict.clientPayload.content.prayer, "latest prayer");
});

test("a 409 arriving after delete preserves the delete intent", async () => {
  const harness = createHarness();
  const entry = { ...localConflict, localRevision: 0 };
  harness.localRows.set(entry.localId, clone(entry));
  harness.setServerEntries([serverConflict]);
  await harness.store.getState().loadJournals();
  const started = deferred();
  const response = deferred();
  harness.setPutImplementation(async () => { started.resolve(); return response.promise; });

  const syncing = harness.store.getState().syncJournals();
  await started.promise;
  await harness.store.getState().softDelete(entry._id);
  const error = new Error("version conflict");
  error.status = 409;
  error.data = { error: "VERSION_CONFLICT", serverVersion: 8, serverEntry: clone(serverConflict) };
  response.reject(error);
  await syncing;

  assert.equal(harness.localRows.get(entry.localId).syncStatus, "pending_delete");
  assert.equal(harness.localRows.get(entry.localId).deleted, true);
  assert.equal(harness.store.getState().conflict, null);
});

test("restore preserves a pre-existing local draft when the server returns older content", async () => {
  const harness = createHarness();
  const entry = {
    ...localConflict,
    deleted: false,
    title: "Local draft to restore",
    syncStatus: "pending_restore",
    version: serverConflict.version,
    localRevision: 4,
  };
  harness.localRows.set(entry.localId, clone(entry));
  harness.setServerEntries([serverConflict]);
  await harness.store.getState().loadJournals();
  harness.setPostImplementation(async (url) => url.endsWith("/restore") ? clone(serverConflict) : {});

  await harness.store.getState().syncJournals();

  const saved = harness.localRows.get(entry.localId);
  assert.equal(saved.title, "Local draft to restore");
  assert.equal(saved.syncStatus, "pending_update");
  assert.equal(saved.version, serverConflict.version);

  await harness.store.getState().syncJournals();
  assert.equal(harness.calls.puts.length, 1, "same-base local restore draft remains eligible for its follow-up update");
  assert.equal(harness.localRows.get(entry.localId).syncStatus, "synced");
});

test("restore detects another-device content and never auto-PUTs over it", async () => {
  const harness = createHarness();
  const entry = {
    ...localConflict,
    deleted: false,
    title: "Private local draft B",
    content: { question: "B", observation: "", application: "", prayer: "" },
    syncStatus: "pending_restore",
    version: 7,
    localRevision: 4,
  };
  harness.localRows.set(entry.localId, clone(entry));
  await harness.store.getState().loadJournals();
  harness.setPostImplementation(async (url) => url.endsWith("/restore")
    ? { ...serverConflict, title: "Other-device draft A", content: { question: "A", observation: "", application: "", prayer: "" }, version: 8 }
    : {});
  harness.setGetImplementation(async () => { throw new Error("pull unavailable"); });

  await harness.store.getState().syncJournals();
  const conflict = harness.store.getState().conflict;
  assert.equal(conflict.id, entry.serverId);
  assert.equal(conflict.serverVersion, 8);
  assert.equal(conflict.serverEntry.title, "Other-device draft A");
  assert.equal(conflict.clientPayload.title, "Private local draft B");
  assert.equal(harness.localRows.get(entry.localId).title, "Private local draft B");
  assert.equal(harness.localRows.get(entry.localId).syncStatus, "conflict");

  await harness.store.getState().updateJournal(entry.localId, { title: "Edited while conflict is open" });
  assert.equal(harness.localRows.get(entry.localId).syncStatus, "conflict", "ordinary edits cannot replace conflict with stale pending_restore intent");
  await harness.store.getState().syncJournals();
  assert.equal(harness.calls.puts.length, 0);
});

test("permanent-delete tombstone removes a matching remote row without recreating a local copy", async () => {
  const harness = createHarness();
  const entry = {
    ...localConflict,
    _id: "local-tombstone",
    localId: "local-tombstone",
    serverId: undefined,
    deleted: true,
    syncStatus: "pending_permanent_delete",
    localRevision: 2,
  };
  harness.localRows.set(entry.localId, clone(entry));
  harness.setServerEntries([serverEntryFrom({
    title: entry.title,
    scriptureRef: entry.scriptureRef,
    content: entry.content,
    tags: entry.tags,
    clientId: entry.localId,
  }, "server-tombstone")]);

  await harness.store.getState().syncJournals();

  assert.equal(harness.calls.deletes.length, 1);
  assert.equal(harness.calls.deletes[0][0], "/journals/server-tombstone/permanent");
  assert.equal(harness.localRows.has(entry.localId), false);
  assert.equal(harness.localRows.has("server-tombstone"), false);
});

test("an unsynced delete waits for a matching uncertain create before marking the tombstone clean", async () => {
  const harness = createHarness();
  const entry = {
    ...localConflict,
    _id: "local-soft-delete",
    localId: "local-soft-delete",
    serverId: undefined,
    deleted: true,
    syncStatus: "pending_create",
    localRevision: 0,
  };
  harness.localRows.set(entry.localId, clone(entry));
  harness.setServerEntries([serverEntryFrom({
    title: entry.title,
    scriptureRef: entry.scriptureRef,
    content: entry.content,
    tags: entry.tags,
    clientId: entry.localId,
  }, "server-soft-delete")]);

  await harness.store.getState().syncJournals();

  const saved = harness.localRows.get(entry.localId);
  assert.equal(harness.calls.posts.length, 0, "deleted draft is never uploaded just to obtain an ID");
  assert.equal(harness.calls.deletes[0][0], "/journals/server-soft-delete");
  assert.equal(saved.deleted, true);
  assert.equal(saved.syncStatus, "synced");
  assert.equal(harness.localRows.size, 1);
});

test("an older in-flight GET cannot roll back a completed Keep Mine update", async () => {
  const harness = createHarness();
  const entry = { ...localConflict, syncStatus: "conflict", localRevision: 2 };
  harness.localRows.set(entry.localId, clone(entry));
  harness.setServerEntries([serverConflict]);
  await harness.store.getState().loadJournals();
  const started = deferred();
  const response = deferred();
  harness.setGetImplementation(async (url) => {
    if (url === "/journals") { started.resolve(); return response.promise; }
    return [];
  });

  const syncing = harness.store.getState().syncJournals();
  await started.promise;
  await harness.store.getState().resolveConflictKeepMine(
    entry._id,
    { title: "Keep Mine v9", content: entry.content, tags: entry.tags, scriptureRef: entry.scriptureRef },
    serverConflict.version
  );
  response.resolve([clone(serverConflict)]);
  await syncing;

  const saved = harness.localRows.get(entry.localId);
  assert.equal(saved.title, "Keep Mine v9");
  assert.equal(saved.version, 9);
  assert.equal(saved.syncStatus, "synced");
  assert.equal(harness.store.getState().conflict, null);
});

test("a failed sync completing after reset cannot overwrite reset state", async () => {
  const harness = createHarness();
  const entry = { ...localConflict, _id: "local-reset-race", localId: "local-reset-race", serverId: undefined, syncStatus: "pending_create", localRevision: 0 };
  harness.localRows.set(entry.localId, clone(entry));
  await harness.store.getState().loadJournals();
  const started = deferred();
  const response = deferred();
  harness.setPostImplementation(async () => { started.resolve(); return response.promise; });

  const syncing = harness.store.getState().syncJournals();
  await started.promise;
  harness.store.getState().reset();
  response.reject(new Error("late network failure"));
  await syncing;

  assert.equal(harness.store.getState().syncError, null);
  assert.equal(harness.store.getState().isOnline, true);
  assert.equal(harness.store.getState().syncing, false);
  assert.equal(harness.store.getState().journals.length, 0);
});

test("unchanged editor saves are no-ops for synced and conflicted rows", async () => {
  const harness = createHarness();
  for (const syncStatus of ["synced", "conflict"]) {
    const entry = {
      ...clone(localConflict),
      syncStatus,
      updatedAt: "2026-02-01T00:00:00.000Z",
      lastSavedAt: "2026-02-01T00:00:00.000Z",
      localRevision: 4,
      content: { question: "", observation: "", application: "", prayer: "" },
    };
    harness.store.setState({ journals: [entry] });
    assert.equal(await harness.store.getState().updateJournal(entry.localId, {
      title: entry.title,
      scriptureRef: entry.scriptureRef,
      passageRef: entry.passageRef,
      tags: entry.tags,
      content: { question: "", observation: "", application: "", prayer: "" },
    }), true);
    assert.equal(harness.localRows.size, 0);
    assert.equal(harness.store.getState().journals[0].syncStatus, syncStatus);
    assert.equal(harness.store.getState().journals[0].localRevision, 4);
    assert.equal(harness.store.getState().journals[0].updatedAt, entry.updatedAt);
    assert.equal(harness.store.getState().journals[0].lastSavedAt, entry.lastSavedAt);
  }
});

test("concurrent initial sync callers await one deferred request", async () => {
  const harness = createHarness();
  const response = deferred();
  harness.setGetImplementation((url) => url === "/journals" ? response.promise : []);
  const first = harness.store.getState().syncJournals();
  const second = harness.store.getState().syncJournals();
  assert.equal(first, second);
  response.resolve([clone(serverConflict)]);
  await Promise.all([first, second]);
  assert.equal(harness.calls.gets.filter((url) => url === "/journals").length, 1);
  assert.equal(harness.store.getState().journals[0].title, serverConflict.title);
});

test("a local read started before sync cannot erase newly published journals", async () => {
  const harness = createHarness();
  const delayedLoad = deferred();
  let localReads = 0;
  harness.setLocalGetImplementation(async (deleted) => {
    if (deleted) return [];
    localReads += 1;
    if (localReads === 1) return delayedLoad.promise;
    return [...harness.localRows.values()].filter((entry) => !entry.deleted).map(clone);
  });
  const loading = harness.store.getState().loadJournals();
  harness.setGetImplementation((url) => url === "/journals" ? [clone(serverConflict)] : []);
  await harness.store.getState().syncJournals();
  delayedLoad.resolve([]);
  await loading;
  assert.equal(harness.store.getState().journals[0].title, serverConflict.title);
});

test("reset detaches an old sync without letting its completion clear the new shared attempt", async () => {
  const harness = createHarness();
  const oldResponse = deferred();
  const freshResponse = deferred();
  harness.setGetImplementation((url) => url === "/journals" ? oldResponse.promise : []);
  const oldSync = harness.store.getState().syncJournals();
  await new Promise((resolve) => setImmediate(resolve));
  harness.store.getState().reset();

  harness.setGetImplementation((url) => url === "/journals" ? freshResponse.promise : []);
  const freshSync = harness.store.getState().syncJournals();
  await new Promise((resolve) => setImmediate(resolve));
  oldResponse.resolve([]);
  await oldSync;
  assert.equal(harness.store.getState().syncing, true);
  assert.equal(harness.store.getState().syncJournals(), freshSync);
  freshResponse.resolve([clone(serverConflict)]);
  await freshSync;
  assert.equal(harness.store.getState().journals[0].title, serverConflict.title);
  assert.equal(harness.store.getState().syncing, false);
});
