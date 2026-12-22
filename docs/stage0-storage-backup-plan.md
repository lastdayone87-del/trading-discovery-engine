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
| `provider_call_events` | `RANGE (occurred_at)` monthly | Parent PK becomes `(id, occurred_at)`. No inbound FKs currently; queries by `id` still use the leading `id` or add `occurred_at` on partition pruning paths. |
| `external_acquisition_observations` | `RANGE (observed_at)` monthly | Parent PK `(id, observed_at)`, unique `(observation_key, observed_at)`. No inbound FKs currently; application lookups by `observation_key` must supply/join `observed_at` or use a separate global-key guard. |
| `channel_sightings` | `RANGE (observed_at)` monthly | Parent PK `(id, observed_at)`, unique `(query_run_id, channel_id, search_lane, page_number, observed_at)`. No inbound FKs currently. |
| `outcome_events` | `RANGE (event_time)` monthly | Parent PK `(id, event_time)`, unique `(event_key, event_time)`. `frontier_action_outcomes.source_outcome_event_key` and `query_verified_outcome_attributions.outcome_event_key` reference `event_key`; add the corresponding outcome event time column to each child, backfill it from the parent, and replace each FK with a composite FK `(event_key, event_time)` preserving `ON DELETE RESTRICT`. |
| `phase_b_observation_outbox` | `RANGE (created_at)` monthly | Parent PK `(id, created_at)`, unique `(observation_key, created_at)`. No inbound FKs; lookups by `observation_key` must also bound/join the partition key or use a global uniqueness table. |
| `production_classification_diagnostics` | `RANGE (created_at)` monthly if used | Parent PK `(id, created_at)`. Twelve child tables reference `(id)` (including `creator_focus_classification_snapshots`, review/decision, evidence, admission and corrective-learning tables). A partitioned swap requires adding `diagnostic_created_at` to every child, backfilling it, and replacing all single-column FKs with composite FKs preserving `ON DELETE RESTRICT`. Because of that fan-out, do the payload-table split in section 2 first; partition only after the child-key migration is designed and tested. |
| `creator_focus_classification_snapshots` | `RANGE (observed_at)` monthly if used | Parent PK `(id, observed_at)`, unique `(snapshot_key, observed_at)`. Three child tables reference `(id)`; add `snapshot_observed_at` and composite FKs preserving `ON DELETE RESTRICT` before any partition swap. Prefer the payload-table split in section 2 first. |
| `corpus_candidate_occurrences` | `RANGE (created_at)` monthly if retained | Parent PK `(id, created_at)`. No inbound FKs currently. Because the table is immutable, cleanup is only partition detach/drop after archive, or a full copy/swap rebuild from source evidence. |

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
