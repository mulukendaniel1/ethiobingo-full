# Physical database backup (separate from the online backup system)

## How the online backup works (read from the source)
botbackend/src/services/BackupService.ts lists and dumps every collection of botbackend's default database connection. It is reachable at /api/admin/backup. Physical data is in a different database, so this service does not include it and must not be extended to.

## Rules for the physical database
1. Physical data lives only in the database named by PHYSICAL_DB_NAME (must start with `physical`).
2. Backups are made with a separate job against that one database, for example `mongodump --db <PHYSICAL_DB_NAME>`, writing to PHYSICAL_BACKUP_DIR. The configuration check rejects `./backups`, `backups` and `/app/backups` (the online defaults) and requires a path segment starting with `physical`.
3. Use a dedicated MongoDB user for physicalbackend. Grant it access to the physical database only. Grant it `insert` and `find` only on `physical_audit`, so the audit log is append-only at the database level, not just in code. A second user, held by the operator of the server, runs backups with read access to the physical database only.
4. Use a dedicated Redis ACL user limited to the `physical:*` key pattern.
5. After every round, and again at session close, export the audit anchor (last seq and hash) onto the printed or saved report. It is the only way to detect removal of the newest audit records.
6. Restore tests: restore into a scratch database whose name starts with `physical`, run the audit verification, and compare the anchor.

## Status
Design only in Phase 2. The backup script, restore script and MongoDB role definitions are not written yet and have not been run anywhere. They arrive in Phase 10.
