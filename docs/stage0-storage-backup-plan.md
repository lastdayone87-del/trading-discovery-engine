# Stage 0 database storage, retention, and backup plan

Status: **prepared for review, not executed.** No old dump or production row has
been deleted. Destructive steps require explicit operator sign-off after the
off-host copy and restore checks pass.

## 1. Current state (2026-12-22)

| Item | Observation |
|---|---|
| Database size | ~31 GB |
| Host disk | 96 GB total, ~16 GB free (84% used) |
| Measured growth | ~554 MB/day and ~343K rows/day (36 tables > 50 MB) |
| Projected growth | ~5.5 GB/day at 10x page volume; ~11 GB/day at 20x |
| Latest verified backup | `pg-dump-postgres-1797889421-manualrerun.dmp`, 5,617,325,674 bytes (5.62 GB), 2026-12-22 00:44 UTC; `pg_restore --list` and full archive decode passed |
| Older same-host dumps | Dec 4 (3.91 GB), Dec 6 (4.14 GB), Dec 10 (4.57 GB), Dec 13 (4.89 GB) = 17.51 GB; plus `/root/backups` 0.42 GB and `/root/secure` 1.60 GB |
| Off-host tooling | None installed on the host (`rclone`, `restic`, `borg`, `aws`, `gsutil`, `s3cmd` absent) |

The immediate risk is not the newest dump: it is that all dumps live on the same
96 GB disk as the database. A full disk stops both PostgreSQL and the next dump.

## 2. Immutability constraints and retention classes

Several large tables have a database trigger (`reject_immutable_event_mutation()`)
that rejects every row `UPDATE` and `DELETE`. For those tables an in-place JSON
trim or batched row delete is **not executable**; retention must use a
partition-copy/rebuild, a separate mutable payload store, or an append-only
archive table. The plan below never proposes an `UPDATE` or row `DELETE` on an
immutable table.

| Table | Current size | Immutable trigger? | Retention design | First action / expected reclaim |
|---|---:|---|---|---|
| `production_classification_diagnostics` | 4.11 GB (3.73 GB TOAST) | **Yes** (`BEFORE UPDATE OR DELETE`) | Cannot trim rows in place. New writes: split bulky payload columns into a separate payload table (`classification_diagnostic_payloads`, append-only, partitioned by `created_at`); keep ids, decision, status, policy/catalog versions and lineage on the parent. Retain decision/lineage metadata 180 days and archive/expire payload partitions after 30 days. | Design/rollout the split schema and partition-compatible keys before reclaiming; do **not** run the old JSON `UPDATE` trim. Reclaim comes from dropping archived payload partitions or swapping in a rebuilt slim table, not from `UPDATE`/`DELETE` on this table. |
| `creator_focus_classification_snapshots` | 1.36 GB (880 MB TOAST) | **Yes** (`BEFORE UPDATE OR DELETE`) | Retain immutable snapshot identity/status/probability/lineage 180 days. Move large JSON payloads (`document_assertions`, `creator_focus_distribution`, `stage_report`, `admission_recommendation`) to a separately managed append-only payload table keyed by snapshot id + `observed_at` for future writes; archive old snapshots off-host and expire only via partition detach/drop. | Same split/partition strategy as diagnostics; do **not** propose `UPDATE` trims. |
| `external_acquisition_observations` | 4.45 GB | **Yes** (`BEFORE UPDATE OR DELETE`) | Append-only observation log; archive rows older than 90 days off-host, retain via monthly `RANGE (observed_at)` partitions, expire by detach/drop after archive. | Cap growth now; no row delete or update. Rebuild as partitioned table with composite key before dropping old partitions. |
| `evidence_documents` | 2.60 GB | **Yes** (`BEFORE UPDATE OR DELETE`) | Evidence/provenance; keep 180 days, archive raw payloads off-host if needed; do not delete evidence rows in place. Partition monthly (`observed_at`) only after the same key strategy below. | No row `DELETE`/`UPDATE`; archive/partition design first. |
| `outcome_events` | 1.67 GB | **Yes** (`BEFORE UPDATE OR DELETE`) | Event ledger; archive >90 days to object storage and partition monthly by `event_time`; expire via partition detach/drop only after dependent FKs are cleared. | No row delete/update; child FKs must be made partition-compatible first. |
| `phase_b_observation_outbox` | 2.36 GB (1.44 GB TOAST) | No (mutable) | Keep row identity/status/result reference; payload only 7 days (`payload` is a JSON object). | Batched `UPDATE ... SET payload='{}'::jsonb` for `status='COMPLETED' AND completed_at < now()-interval '7 days'`; ~1.2 GB TOAST reclaim, then `VACUUM FULL` in a maintenance window. |
| `provider_call_events` | 2.28 GB | No (append-only by convention; no trigger) | 30 days raw + 365 days daily aggregates; monthly `RANGE (occurred_at)` partition. | Batched delete >30 days after aggregate export; ~0.7–1.0 GB at current age mix, bounds future growth. |
| `corpus_candidate_occurrences` | 2.09 GB | **Yes** (`BEFORE UPDATE OR DELETE`) | Derived corpus; 90 days raw, rebuildable from evidence. Immutable rows cannot be deleted or updated in place; move to monthly `RANGE (created_at)` partitions or rebuild a swapped table from evidence. | Partition monthly and archive partitions off-host; expire only via partition detach/drop, never `DELETE` or `UPDATE` on this table. |
| `jobs` | 1.70 GB (563 MB TOAST) | No | Queue history; existing 30-day terminal prune; keep payload for referenced runs. | Raise prune batch from 2,000 to 10,000 per hourly sweep; alert if backlog grows; do not trim referenced payloads. |
| `channel_sightings` | 1.09 GB | No | Discovery history; 180 days (query-quality window), monthly `RANGE (observed_at)` partition. | No immediate delete; old confirmed history can be aggregated later. |

Order of work:

1. Off-host copy and verify all old dumps, then remove local copies only with
   explicit approval (frees ~19.5 GB, more than doubling free space).
2. Trim `phase_b_observation_outbox.payload` >7 days in bounded batches and run
   `VACUUM FULL` in a maintenance window.
3. Roll out the separate payload table/append-only archive design for
   `production_classification_diagnostics` and
   `creator_focus_classification_snapshots` (immutable tables cannot be updated
   or trimmed in place). Do not run row-level trim SQL against either table.
4. Add `provider_call_events` retention (30 days raw plus daily aggregate) and
   the terminal-jobs batch increase.
5. Rebuild/partition append-only tables smallest first, after the key and
   foreign-key migration in section 3.

Every step must run in bounded batches with a statement timeout. `VACUUM FULL`
takes an `ACCESS EXCLUSIVE` lock and needs temporary free space close to the
table size; run one table at a time in a maintenance window. Plain `VACUUM`
alone does not return TOAST/heap space to the filesystem. It also cannot
reclaim rows on an immutable table because those rows cannot be deleted or
updated; those tables need a payload split/table rebuild or partition drop.

### JSON shape checks (must remain valid in any new payload store)

Existing table checks are enforced on insert and cannot be bypassed by a trim:

- `production_classification_diagnostics`: `evidence_items` and
  `provider_execution` are arrays -> use `'[]'::jsonb`; `normalized_input` and
  `staged_report` are objects -> use `'{}'::jsonb`. Never assign `'{}'` to an
  array-check column.
- `creator_focus_classification_snapshots`: `document_keys`, `assertion_keys`,
  `document_assertions`, `reason_codes` are arrays -> `'[]'::jsonb`;
  `creator_focus_distribution`, `stage_report`, `admission_recommendation` are
  objects -> `'{}'::jsonb`.
- `phase_b_observation_outbox.payload` is an object -> `'{}'::jsonb` is valid.

## 3. Partitioning and foreign-key compatibility

PostgreSQL cannot convert an existing table to a partitioned table in place.
For each candidate, a new partitioned parent is created and populated behind a
maintenance window, with the off-host backup completed first. A time partition
key must be part of **every** primary key and unique constraint on the parent;
PostgreSQL also requires every foreign key referencing that parent to reference
the full composite key. Therefore the copy/swap plan must include the key
changes below instead of assuming the existing single-column keys survive:

| Table | Partition key | Partition-compatible keys and dependent FKs |
|---|---|---|
| `provider_call_events` | `RANGE (occurred_at)` monthly | Parent PK becomes `(id, occurred_at)`. The non-partitioned `provider_call_event_identity_guards` table keeps the original `id` unique identity and canonical `occurred_at` (section 3.1). No inbound FKs currently; time-range queries prune partitions, while `id` lookups resolve `occurred_at` through the guard. |
| `external_acquisition_observations` | `RANGE (observed_at)` monthly | Parent PK `(id, observed_at)`, unique `(observation_key, observed_at)`; `external_acquisition_observation_identity_guards` keeps the original `id` PK, `observation_key` unique identity and canonical `observed_at` (section 3.1). No inbound FKs currently; application lookups by `observation_key` resolve the partition key through the guard instead of scanning partitions. |
| `channel_sightings` | `RANGE (observed_at)` monthly | Parent PK `(id, observed_at)`, unique `(query_run_id, channel_id, search_lane, page_number, observed_at)`; `channel_sighting_identity_guards` keeps the original `id` PK, `(query_run_id, channel_id, search_lane, page_number)` unique identity and one canonical `observed_at` (section 3.1). No inbound FKs currently. |
| `outcome_events` | `RANGE (event_time)` monthly | Parent PK `(id, event_time)`, unique `(event_key, event_time)`; `outcome_event_identity_guards` keeps the original `id` PK, `event_key` unique identity and canonical `event_time` (section 3.1). The immutable parent and its two children (`frontier_action_outcomes.source_outcome_event_key` and `query_verified_outcome_attributions.outcome_event_key` via migration 066) are rebuilt by shadow copy-and-swap (section 3.2): add the matching outcome-event time column, populate it by joining the old parent, and replace each single-column FK with a composite FK preserving `ON DELETE RESTRICT`. Never run an in-place `UPDATE`/`DELETE` on these immutable rows. |
| `phase_b_observation_outbox` | `RANGE (created_at)` monthly | Parent PK `(id, created_at)`, unique `(observation_key, created_at)`; `phase_b_observation_outbox_identity_guards` keeps the original `id` PK, `observation_key` unique identity and canonical `created_at` (section 3.1). No inbound FKs; lookups, updates and deletes by `observation_key` resolve the partition key through the guard. |
| `production_classification_diagnostics` | `RANGE (created_at)` monthly if used | Parent shadow PK `(id, created_at)` and partial unique `(observation_key, created_at) WHERE observation_key IS NOT NULL`; `classification_diagnostic_identity_guards` keeps the original `id` PK, partial `observation_key` unique identity and canonical `created_at` (section 3.1). The parent is immutable, so rebuild it by shadow copy-and-swap and preserve its immutability trigger. Twelve child tables reference `(id)` (`decision_evaluation_examples`, `evidence_acquisition_decisions`, `investigation_steps`, `corrective_learning_incidents`, `channel_admission_decisions`, `channel_admission_projection`, `evidence_coverage_snapshots`, `creator_focus_classification_snapshots`, `gap_specific_investigation_plans`, `review_eligibility_decisions`, `evidence_projection_observations`, `creator_focus_advisory_events`); every child gets `diagnostic_created_at` with pair CHECK `(classification_diagnostic_id IS NULL) = (diagnostic_created_at IS NULL)`, a composite FK `(classification_diagnostic_id, diagnostic_created_at) ... ON DELETE RESTRICT`, and copy-and-swap where the child is immutable (section 3.2). Because of that fan-out, do the payload-table split in section 2 first; partition only after the child-key migration is designed and tested. |
| `creator_focus_classification_snapshots` | `RANGE (observed_at)` monthly if used | Parent shadow PK `(id, observed_at)`, unique `(snapshot_key, observed_at)`, and `diagnostic_created_at` for its composite diagnostic FK; `creator_focus_snapshot_identity_guards` keeps the original `id` PK, `snapshot_key` unique identity and canonical `observed_at` (section 3.1). Three immutable child tables (migrations 058, 060, 064) reference `(id)` as well as `production_classification_diagnostics(id)`; shadow-rebuild them with `snapshot_observed_at` and `diagnostic_created_at` plus composite FKs preserving `ON DELETE RESTRICT` before any partition swap, and rebuild this immutable parent the same way (section 3.2). Prefer the payload-table split in section 2 first. |
| `corpus_candidate_occurrences` | `RANGE (created_at)` monthly if retained | Parent shadow PK `(id, created_at)`, unique `(occurrence_key, created_at)`; `corpus_candidate_occurrence_identity_guards` keeps the original `id` PK, `occurrence_key` unique identity and canonical `created_at` (section 3.1). No inbound FKs currently. Because the table is immutable, rebuild it by shadow copy-and-swap from the archived source, preserving the `reject_immutable_event_mutation()` trigger on the rebuilt table; cleanup is then only partition detach/drop after archive, never `UPDATE`/`DELETE` on immutable rows. |

### 3.1 Global logical-identity guards (required before partitioning)

PostgreSQL requires every primary key and unique constraint on a partitioned
parent to include the partition key. Replacing `UNIQUE(observation_key)` with
`UNIQUE(observation_key, observed_at)`, for example, no longer prevents the same
logical key from being inserted twice with a different timestamp. The current
writers rely on those exact identities and conflict targets:

- `recordQueryRunSightings` leaves `observed_at` to the column default and writes
  `ON CONFLICT(query_run_id, channel_id, search_lane, page_number) DO NOTHING`
  (server/dbCore.ts:6755-6763, migration 007).
- `appendOutcomeWith` computes a fresh `eventTime` (or `new Date().toISOString()`)
  on each call and writes `ON CONFLICT(event_key) DO NOTHING`
  (server/dbCore.ts:547); `reviewStore` likewise writes a fresh `event_time`
  with the same conflict target (server/reviewStore.ts:107, migration 019).
- `appendProviderCallEvent` writes `ON CONFLICT(id) DO NOTHING` and the late
  completion merge writes `ON CONFLICT(id) DO UPDATE` (server/dbCore.ts:280,
  server/providerResilience.ts:788-790, migration 017).
- `recordExternalAcquisitionObservations` supplies `observedAt` with
  `ON CONFLICT(observation_key) DO NOTHING` (server/dbCore.ts:505, migration 062).
- `captureObservation` omits `created_at` and writes
  `ON CONFLICT(observation_key) DO NOTHING` (server/phaseBObservationOutbox.ts:71-76,
  migration 081).
- `classificationDiagnostics` omits `created_at` and writes
  `ON CONFLICT(observation_key) WHERE observation_key IS NOT NULL DO NOTHING`
  (server/classificationDiagnostics.ts:71-78, migration 081's partial unique index).
- `creatorFocusClassifier` supplies `observed_at` with
  `ON CONFLICT(snapshot_key) DO NOTHING RETURNING id`
  (server/evidenceEngine/creatorFocusClassifier.ts:24, migration 057).
- `candidateCorpus`/`persistentResearchPhase3` omit `created_at` and write
  `ON CONFLICT(occurrence_key) DO NOTHING` (server/candidateCorpus.ts:71,
  migration 023).

Every partitioned migration below must therefore keep a small non-partitioned
identity-guard table and write it in the **same transaction** as the partition
row. Each guard keeps the exact original primary-key/unique identity (including
`id` where the parent primary key is widened) plus the one canonical timestamp
used as the partition key. That preserves both duplicate rejection and the old
conflict target; the partitioned parent retains its partition-compatible
composite key only for partition-local uniqueness and foreign-key support.

| Source table | Original identities (kept globally) | Non-partitioned guard and canonical timestamp | Write / conflict-target rule |
|---|---|---|---|
| `provider_call_events` | m017 `id` PK | `provider_call_event_identity_guards` (`id` PK, `occurred_at`) | On first write compute `occurred_at` once and insert the guard with `ON CONFLICT(id) DO NOTHING RETURNING id, occurred_at`; insert the partition row with that returned `id`/`occurred_at` only when the guard inserted. On the late-completion merge path upsert the guard (`ON CONFLICT(id) DO UPDATE SET id=EXCLUDED.id RETURNING id, occurred_at`, which returns the original canonical time), then upsert the parent row with `ON CONFLICT(id, occurred_at) DO UPDATE SET ...`. Never change the guard's canonical `occurred_at`; resolve `id`-only lookups through the guard. |
| `external_acquisition_observations` | m062 `id` PK, `UNIQUE(observation_key)` | `external_acquisition_observation_identity_guards` (`id` PK, `observation_key` unique, `observed_at`) | The writer already supplies `observedAt`: insert the guard with generated `id` and that timestamp, `ON CONFLICT(observation_key) DO NOTHING RETURNING id, observed_at`, then insert the partition row only when the guard inserted, using the same `id` and `observed_at`. Existing `ON CONFLICT(observation_key)` targets resolve against the guard; lookups by `observation_key` recover `id`/`observed_at` through it. |
| `channel_sightings` | m007 `id` PK (sequence), `UNIQUE(query_run_id, channel_id, search_lane, page_number)` | `channel_sighting_identity_guards` (`id` PK, unique `(query_run_id, channel_id, search_lane, page_number)`, `observed_at`) | Allocate `id` from `channel_sightings_id_seq` and compute `now()` once; insert the guard `ON CONFLICT(query_run_id, channel_id, search_lane, page_number) DO NOTHING RETURNING id, observed_at`, then insert the partition row with that `id`/`observed_at` only when the guard inserted. A replayed sighting with a new timestamp hits the guard and is skipped; the old conflict target stays valid on the guard. |
| `outcome_events` | m019 `id` PK, `UNIQUE(event_key)` | `outcome_event_identity_guards` (`id` PK, `event_key` unique, `event_time`) | Compute the fresh event timestamp once (preserving `appendOutcomeWith`'s per-write `eventTime` and `reviewStore`'s `now()`), generate `id` once, insert the guard `ON CONFLICT(event_key) DO NOTHING RETURNING id, event_time`, and write the partition row only on insert with that same `id` and `event_time`. A replay with the same `event_key` and a different timestamp hits the guard and adds no event; every `ON CONFLICT(event_key)` target moves to the guard. |
| `phase_b_observation_outbox` | m081 `id` PK, `UNIQUE(observation_key)` | `phase_b_observation_outbox_identity_guards` (`id` PK, `observation_key` unique, `created_at`) | Existing inserts omit `created_at` and use `ON CONFLICT(observation_key) DO NOTHING`: compute `now()` once, insert the guard with generated `id`, `observation_key` and that `created_at`, `ON CONFLICT(observation_key) DO NOTHING RETURNING id, created_at`, and insert the partition outbox row only when returned. Updates/deletes/lookups by `observation_key` join the guard to obtain `(id, created_at)`; the retirement delete removes the guard row in the same transaction after copying to `phase_b_observation_retirements`. The conflict target moves to the guard. |
| `production_classification_diagnostics` | m036 `id` PK; m081 partial `UNIQUE(observation_key) WHERE observation_key IS NOT NULL` | `classification_diagnostic_identity_guards` (`id` PK, partial unique `observation_key` `WHERE observation_key IS NOT NULL`, `created_at`) | Generate `id` and compute `now()` once. When `observation_key` is non-null, insert the guard `ON CONFLICT(observation_key) WHERE observation_key IS NOT NULL DO NOTHING RETURNING id, created_at`; on conflict, read the existing `id` from the guard. When `observation_key` is null, insert the guard unconditionally (multiple null keys remain allowed, preserving partial-index semantics). Insert the partition diagnostic only when the guard inserted, with the same `id`/`created_at`; the old conflict target moves to the guard and lookup by `observation_key` uses the guard. |
| `creator_focus_classification_snapshots` | m057 `id` PK, `UNIQUE(snapshot_key)` | `creator_focus_snapshot_identity_guards` (`id` PK, `snapshot_key` unique, `observed_at`) | The writer already supplies `observed_at`: generate `id`, insert the guard `ON CONFLICT(snapshot_key) DO NOTHING RETURNING id, observed_at`, and insert the partition snapshot only when returned, with that `id`/`observed_at` (`RETURNING id` preserves the writer's contract). Duplicate `snapshot_key` with a different timestamp is rejected by the guard; the conflict target and lookups move to the guard. |
| `corpus_candidate_occurrences` | m023 `id` PK, `UNIQUE(occurrence_key)` | `corpus_candidate_occurrence_identity_guards` (`id` PK, `occurrence_key` unique, `created_at`) | Existing inserts omit `created_at`: generate `id`, compute `now()` once, insert the guard `ON CONFLICT(occurrence_key) DO NOTHING RETURNING id, created_at`, and insert the partition row only when returned with that `id`/`created_at`. The conflict target moves to the guard. |

These guards cover every unique identity changed by the partition keys above,
including the sibling `observation_key` tables at
`external_acquisition_observations`/`phase_b_observation_outbox` and the
additional logical keys/primary keys found in `provider_call_events`,
`production_classification_diagnostics`, `creator_focus_classification_snapshots`
and `corpus_candidate_occurrences`. During the copy-and-swap build, populate each
guard from the old table in the same maintenance transaction and assert guard
counts equal the source row count, no key is missing and no canonical timestamp
differs; never manufacture guards only for new writes. During online cutover,
freeze writes or dual-write through the guard path. Never delete or rewrite a
guard row while a matching partition row exists: when a row is intentionally
deleted (for example, an outbox retirement), remove its guard row in the same
transaction; when an archived partition is detached and dropped, remove only the
corresponding guard rows after confirming no retained FK, evaluation dataset or
replay path needs them. Every logical-key lookup must join the guard to recover
the partition key rather than scanning all partitions; range queries that
already carry the time column continue to prune partitions.

### 3.2 Immutable-safe child-key and parent-key migrations

Adding composite key columns to an immutable table cannot use
`ALTER TABLE ADD COLUMN` followed by an in-place `UPDATE` backfill. The
immutability triggers (`reject_immutable_event_mutation()`) affect the partitioned
parents `outcome_events` (migration 019),
`production_classification_diagnostics` (036),
`creator_focus_classification_snapshots` (057) and
`corpus_candidate_occurrences` (023), as well as the immutable children
`frontier_action_outcomes` (020), `query_verified_outcome_attributions` (066),
`gap_specific_investigation_plans` (058), `review_eligibility_decisions` (060),
`creator_focus_advisory_events` (064), and the other immutable tables listed in
section 2. They reject every `UPDATE` and `DELETE`. Use a shadow copy-and-swap
for every immutable table (parent and child) that needs added key columns or
changed constraints:

1. Create a shadow table with the final schema: the added key columns (for
   example `outcome_event_time`, `diagnostic_created_at` or
   `snapshot_observed_at`), partition-compatible composite PK/unique constraints,
   composite FKs with `ON DELETE RESTRICT`, pair CHECK constraints so a nullable
   FK id and its new timestamp are non-null together (PostgreSQL `MATCH SIMPLE`
   would otherwise skip enforcement when one composite column is NULL), all
   existing CHECK constraints, defaults, indexes, comments and ownership, and a
   recreated `BEFORE UPDATE OR DELETE` trigger using
   `reject_immutable_event_mutation()`. A partitioned parent shadow is declared
   `PARTITION BY RANGE (...)` with its first partitions already attached.
2. Populate the shadow with `INSERT ... SELECT` joining the authoritative parent
   to derive the new key column (`query_verified_outcome_attributions` joins
   `outcome_events` on `event_key`; `frontier_action_outcomes` joins
   `outcome_events` on `source_outcome_event_key` when non-null;
   `creator_focus_classification_snapshots` joins
   `production_classification_diagnostics` on `classification_diagnostic_id`;
   each immutable child joins `creator_focus_classification_snapshots` on its
   snapshot id and/or `production_classification_diagnostics` on its diagnostic
   id). Generate deterministic guard rows in the same maintenance transaction for
   partitioned parents. No row in an immutable old table is updated or deleted.
   Run in bounded batches or a maintenance-window transaction, then verify row
   counts, aggregate checksums, non-null matched pairs and zero orphan rows.
3. Freeze writes to the affected tables during the swap (or dual-write through a
   temporary capture trigger populated consistently during the copy). In a short
   transaction, rename each old table to `*_pre_partition`, rename the shadow to
   the canonical name, re-point/recreate every inbound FK, index, trigger and
   ownership entry, and verify every trigger is enabled (`pg_trigger.tgenabled`).
   Keep the old table until the off-host backup and smoke queries pass, then drop
   it separately; never run `UPDATE`/`DELETE` on it. Mutable children (those
   without an immutability trigger) may instead use `ALTER TABLE ADD COLUMN`,
   bounded join backfill, pair CHECK/NOT NULL, and a composite FK added `NOT
   VALID` then `VALIDATE`ed in a maintenance window.

Specifically:

- `outcome_events` itself is immutable: rebuild its partitioned parent shadow
  with PK `(id, event_time)`, unique `(event_key, event_time)`, its indexes and
  trigger, and populate `outcome_event_identity_guards`. Its immutable children
  are shadow-rebuilt, not updated:
  `query_verified_outcome_attributions` adds `outcome_event_time TIMESTAMPTZ NOT
  NULL` (populated from the join), replaces its single-column FK with
  `(outcome_event_key, outcome_event_time) REFERENCES
  outcome_events(event_key, event_time) ON DELETE RESTRICT`, and preserves
  `attribution_key UNIQUE`, its existing indexes and its immutability trigger;
  `frontier_action_outcomes` adds nullable
  `source_outcome_event_time TIMESTAMPTZ`, keeps the pair CHECK
  `(source_outcome_event_key IS NULL) = (source_outcome_event_time IS NULL)`,
  replaces the single-column FK with the composite FK to
  `outcome_events(event_key, event_time) ON DELETE RESTRICT`, and preserves its
  immutability trigger and the inbound `research_coverage_projection_events.outcome_key`
  reference (re-point it after the swap).
- `production_classification_diagnostics` itself is immutable: rebuild its
  partitioned parent shadow with PK `(id, created_at)`, partial unique
  `(observation_key, created_at) WHERE observation_key IS NOT NULL` and its
  trigger, and populate `classification_diagnostic_identity_guards`. All twelve
  child tables listed in section 3 get `diagnostic_created_at` and the composite
  FK; immutable ones go through shadow copy-and-swap, mutable ones through the
  bounded `ALTER`/backfill/validate path above. No child is left with only a
  single-column FK to the partitioned parent.
- `creator_focus_classification_snapshots` itself is immutable: its shadow adds
  `diagnostic_created_at NOT NULL` (populated by joining diagnostics on
  `classification_diagnostic_id`), PK `(id, observed_at)`, unique
  `(snapshot_key, observed_at)`, composite FK
  `(classification_diagnostic_id, diagnostic_created_at) REFERENCES
  production_classification_diagnostics(id, created_at) ON DELETE RESTRICT`,
  its other existing FKs (including
  `evidence_coverage_snapshots`/`calibration_artifacts` `ON DELETE RESTRICT`),
  indexes, trigger and `creator_focus_snapshot_identity_guards`.
  Its three immutable inbound children (`gap_specific_investigation_plans`,
  `review_eligibility_decisions`, `creator_focus_advisory_events`) are each
  shadow-rebuilt with BOTH `diagnostic_created_at` and `snapshot_observed_at`
  (nullable for nullable FK ids, with pair CHECKs), both composite FKs
  preserving `ON DELETE RESTRICT`, preserved indexes and their immutability
  triggers. Re-point inbound FKs to `review_eligibility_decisions` (from
  `review_eligibility_events`/`review_eligibility_projection`) and any other
  recreated table after the swap.
- `corpus_candidate_occurrences` itself is immutable: rebuild it by shadow
  copy-and-swap as a partitioned parent with PK `(id, created_at)`, unique
  `(occurrence_key, created_at)`, its immutability trigger and
  `corpus_candidate_occurrence_identity_guards`.

No destructive step in this section is executed as part of Stage 0; this is a
review-only plan that requires the off-host backup and explicit approval first.

The maintenance job pre-creates next month's partition in advance, attaches it,
and detaches/drops only partitions whose retention class has expired. Never
drop a partition while an external foreign key, evaluation dataset, or
correctness chain still references a row inside it. Test detach/drop in a
restore clone first, including `ON DELETE RESTRICT` behavior. Application query
changes are part of each partition migration, not an afterthought.

Disk headroom requirement: at least 1.5x the largest table's total size before
copy/swap. With 16 GB free, start with `provider_call_events` (2.3 GB) only
after off-host dump removal or an external disk is available.

## 4. TOAST trimming pattern (mutable tables only)

Use primary-key batches so each transaction is short and resumable. The only
immediate payload trim in this plan is the mutable outbox table:

```sql
WITH batch AS (
  SELECT id
    FROM phase_b_observation_outbox
   WHERE status = 'COMPLETED'
     AND completed_at < now() - interval '7 days'
     AND payload <> '{}'::jsonb
   ORDER BY created_at
   LIMIT 500
   FOR UPDATE SKIP LOCKED
)
UPDATE phase_b_observation_outbox o
   SET payload = '{}'::jsonb,
       updated_at = now()
  FROM batch
 WHERE o.id = batch.id;
```

Repeat until zero rows, then `VACUUM (ANALYZE)` and schedule `VACUUM FULL` in a
maintenance window.

Do **not** run an `UPDATE` against `production_classification_diagnostics` or
`creator_focus_classification_snapshots`: both have immutable triggers that
reject every update/delete. Their large JSON can only be reclaimed through the
separate payload store / archive / partition strategy in sections 2–3. If a
future mutable payload table is introduced, preserve its shape checks: arrays
(`evidence_items`, `provider_execution`, and the creator-focus array fields) must
be written with `'[]'::jsonb`, objects (`normalized_input`, `staged_report`, and
the creator-focus object fields) with `'{}'::jsonb`. Check references from
evaluation datasets, review decisions, corrective learning incidents, and Phase B
worklists before expiring any row or partition.

## 5. Off-host backup plan

Current backups are logical `pg_dump` archives made by Coolify on the database
host. That protects against table corruption but not host loss, disk exhaustion,
or ransomware.

Target design:

- Destination: an S3-compatible bucket (Cloudflare R2, Backblaze B2, or AWS S3)
  with versioning and server-side encryption, or a second host via encrypted
  `restic` over SSH. **Credentials/endpoint/bucket are not available yet; this is
  the blocking input.**
- Copy every successful Coolify dump with checksum verification:
  `rclone copy --checksum --immutable <dump> remote:<bucket>/postgres/YYYY/MM/`
  plus a local SHA-256 sidecar.
- Retain off-host: 7 daily, 4 weekly, 3 monthly; keep the latest two dumps and
  one weekly dump locally.
- Weekly restore drill: download the latest object, run `pg_restore --list`, then
  a full decode/restore into a disposable database and execute smoke queries
  (migrations current, core table counts, `SELECT 1`).
- Alert when free space on the database host drops below 20 GB, when a dump is
  older than 26 hours, or when the off-host checksum differs.
- RPO today is 24 hours (daily logical dump). If the target requires less, add
  WAL archiving/PITR (pgBackRest or wal-g) as a later stage; do not mix that into
  Stage 0.

Do not delete any existing dump until the off-host object has been downloaded
and verified independently. The verified 2026-12-22 dump is the current restore
point.

## 6. Verification checklist

For every retention/partition action record:

- before/after `pg_total_relation_size`, `pg_database_size`, host `df -h`;
- rows selected, rows updated/deleted, batches, elapsed time, locks waited;
- `VACUUM`/`VACUUM FULL` duration and resulting size;
- query plans for `getActiveQueryRunQueryIds`, query-quality aggregation, and
  dashboard reads before/after;
- backup object checksum and restore-drill result.

Rollback for a payload move or table/partition swap requires the off-host
backup; take a fresh dump before each destructive batch. Row-level trim
rollback is impossible after `VACUUM FULL` unless the off-host backup contains
the rows.
