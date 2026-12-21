# Glossary

- **Vault:** A user's private encrypted context, unlocked in browser memory.
- **Master Key:** Transient 32-byte key derived via Argon2id from the user's passphrase and normalized email.
- **Vault Key:** Random 32-byte key protected by the `Master Key` that wraps `FDK`s and private metadata.
- **FDK (File Data Key):** Per-file or per-shared-folder 32-byte symmetric key.
- **`NANI`:** Authenticated binary format used by My Drive (`XChaCha20-Poly1305` in 4 MiB chunks + `BLAKE3` digest for resume).
- **Local Storage:** Encrypted blocks persisted by the backend under `/app/nanika_storage` via `FileChunker`.
- **Google Drive:** External storage provider per linked account (`drive.file`), with ciphertext transferred directly by the browser.
- **Storage Move:** Resumable physical move between Local Storage and linked Google Drive accounts.
- **Pubshare:** Public sharing area with server-side per-block encryption (`PUBSHARE_MASTER_KEY`).
- **Kasumi (`self-hosted`):** Optional reader for external vaults via a Google Service Account (`drive.readonly`) with client-side decryption.
- **Control plane:** Backend coordination for sessions, authorization, OAuth, and metadata, without proxying private media.
- **JTI:** Unique JWT session identifier used for individual or global session revocation.
