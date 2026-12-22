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

## 2. Retention classes and first actions

Sizes below are current physical sizes; reclaim estimates are approximate and
must be measured before and after each batch.

| Table | Current size | Class | Proposed retention | First action / expected reclaim |
|---|---:|---|---|---|
| `production_classification_diagnostics` | 4.11 GB (3.73 GB TOAST) | Diagnostic payload | Keep full rows 30 days; keep decision/status/lineage metadata to 180 days; delete unreferenced rows >180 days | Trim `normalized_input`, `provider_execution`, `evidence_items`, `staged_report` to `{}` for rows >30 days after confirming evaluation/review references; ~1.3–1.5 GB TOAST reclaim, then `VACUUM FULL` |
| `external_acquisition_observations` | 4.45 GB | Append-only observation log | 90 days raw; older rows archived off-host; partition monthly | Cap growth now; no immediate delete until archive exists |
| `evidence_documents` | 2.60 GB | Evidence/provenance | Keep 180 days; partition monthly; dedupe by `document_key` | Do not delete evidence; compress/archive raw payloads if needed |
| `phase_b_observation_outbox` | 2.36 GB (1.44 GB TOAST) | Completed outbox | Keep row identity/status/result reference; payload only 7 days | Set `payload='{}'` for `status='COMPLETED' AND completed_at < now()-interval '7 days'`; ~1.2 GB TOAST reclaim; payload is only read for non-completed rows |
| `provider_call_events` | 2.28 GB | Telemetry | 30 days raw + 365 days daily aggregates; partition monthly | Delete >30 days in batches after aggregate export; ~0.7–1.0 GB at current age mix, and bounds future growth |
| `corpus_candidate_occurrences` | 2.09 GB | Derived corpus | 90 days raw; rebuildable from evidence | Partition monthly; archive before deleting |
| `jobs` | 1.70 GB (563 MB TOAST) | Queue history | Existing 30-day terminal prune; keep payload for referenced runs | Raise prune batch from 2,000 to 10,000 per hourly sweep and alert if backlog grows; do not trim referenced payloads |
| `outcome_events` | 1.67 GB | Event ledger | 180 days; partition monthly | Archive >90 days to object storage; no immediate delete |
| `creator_focus_classification_snapshots` | 1.36 GB (880 MB TOAST) | Classification snapshot | Keep identity/status/probability; trim assertion/report JSON >30 days after sealed datasets | ~0.5–0.7 GB TOAST reclaim, then `VACUUM FULL` |
| `channel_sightings` | 1.09 GB | Discovery history | 180 days (query-quality window); partition monthly | No immediate delete; old confirmed history can be aggregated later |

Order of work:

1. Off-host copy and verify all old dumps, then remove local copies only with
   explicit approval (frees ~19.5 GB, more than doubling free space).
2. Trim `phase_b_observation_outbox.payload` >7 days and run `VACUUM FULL`.
3. Trim heavyweight diagnostic and creator-focus JSON >30 days and run
   `VACUUM FULL` on each table.
4. Add `provider_call_events` retention (30 days raw plus daily aggregate) and
   terminal-jobs batch increase.
5. Partition the append-only tables, smallest first.

Every step must run in bounded batches with a statement timeout. `VACUUM FULL`
takes an `ACCESS EXCLUSIVE` lock and needs temporary free space close to the
table size; run one table at a time in a maintenance window. Plain `VACUUM`
alone does not return TOAST/heap space to the filesystem.

## 3. Partitioning

PostgreSQL cannot convert an existing table to a partitioned table in place.
For each candidate, use a new partitioned parent plus copy/swap, one table per
maintenance window, with the off-host backup completed first:

- `provider_call_events` — monthly `RANGE (occurred_at)`
- `external_acquisition_observations` — monthly `RANGE (observed_at)`
- `channel_sightings` — monthly `RANGE (observed_at)`
- `outcome_events` — monthly `RANGE (event_time)`
- `production_classification_diagnostics` — monthly `RANGE (created_at)` if
  trimming alone is insufficient
- `phase_b_observation_outbox` — monthly `RANGE (created_at)` after payload trim

The maintenance job creates next month's partition in advance, attaches it, and
detaches/drops only partitions whose retention class has expired. Do not drop a
partition while a foreign key or evaluation dataset still references its rows.

Disk headroom requirement: at least 1.5x the largest table's total size before
copy/swap. With 16 GB free, start with `provider_call_events` (2.3 GB) only
after off-host dump removal or an external disk is available.

## 4. TOAST trimming pattern

Use primary-key batches so each transaction is short and resumable:

```sql
WITH batch AS (
  SELECT id
    FROM production_classification_diagnostics
   WHERE created_at < now() - interval '30 days'
     AND (evidence_items <> '{}'::jsonb OR staged_report <> '{}'::jsonb)
   ORDER BY created_at
   LIMIT 500
   FOR UPDATE SKIP LOCKED
)
UPDATE production_classification_diagnostics d
   SET evidence_items = '{}'::jsonb,
       staged_report = '{}'::jsonb,
       normalized_input = '{}'::jsonb,
       provider_execution = '{}'::jsonb
  FROM batch
 WHERE d.id = batch.id;
```

Repeat until zero rows, then `VACUUM (ANALYZE)` and schedule `VACUUM FULL` in a
maintenance window. Preserve `decision`, policy/catalog versions, ids, and
lineage. Check references from evaluation datasets, review decisions, corrective
learning incidents, and Phase B worklists before trimming a row.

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

Rollback for trimming is impossible after `VACUUM FULL` unless the off-host
backup contains the rows; take a fresh dump before each destructive batch.
