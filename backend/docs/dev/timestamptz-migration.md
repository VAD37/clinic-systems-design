# TIMESTAMPTZ Migration (v0.10.0)

## Why

The codebase stored dates inconsistently:
- `vietmis_prescriptions.created_at_unix` and `next_exam_date` were **BIGINT** (unix seconds)
- `clients.last_examination_date` and `next_examination_date` were **TEXT** ("YYYY-MM-DD")

This caused:
- Pervasive `* 1000` / `/ 1000` arithmetic to convert between unix seconds and JS milliseconds
- `Number()` coercions because `pg` returns BIGINT as strings
- Complex `to_timestamp()` / `to_char()` / `AT TIME ZONE` chains in SQL views
- Timezone bugs when parsing Vietnamese dates on servers with non-VN locale

All four columns are now **TIMESTAMPTZ**. The `pg` driver returns native JS `Date` objects.

## What Changed

### Database columns

| Table | Old Column | Old Type | New Column | New Type |
|---|---|---|---|---|
| `vietmis_prescriptions` | `created_at_unix` | BIGINT | `created_at` | TIMESTAMPTZ |
| `vietmis_prescriptions` | `next_exam_date` | BIGINT | `next_exam_date_at` | TIMESTAMPTZ |
| `clients` | `last_examination_date` | TEXT | `last_examination_date` | TIMESTAMPTZ |
| `clients` | `next_examination_date` | TEXT | `next_examination_date` | TIMESTAMPTZ |

Raw text columns (`*_raw`) in vietmis tables are **unchanged** -- they're audit data from the crawler.

### TypeScript types (`shared/schema.ts`)

- `VietmisPrescription.created_at_unix: number | null` -> `created_at: Date | null`
- `VietmisPrescription.next_exam_date: number | null` -> `next_exam_date_at: Date | null`
- `Client.last_examination_date: string | null` -> `Date | null`
- `Client.next_examination_date: string | null` -> `Date | null`
- `CrawlerPrescriptionListRow.createdAtUnix: number | null` -> `createdAt: Date | null`

### Workflow event payloads

- `next_exam_date_unix: number | null` -> `next_exam_date_iso: string | null` (ISO 8601)
- `parseEventPayload()` accepts both formats for backward compatibility

### Parse utility

- `parseViDateToUnix()` renamed to `parseViDate()`, returns `Date | null`
- Old function kept as deprecated wrapper
- Now constructs dates with explicit UTC+7 offset instead of server-local timezone

### SQL view `v_clients_clinical`

- Removed `last_examination_unix` and `proposed_re_examination_unix` columns
- `last_examination_at` and `proposed_re_examination_at` are now direct TIMESTAMPTZ refs
- `days_since_last_examination` and `visited_last_*` calculations simplified

## How to Run

> **HISTORICAL — no longer runnable.** The timestamptz migration has already been
> applied to all databases, and the one-shot migration script (`src/db/migrate-timestamptz.ts`)
> has been **deleted** from the repo. The commands below are kept only as a record of how the
> migration was performed; they will not run today. New databases get TIMESTAMPTZ directly from
> `schema.sql` (see "For new databases" below).

### For existing databases (historical)

```bash
cd backend

# Dry run (shows what will change)
tsx --env-file=../.env.dev src/db/migrate-timestamptz.ts

# Execute migration
tsx --env-file=../.env.dev src/db/migrate-timestamptz.ts --confirm

# Recreate the view (safe to re-run)
tsx --env-file=../.env.dev src/db/init.ts
```

### For new databases

Just run `npm run db:init` -- the schema.sql already uses TIMESTAMPTZ.

## Timezone Convention

- All TIMESTAMPTZ values are stored internally as UTC by PostgreSQL
- Vietnamese dates from vietmis are parsed as UTC+7 (Asia/Ho_Chi_Minh)
- Display in VN timezone: `column AT TIME ZONE 'Asia/Ho_Chi_Minh'`
- Display as ISO 8601 UTC: `to_char(column AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')`

## Rollback

No automated rollback script provided. Take a database backup before running the migration:

```bash
pg_dump -h localhost -U clinic clinic > backup_pre_timestamptz.sql
```
