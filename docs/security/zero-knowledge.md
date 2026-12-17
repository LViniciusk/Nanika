# Zero-Knowledge in Nanika

In Nanika, **Zero-Knowledge** means the user's passphrase, `Vault Key`, and per-file `FDK`s are never sent to or stored in plaintext on the backend. The server stores encrypted blobs and operational metadata without cryptographic capability to decrypt the private vault.

## What Stays in the Browser

- Passphrase (never transmitted to the server) and transient `Master Key`.
- `Vault Key` in memory only while the vault is unlocked.
- Encryption and decryption of filenames, thumbnails, folder icons, and file contents.

## What the Server Observes

- Account identity (`email`, `user_id`), JWT sessions (`JTI`), and retention/quota settings.
- Logical structure (`parent_id`, item counts, plaintext `size_bytes`, timestamps, `storage_provider`).
- Wrapped names and keys (`encrypted_name`, `encrypted_fdk`), plus `name_hash` for same-directory uniqueness checks without revealing the original name.

## Scope by Module

| Area | Privacy Model |
| --- | --- |
| **My Drive (Local / Google Drive)** | End-to-end encryption (`NANI`); backend and Google receive ciphertext only. |
| **Public Links (`/share/:code`)** | Encrypted payload on the server; the file key travels in the URL fragment (`#...`), invisible to the server. |
| **Pubshare** | Public area encrypted at rest on the server (`PUBSHARE_MASTER_KEY`), not Zero-Knowledge with respect to the host operator. |
| **Kasumi (`self-hosted`)** | Encrypted vault read via Service Account (`drive.readonly`); decrypted client-side. |

## Known Limitations

- **Structural metadata:** directory tree shape, total storage usage, and access frequency can be observed by the server operator.
- **Lost passphrase:** there is no backend passphrase-reset recovery mechanism for an existing vault without the original passphrase.
- **Linked Google accounts:** the backend manages OAuth credentials (`drive.file`), while uploaded files remain encrypted before leaving the browser.
