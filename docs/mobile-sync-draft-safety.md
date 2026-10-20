# Mobile sync draft safety

## Protection

Local journal rows carry a monotonically increasing `local_revision`. Draft edits
and intent changes advance it. Network acknowledgements clear dirty state only
when the captured revision and sync state still match. If a successful PUT
returns after a newer edit, the acknowledged server version advances while the
newer draft remains pending. Background pulls update only clean rows and cannot
replace an acknowledged entry with an older server version.

Stable local IDs survive server-ID attachment. Pulls match an uncertain create by
`clientId` to avoid duplicate local entries. A create replay returning divergent
content attaches the server identity and enters the existing conflict flow,
preserving the latest local draft. A restore returning divergent content at an
advanced server version also requires an explicit conflict choice instead of
automatically uploading over that remote edit. A newer draft against an unchanged
base remains eligible for follow-up sync.

Delete and restore intent survive delayed responses. Permanent deletion clears
the local title, references, tags, and content immediately. A metadata-only marker
without a server ID is reconciled against downloaded entries by `clientId`; if no
matching server row is visible, the hidden marker stays local for a later sync.
Deleted content is never uploaded to resolve that marker. Active/trash UI state
and conflicts are rebuilt from current persisted rows, not stale request snapshots.
Resetting the store invalidates publication from the previous sync generation.

## Migration and scope

The additive SQLite migration creates `local_revision` with a default of zero and
preserves existing rows. Initialization is serialized and can retry after failure.
No dependency, backend, API, production-database, or hosting change is required by
this mobile patch.

This protects persisted drafts routed through the journal store and database
helpers. It does not guarantee preservation of unsaved editor form text or queued
UI debounce work. Multi-device streak ordering and a broader account-scoped cache
review remain separate work. Metadata-only permanent-delete markers can remain
when the corresponding remote row is not visible; this is not a complete solution
to every cross-device deletion ordering case.

## Verification — 2026-10-20

- App `npm test`: 31 tests passed, including deferred responses, conflict choices,
  delete/restore intent, stable identity, initialization retry, and legacy migration.
  Database tests use real in-memory SQLite through Node 24's built-in `node:sqlite`.
- Independent audit: 9 additional actual-store/SQLite scenarios passed with mocked
  network/auth. Running the delayed-create scenario against the previously committed
  store reproduced draft loss; the updated store preserves the newer draft.
- Unchanged backend `npm test -- --test-reporter=dot`: 52 tests passed.
- `npm run lint`: no errors, 14 existing warnings.
- `npx tsc --noEmit`: still fails with 14 pre-existing diagnostics. Three other
  existing diagnostics in touched code were resolved; the baseline had 17.
- `git diff --check`: passed.

No production data or real accounts were used for these automated checks. The
combined mobile/backend/Firebase device smoke test remains deferred at the user's
request. No push or production deployment was performed.
