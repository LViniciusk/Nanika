# Architectural Decisions

Summary of active structural decisions in the repository:

1. **`NANI` binary format for My Drive:** strict reader with an authenticated header (`XChaCha20-Poly1305`), 4 MiB chunks, and `BLAKE3` digest verification for resume ([my-drive-format.md](../architecture/my-drive-format.md)).
2. **Unified initial schema (`nanika`):** migrations consolidated into `backend/schema/baseline.sql` and validated at runtime against `backend/schema/authority.json`.
3. **Profile separation (`public` and `self-hosted`):** fail-closed to `public` by default; `NANIKA_UPLOAD_ORIGIN` required for direct upload routing in production.
4. **Minimal Google Drive scope:** linked accounts use only `drive.file` with direct browser traffic; the optional Kasumi module uses a separate Service Account with `drive.readonly`.
5. **Server-side chunk-encrypted Pubshare:** all storage uses authenticated chunks and thumbnails with per-file keys wrapped by `PUBSHARE_MASTER_KEY`.
