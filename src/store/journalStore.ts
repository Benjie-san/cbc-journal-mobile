import { create } from "zustand";
import { apiGet, apiPost, apiPut, apiDelete } from "../api/client";
import { auth } from "../firebase/config";
import { JournalEntry } from "../types/Journal";
import {
    createLocalJournal,
    acknowledgeJournalCreate,
    acknowledgeJournalRestore,
    acknowledgeJournalStatus,
    acknowledgeJournalWrite,
    applyServerConflictResolution,
    deleteLocalJournalIfCurrent,
    getLocalJournals,
    getLocalJournal,
    getPendingLocalJournals,
    initDb,
    updateLocalJournal,
    updateLocalJournalPassageRef,
    updateLocalJournalMeta,
    markJournalConflict,
    upsertJournalFromServer,
} from "../db/localDb";
import { useStreakStore } from "./streakStore";
import { getSecureItem, setSecureItem } from "../storage/secureStorage";

let autosaveTimer: ReturnType<typeof setTimeout> | null = null;
let syncGeneration = 0;
let journalPublicationRevision = 0;
let syncPromise: Promise<void> | null = null;
const SYNC_TIMEOUT_MS = 2500;
const AUTH_TIMEOUT_MS = 2500;

const normalizedPayload = (entry: Record<string, any>) => ({
    title: entry.title ?? "",
    scriptureRef: entry.scriptureRef ?? null,
    content: {
        question: entry.content?.question ?? "",
        observation: entry.content?.observation ?? "",
        application: entry.content?.application ?? "",
        prayer: entry.content?.prayer ?? "",
    },
    tags: entry.tags ?? [],
});
const sameCreatePayload = (submitted: Record<string, any>, returned: JournalEntry) =>
    JSON.stringify(normalizedPayload(submitted)) === JSON.stringify(normalizedPayload(returned));

const mergeFreshRows = (fresh: JournalEntry[], current: JournalEntry[]) => {
    const byLocalId = new Map(fresh.map((entry) => [entry.localId ?? entry._id, entry]));
    for (const entry of current) {
        const key = entry.localId ?? entry._id;
        const stored = byLocalId.get(key);
        if (
            entry.syncStatus !== "pending_permanent_delete" &&
            (entry.localRevision ?? 0) > (stored?.localRevision ?? -1)
        ) {
            byLocalId.set(key, entry);
        }
    }
    return [...byLocalId.values()];
};

type JournalConflict = {
    id: string;
    serverVersion: number;
    serverEntry: {
        title?: string;
        scriptureRef?: string;
        content: JournalEntry["content"];
        tags?: string[];
        updatedAt?: string;
        createdAt?: string;
    };
    clientPayload: Partial<JournalEntry>;
};

interface JournalStore {
    journals: JournalEntry[];
    trash: JournalEntry[];
    saving: boolean;
    conflict: JournalConflict | null;
    syncing: boolean;
    lastSyncAt?: string;
    isOnline: boolean;
    syncError?: string | null;

    loadJournals: () => Promise<void>;
    loadTrash: () => Promise<void>;
    createJournal: (payload: Partial<JournalEntry>) => Promise<JournalEntry>;
    updateJournal: (id: string, payload: Partial<JournalEntry>) => Promise<boolean>;
    autosaveJournal: (id: string, payload: Partial<JournalEntry>, delay?:number) => void;
    updatePassageRef: (id: string, passageRef: string) => Promise<void>;
    softDelete: (id: string) => Promise<void>;
    restore: (id: string) => Promise<void>;
    permanentDelete: (id: string) => Promise<void>;
    clearConflict: () => void;
    applyServerEntry: (id: string, serverEntry: JournalConflict["serverEntry"], serverVersion: number) => void;
    resolveConflictKeepMine: (id: string, payload: Partial<JournalEntry>, serverVersion: number) => Promise<void>;
    replaceJournal: (entry: JournalEntry) => Promise<void>;
    syncJournals: () => Promise<void>;
    reset: () => void;
}

const getOrCreateBackendToken = async () => {
    let token = await getSecureItem("backendToken");
    if (token) return token;
    const user = auth.currentUser;
    if (!user) return null;
    const idToken = await user.getIdToken(true);
    const data = await apiPost("/auth", { idToken }, false, AUTH_TIMEOUT_MS);
    token = data?.token ?? null;
    if (token) {
        await setSecureItem("backendToken", token);
    }
    return token;
};

export const useJournalStore = create<JournalStore>((set, get) => ({
    journals: [],
    trash: [],
    saving: false,
    conflict: null,
    syncing: false,
    lastSyncAt: undefined,
    isOnline: true,
    syncError: null,

    loadJournals: async () => {
        const publicationAtStart = journalPublicationRevision;
        try {
            await initDb();
            const local = await getLocalJournals(false);
            if (publicationAtStart !== journalPublicationRevision) return;
            set({ journals: local });
            await useStreakStore.getState().recalculateFromEntries(local);
        } catch (err) {
            console.error("Failed to load local journals:", err);
            if (publicationAtStart !== journalPublicationRevision) return;
            set({ journals: [] });
        }
    },

    loadTrash: async () => {
        try {
            await initDb();
            const local = (await getLocalJournals(true)).filter(
                (entry) => entry.syncStatus !== "pending_permanent_delete"
            );
            set({ trash: local });
        } catch (err) {
            console.error("Failed to load local trash:", err);
            set({ trash: [] });
        }
    },

    createJournal: async (payload) => {
        const entry = await createLocalJournal(payload);
        set({ journals: [entry, ...get().journals] });
        await useStreakStore.getState().recordEntry(entry.createdAt);

        try {
            await get().syncJournals();
        } catch (err) {
            // sync is manual; ignore immediate failure
        }

        return entry;
    },

    updateJournal: async (id, payload) => {
        const journal = get().journals.find(j =>
            j._id === id || j.localId === id
        );
        if (!journal) return false;

        const currentContent = journal.content ?? {};
        const nextContent = payload.content ?? currentContent;
        const currentTags = journal.tags ?? [];
        const nextTags = payload.tags ?? currentTags;
        const sameContent = (["question", "observation", "application", "prayer"] as const)
            .every((key) => (nextContent[key] ?? "") === (currentContent[key] ?? ""));
        const sameTags = nextTags.length === currentTags.length &&
            nextTags.every((tag, index) => tag === currentTags[index]);
        if (
            (payload.title ?? journal.title ?? "") === (journal.title ?? "") &&
            (payload.scriptureRef ?? journal.scriptureRef ?? "") === (journal.scriptureRef ?? "") &&
            (payload.passageRef ?? journal.passageRef ?? "") === (journal.passageRef ?? "") &&
            sameTags && sameContent
        ) return true;

        const localId = journal.localId ?? journal._id;
        const next: JournalEntry = {
            ...journal,
            ...payload,
            content: payload.content ?? journal.content,
            tags: payload.tags ?? journal.tags,
            title: payload.title ?? journal.title,
            scriptureRef: payload.scriptureRef ?? journal.scriptureRef,
            passageRef: payload.passageRef ?? journal.passageRef,
            updatedAt: new Date().toISOString(),
            lastSavedAt: new Date().toISOString(),
        };

        const nextSyncStatus =
            journal.syncStatus === "conflict"
                ? "conflict"
                : journal.syncStatus === "pending_restore"
                ? "pending_restore"
                : journal.serverId
                ? "pending_update"
                : "pending_create";

        set({ saving: true });
        const persisted = await updateLocalJournal(
            localId,
            {
                title: next.title,
                scriptureRef: next.scriptureRef,
                passageRef: next.passageRef,
                tags: next.tags,
                content: next.content,
                deleted: journal.deleted,
                version: journal.version,
            },
            nextSyncStatus
        );

        set({
            journals: get().journals.map(j =>
                (j.localId ?? j._id) === localId && (j.localRevision ?? 0) <= (persisted?.localRevision ?? 0)
                    ? { ...next, ...persisted, syncStatus: persisted?.syncStatus ?? nextSyncStatus }
                    : j
            ),
            saving: false,
        });
        return true;
    },

    autosaveJournal: (id, payload, delay = 1200) => {
        if (autosaveTimer) {
            clearTimeout(autosaveTimer);
        }

        autosaveTimer = setTimeout(async () => {
        try {
            if (get().conflict?.id === id) return;
            await get().updateJournal(id, payload);
        } catch (err) {
            console.error("Autosave failed:", err);
        }
        }, delay);
    },
    updatePassageRef: async (id, passageRef) => {
        const journal = get().journals.find(j => j._id === id || j.localId === id);
        if (!journal) return;
        const localId = journal.localId ?? journal._id;
        await updateLocalJournalPassageRef(localId, passageRef);
        set({
            journals: get().journals.map(j =>
                (j.localId ?? j._id) === localId ? { ...j, passageRef } : j
            ),
        });
    },

    softDelete: async (id) => {
        const journal = get().journals.find(j =>
            j._id === id || j.localId === id
        );
        if (!journal) return;
        const localId = journal.localId ?? journal._id;
        const nextSyncStatus = journal.serverId ? "pending_delete" : journal.syncStatus ?? "pending_create";
        const persisted = await updateLocalJournal(
            localId,
            {
                title: journal.title,
                scriptureRef: journal.scriptureRef,
                passageRef: journal.passageRef,
                tags: journal.tags,
                content: journal.content,
                deleted: true,
                version: journal.version,
            },
            nextSyncStatus,
            { explicitIntent: true }
        );
        const next = { ...journal, deleted: true, syncStatus: nextSyncStatus };
        set({
            journals: get().journals.filter(j => (j.localId ?? j._id) !== localId),
            trash: [persisted ?? next, ...get().trash.filter(j => (j.localId ?? j._id) !== localId)],
        });
    },

    restore: async (id) => {
        const journal = get().trash.find(j =>
            j._id === id || j.localId === id
        );
        if (!journal) return;
        const localId = journal.localId ?? journal._id;
        const nextSyncStatus = journal.serverId ? "pending_restore" : "pending_create";
        const persisted = await updateLocalJournal(
            localId,
            {
                title: journal.title,
                scriptureRef: journal.scriptureRef,
                passageRef: journal.passageRef,
                tags: journal.tags,
                content: journal.content,
                deleted: false,
                version: journal.version,
            },
            nextSyncStatus,
            { explicitIntent: true }
        );
        const next: JournalEntry = { ...journal, deleted: false, syncStatus: nextSyncStatus };
        set({
            trash: get().trash.filter(j => (j.localId ?? j._id) !== localId),
            journals: [persisted ?? next, ...get().journals.filter(j => (j.localId ?? j._id) !== localId)],
        });
    },

    permanentDelete: async (id) => {
        const journal = get().trash.find(j =>
            j._id === id || j.localId === id
        );
        if (!journal) return;
        const localId = journal.localId ?? journal._id;
        await updateLocalJournal(
            localId,
            {
                title: "",
                scriptureRef: undefined,
                passageRef: undefined,
                tags: [],
                content: { question: "", observation: "", application: "", prayer: "" },
                deleted: true,
                version: journal.version,
            },
            "pending_permanent_delete",
            { explicitIntent: true }
        );
        set({
            trash: get().trash.filter(j => j._id !== journal._id && j.localId !== localId),
        });
    },
    clearConflict: () => set({ conflict: null }),
    applyServerEntry: (id, serverEntry, serverVersion) => {
        const journal = get().journals.find(j => j._id === id || j.localId === id);
        if (!journal) return;
        const localId = journal.localId ?? journal._id;
        applyServerConflictResolution(
            localId,
            {
                title: serverEntry.title ?? journal.title,
                scriptureRef: serverEntry.scriptureRef ?? journal.scriptureRef,
                passageRef: journal.passageRef,
                tags: serverEntry.tags ?? journal.tags,
                content: serverEntry.content ?? journal.content,
                deleted: journal.deleted,
            },
            serverVersion
        ).catch(() => {});
        set({
            conflict: null,
            journals: get().journals.map(j =>
                (j.localId ?? j._id) === localId
                ? {
                    ...j,
                    title: serverEntry.title ?? j.title,
                    scriptureRef: serverEntry.scriptureRef ?? j.scriptureRef,
                    content: serverEntry.content ?? j.content,
                    tags: serverEntry.tags ?? j.tags,
                    version: serverVersion,
                    updatedAt: serverEntry.updatedAt ?? j.updatedAt,
                    createdAt: serverEntry.createdAt ?? j.createdAt,
                    syncStatus: "synced",
                }
                : j
            ),
        });
    },
    resolveConflictKeepMine: async (id, payload, serverVersion) => {
        const journal = [...get().journals, ...get().trash].find(j => j._id === id || j.localId === id);
        const localId = journal?.localId ?? id;
        const expectedRevision = journal?.localRevision ?? 0;
        set({ saving: true });
        try {
            const serverId = journal?.serverId ?? journal?._id ?? id;
            const updated = await apiPut(`/journals/${serverId}`, {
                ...payload,
                baseVersion: serverVersion,
            });
            await acknowledgeJournalWrite(localId, expectedRevision, "conflict", updated);
            const persisted = await getLocalJournal(localId);
            const resolved = persisted?.syncStatus === "synced" &&
                (persisted.localRevision ?? 0) === expectedRevision;
            set({
                journals: get().journals.map(j =>
                (j.localId ?? j._id) === localId && resolved ? { ...persisted, passageRef: j.passageRef } : j
                ),
                saving: false,
                conflict: resolved ? null : get().conflict,
            });
        } catch (err) {
            set({ saving: false });
            throw err;
        }
    },
    replaceJournal: async (entry) => {
        const current = [...get().journals, ...get().trash].find(
            (journal) => journal._id === entry._id || journal.serverId === entry._id
        );
        const localId = current?.localId ?? entry.localId ?? entry._id;
        const expectedRevision = current?.localRevision ?? 0;
        await upsertJournalFromServer(entry, true, expectedRevision);
        const persisted = await getLocalJournal(localId);
        if (!persisted) return;
        const latestInMemory = [...get().journals, ...get().trash].find(
            (journal) => (journal.localId ?? journal._id) === localId
        );
        if ((latestInMemory?.localRevision ?? expectedRevision) > expectedRevision) return;
        const replacement = {
            ...persisted,
            serverId: entry._id,
            passageRef: current?.passageRef ?? persisted.passageRef,
        };
        set({
            journals: replacement.deleted
                ? get().journals.filter((j) => (j.localId ?? j._id) !== localId)
                : [replacement, ...get().journals.filter((j) => (j.localId ?? j._id) !== localId)],
            trash: replacement.deleted
                ? [replacement, ...get().trash.filter((j) => (j.localId ?? j._id) !== localId)]
                : get().trash.filter((j) => (j.localId ?? j._id) !== localId),
        });
    },
    syncJournals: () => {
        if (syncPromise) return syncPromise;
        const work = (async () => {
        if (get().syncing) return;
        const generation = syncGeneration;
        set({ syncing: true, syncError: null });
        try {
            const token = await getOrCreateBackendToken();
            if (generation !== syncGeneration) return;
            if (!token) {
                set({ syncing: false, isOnline: false, syncError: "Missing token" });
                return;
            }

            const pending = await getPendingLocalJournals();
            if (generation !== syncGeneration) return;
            const conflictIds = new Set<string>();
            const persistedConflicts = pending.filter(
                (entry) => entry.syncStatus === "conflict"
            );
            const activeConflictId = get().conflict?.id;
            for (const entry of persistedConflicts) {
                if (entry.serverId) conflictIds.add(entry.serverId);
            }
            let newlyDetectedConflict: JournalConflict | null = null;

            for (const entry of pending) {
                const localId = entry.localId ?? entry._id;
                const serverId = entry.serverId;
                const basePayload = {
                    title: entry.title,
                    scriptureRef: entry.scriptureRef,
                    content: entry.content,
                    tags: entry.tags ?? [],
                };
                const clientId = entry.localId ?? entry._id;
                const createPayload = { ...basePayload, clientId };

                if (entry.syncStatus === "conflict") {
                    // A conflict is an explicit user decision state. Keep the local
                    // payload intact and never send it again during background sync.
                    continue;
                }

                if (entry.syncStatus === "pending_create") {
                    if (entry.deleted && !serverId) {
                        await updateLocalJournalMeta(localId, { syncStatus: "pending_delete" });
                        continue;
                    }
                    const created = await apiPost(
                        "/journals",
                        createPayload,
                        true,
                        SYNC_TIMEOUT_MS
                    );
                    if (generation !== syncGeneration) return;
                    const matches = sameCreatePayload(createPayload, created);
                    await acknowledgeJournalCreate(
                        localId,
                        entry.localRevision ?? 0,
                        created,
                        matches
                    );
                    if (!matches) {
                        const current = await getLocalJournal(localId);
                        if (current?.syncStatus === "conflict") {
                            const conflict: JournalConflict = {
                                id: created._id,
                                serverVersion: created.version,
                                serverEntry: created,
                                clientPayload: {
                                    title: current.title,
                                    scriptureRef: current.scriptureRef,
                                    content: current.content,
                                    tags: current.tags ?? [],
                                },
                            };
                            conflictIds.add(created._id);
                            set({ conflict });
                            newlyDetectedConflict = conflict;
                        }
                    }
                    continue;
                }

                if (entry.syncStatus === "pending_update") {
                    if (!serverId) {
                        const created = await apiPost(
                            "/journals",
                            createPayload,
                            true,
                            SYNC_TIMEOUT_MS
                        );
                        if (generation !== syncGeneration) return;
                        const matches = sameCreatePayload(createPayload, created);
                        await acknowledgeJournalCreate(
                            localId,
                            entry.localRevision ?? 0,
                            created,
                            matches
                        );
                        if (!matches) {
                            const current = await getLocalJournal(localId);
                            if (current?.syncStatus === "conflict") {
                                const conflict: JournalConflict = {
                                    id: created._id,
                                    serverVersion: created.version,
                                    serverEntry: created,
                                    clientPayload: {
                                        title: current.title,
                                        scriptureRef: current.scriptureRef,
                                        content: current.content,
                                        tags: current.tags ?? [],
                                    },
                                };
                                conflictIds.add(created._id);
                                set({ conflict });
                                newlyDetectedConflict = conflict;
                            }
                        }
                        continue;
                    }
                    try {
                        const updated = await apiPut(
                            `/journals/${serverId}`,
                            {
                            ...basePayload,
                            baseVersion: entry.version,
                            },
                            true,
                            SYNC_TIMEOUT_MS
                        );
                        if (generation !== syncGeneration) return;
                        await acknowledgeJournalWrite(
                            localId,
                            entry.localRevision ?? 0,
                            "pending_update",
                            updated
                        );
                    } catch (err: any) {
                        if (generation !== syncGeneration) return;
                        if (err?.status === 409 && err?.data?.error === "VERSION_CONFLICT") {
                            const conflicted = serverId
                                ? await markJournalConflict(localId, serverId)
                                : undefined;
                            if (conflicted?.syncStatus === "conflict") {
                                conflictIds.add(serverId);
                                const conflict: JournalConflict = {
                                    id: conflicted._id,
                                    serverVersion: err.data.serverVersion,
                                    serverEntry: err.data.serverEntry,
                                    clientPayload: {
                                        title: conflicted.title,
                                        scriptureRef: conflicted.scriptureRef,
                                        content: conflicted.content,
                                        tags: conflicted.tags,
                                    },
                                };
                                set({ conflict });
                                newlyDetectedConflict = conflict;
                            }
                            continue;
                        }
                        throw err;
                    }
                    continue;
                }

                if (entry.syncStatus === "pending_delete") {
                    if (!serverId) {
                        continue;
                    }
                    await apiDelete(`/journals/${serverId}`, true, SYNC_TIMEOUT_MS);
                    if (generation !== syncGeneration) return;
                    await acknowledgeJournalStatus(localId, entry.localRevision ?? 0, "pending_delete", { syncStatus: "synced", deleted: true });
                    continue;
                }

                if (entry.syncStatus === "pending_restore") {
                    if (!serverId) {
                        await updateLocalJournalMeta(localId, { syncStatus: "pending_create" });
                        continue;
                    }
                    const restored = await apiPost(
                        `/journals/${serverId}/restore`,
                        {},
                        true,
                        SYNC_TIMEOUT_MS
                    );
                    if (generation !== syncGeneration) return;
                    const restoredLocal = await acknowledgeJournalRestore(
                        localId,
                        entry.localRevision ?? 0,
                        restored,
                        sameCreatePayload(basePayload, restored)
                    );
                    if (restoredLocal?.syncStatus === "conflict") {
                        const conflict: JournalConflict = {
                            id: restoredLocal.serverId ?? restored._id,
                            serverVersion: restored.version,
                            serverEntry: restored,
                            clientPayload: {
                                title: restoredLocal.title,
                                scriptureRef: restoredLocal.scriptureRef,
                                content: restoredLocal.content,
                                tags: restoredLocal.tags ?? [],
                            },
                        };
                        conflictIds.add(conflict.id);
                        set({ conflict });
                        newlyDetectedConflict = conflict;
                    }
                    continue;
                }

                if (entry.syncStatus === "pending_permanent_delete") {
                    if (!serverId) {
                        continue;
                    }
                    await apiDelete(
                        `/journals/${serverId}/permanent`,
                        true,
                        SYNC_TIMEOUT_MS
                    );
                    if (generation !== syncGeneration) return;
                    await deleteLocalJournalIfCurrent(localId, entry.localRevision ?? 0, "pending_permanent_delete");
                }
            }

            const active = await apiGet("/journals", true, SYNC_TIMEOUT_MS);
            if (generation !== syncGeneration) return;
            const deleted = await apiGet("/journals/trash", true, SYNC_TIMEOUT_MS);
            if (generation !== syncGeneration) return;
            const downloadedById = new Map<string, JournalEntry>();
            for (const entry of [...active, ...deleted]) {
                downloadedById.set(entry._id, entry);
            }
            const tombstones = (await getPendingLocalJournals()).filter(
                (entry) => entry.syncStatus === "pending_permanent_delete" && !entry.serverId
            );
            const removedRemoteIds = new Set<string>();
            for (const tombstone of tombstones) {
                const match = [...downloadedById.values()].find(
                    (entry) => entry.clientId === (tombstone.localId ?? tombstone._id)
                );
                if (!match) continue;
                await apiDelete(`/journals/${match._id}/permanent`, true, SYNC_TIMEOUT_MS);
                if (generation !== syncGeneration) return;
                await deleteLocalJournalIfCurrent(
                    tombstone.localId ?? tombstone._id,
                    tombstone.localRevision ?? 0,
                    "pending_permanent_delete"
                );
                removedRemoteIds.add(match._id);
                downloadedById.delete(match._id);
            }
            const pendingDeletes = (await getPendingLocalJournals()).filter(
                (entry) => entry.syncStatus === "pending_delete" && !entry.serverId
            );
            for (const pendingDelete of pendingDeletes) {
                const match = [...downloadedById.values()].find(
                    (entry) => entry.clientId === (pendingDelete.localId ?? pendingDelete._id)
                );
                if (!match) continue;
                await apiDelete(`/journals/${match._id}`, true, SYNC_TIMEOUT_MS);
                if (generation !== syncGeneration) return;
                await acknowledgeJournalStatus(
                    pendingDelete.localId ?? pendingDelete._id,
                    pendingDelete.localRevision ?? 0,
                    "pending_delete",
                    { syncStatus: "synced", deleted: true }
                );
                removedRemoteIds.add(match._id);
                downloadedById.delete(match._id);
            }
            for (const entry of [...active, ...deleted]) {
                if (removedRemoteIds.has(entry._id)) continue;
                if (conflictIds.has(entry._id)) continue;
                await upsertJournalFromServer(entry);
                if (generation !== syncGeneration) return;
            }

            const currentConflicts = (await getPendingLocalJournals()).filter(
                (entry) => entry.syncStatus === "conflict"
            );
            if (generation !== syncGeneration) return;
            const conflictEntry =
                currentConflicts.find((entry) => entry._id === activeConflictId) ??
                currentConflicts[0];
            const conflictServer = conflictEntry?.serverId
                ? downloadedById.get(conflictEntry.serverId)
                : undefined;
            const reconstructedConflict: JournalConflict | null =
                conflictEntry && conflictServer
                    ? {
                        id: conflictEntry._id,
                        serverVersion: conflictServer.version,
                        serverEntry: {
                            title: conflictServer.title,
                            scriptureRef: conflictServer.scriptureRef,
                            content: conflictServer.content,
                            tags: conflictServer.tags,
                            updatedAt: conflictServer.updatedAt,
                            createdAt: conflictServer.createdAt,
                        },
                        clientPayload: {
                            title: conflictEntry.title,
                            scriptureRef: conflictEntry.scriptureRef,
                            content: conflictEntry.content,
                            tags: conflictEntry.tags ?? [],
                        },
                    }
                    : null;

            const localActive = await getLocalJournals(false);
            if (generation !== syncGeneration) return;
            const localTrash = await getLocalJournals(true);
            if (generation !== syncGeneration) return;
            const merged = mergeFreshRows(
                [...localActive, ...localTrash],
                [...get().journals, ...get().trash]
            );
            set({
                journals: merged.filter((entry) => !entry.deleted),
                trash: merged.filter((entry) => entry.deleted && entry.syncStatus !== "pending_permanent_delete"),
                conflict: reconstructedConflict ?? (currentConflicts.length ? newlyDetectedConflict ?? get().conflict : null),
                syncing: false,
                lastSyncAt: new Date().toISOString(),
                isOnline: true,
            });
            journalPublicationRevision += 1;
            await useStreakStore.getState().recalculateFromEntries(localActive);
        } catch (err: any) {
            if (generation !== syncGeneration) return;
            const message = err?.message ?? "Sync failed";
            set({
                syncing: false,
                syncError: message,
                isOnline: false,
            });
        }
        })();
        syncPromise = work;
        void work.finally(() => {
            if (syncPromise === work) syncPromise = null;
        });
        return work;
    },
    reset: () => {
        syncGeneration += 1;
        journalPublicationRevision += 1;
        syncPromise = null;
        if (autosaveTimer) {
            clearTimeout(autosaveTimer);
            autosaveTimer = null;
        }
        set({
            journals: [],
            trash: [],
            saving: false,
            conflict: null,
            syncing: false,
            lastSyncAt: undefined,
            isOnline: true,
            syncError: null,
        });
    },
    
}));
