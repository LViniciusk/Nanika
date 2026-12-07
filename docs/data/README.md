# Data and Storage

## PostgreSQL Schema

The initial database structure is consolidated in `backend/schema/baseline.sql` and verified against `backend/schema/authority.json` by `DatabaseMigration`:

- **Identity and sessions:** `users`, `user_sessions`, `banned_ips`.
- **My Drive and sharing:** `folders`, `files`, `file_chunks`, `pinned_folders`, `shared_links`, `share_access_logs`, `share_transfers`.
- **External storage and moves:** `user_external_storages`, `google_link_claims`, `google_share_permissions`, `storage_move_jobs`, `storage_move_items`, `storage_move_chunks`, `pending_storage_move_reconciliations`.
- **Pubshare and Kasumi:** `pubshare_items`, `pubshare_upload_chunks`, `pubshare_settings`, `kasumi_vaults`.
- **Garbage collection:** `pending_local_deletions`, `pending_external_deletions`.

## On-Disk Storage (`nanika_storage` / `/app/nanika_storage`)

- `<file_id>.dat` and `<file_id>.proxy.dat`: `NANI` encrypted payloads managed in 4 MiB chunks by `FileChunker`.
- `storage-moves/`: temporary staging area (`item-<id>.part`) and quarantine directory during atomic cross-provider moves.
- `pubshare/` (or `PUBSHARE_ROOT`): chunks (`<id>/<index>.enc`) and thumbnails (`<id>/thumb.enc`) encrypted server-side by `PubshareStorage`.
