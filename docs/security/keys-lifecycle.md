# Key Lifecycle

## 1. Vault Initialization

1. On first sign-in (`vault-setup`), the client generates a random 32-byte `Vault Key` via CSPRNG (`crypto.getRandomValues`).
2. The user sets a passphrase; the Web Worker derives the `Master Key` via Argon2id.
3. The `Vault Key` is encrypted with the `Master Key` (`vault_verification`) and submitted to the server via `POST /api/vault/init` with `operation: "create"` (optimistic create-once guard).

## 2. Unlocking and Locking

- **Unlock:** `GET /api/vault/verification` returns the encrypted envelope; the client re-derives the `Master Key`, unwraps the `Vault Key` into memory, discards the `Master Key` immediately, and begins on-demand decryption of the active view (Drive or Trash).
- **Manual lock / logout / user switch:** clears the `Vault Key`, decrypted name cache, and temporary object/viewer URLs from memory, stopping in-flight browser reads and storage moves.

## 3. Passphrase Rotation

1. The user supplies both the current passphrase and the new passphrase in settings.
2. The client validates the current passphrase by decrypting `vault_verification`, derives the new `Master Key`, and re-wraps the **same** `Vault Key`.
3. `POST /api/vault/init` with `operation: "rotate"` requires `previous_vault_verification` to match the stored value (`409` on concurrent modification), updating verification without re-encrypting existing files or FDKs.

## 4. External Keys and Server Secrets

- **Google Drive OAuth:** `client_secret` and `refresh_token` remain strictly on the backend/PostgreSQL; the browser receives short-lived access tokens or upload session URLs as needed and never writes unencrypted files.
- **`JWT_SECRET` and `PUBSHARE_MASTER_KEY`:** managed exclusively through backend environment variables and validated at startup (`DeploymentConfig`).
- **Account deletion (`DELETE /users/me`):** removes database records, schedules/cleans local and external files, and invalidates all JWT sessions.
