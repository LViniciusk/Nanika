# Frontend Architecture

## Documentation Status

Describes the current organization of the Vue 3 SPA in `frontend/`.

## Authoritative repository sources

- `frontend/package.json` — dependencies and build, lint, and test scripts.
- `frontend/vite.config.ts` — Vite and Vitest configuration.
- `frontend/src/main.ts` — application bootstrap.
- `frontend/src/app/router/index.ts` — routes and redirects.
- `frontend/src/pages/` — routable pages.
- `frontend/src/widgets/` — explorer, shell, media viewer, and settings.
- `frontend/src/features/` — transfers, storage moves, sharing, and Vault unlocking.
- `frontend/src/entities/` — reactive state and domain API clients.
- `frontend/src/shared/` — HTTP client, cryptography, Web Workers, runtime config, and base UI.

## Out of Scope

Visual regression test suites (`frontend/visual/`) and browser performance benchmarks.

---

## Layered Organization (FSD)

The codebase follows **Feature-Sliced Design** statically enforced by `steiger`:

```text
app ──► pages ──► widgets ──► features ──► entities ──► shared
```

- `shared/`: HTTP client utilities, cryptographic primitives (`libsodium-wrappers-sumo`, `@noble/hashes`), thumbnail generation, video streaming, and runtime config (`app-config.ts`).
- `entities/`: user/session state, Drive tree and trash (`drive-entry`), storage units (`storage`), `vault`, `pubshare`, and `kasumi`.
- `features/`: transfer engine (`file-transfer`), resumable cross-drive moves (`storage-move`), file actions, public links (`file-share`), Vault unlocking (`vault-lock`), and command palette.
- `widgets/`: `drive-shell` (layout, navigation, command bar), `drive-explorer` (list/grid, multi-selection, drag-and-drop), `computer-view`, `media-viewer`, and `settings-dialog`.
- `pages/`: `login`, `auth-callback`, `vault-setup`, `drive` (`VaultHomePage.vue`), `pubshare`, `kasumi`, and `shared-file`.

## Core Data Flow

1. **Startup:** `main.ts` loads `app-config.ts` (container runtime environment variables) and mounts the `router`.
2. **Vault Unlock:** the passphrase derives the Master Key locally (`Argon2id`), unlocking the `Vault Key` strictly in session memory.
3. **On-Demand Catalog:** `GET /tree` delivers encrypted folders and files in batches; visible names and icons are decrypted progressively inside the open folder.
4. **Unified Transfers:** uploads, ZIP/single-file downloads, pending-transfer resumes, and storage moves share the floating `.upload-panel` (with a close lock while active and pending-list reset on close).
5. **Native Viewing:** `media-viewer` decrypts byte ranges on demand for video/audio (with HTTP `Range` support), PDF, text/code, images, and archive files.
