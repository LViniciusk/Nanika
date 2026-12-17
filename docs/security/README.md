# Security

Nanika's security relies on **client-side cryptography**, purpose-separated key hierarchy, and strict isolation between database ownership and content encryption keys.

## Key Hierarchy

```text
Passphrase + Normalized Email
   │ Argon2id (Web Worker)
   ▼
Master Key (32 B, transient)
   │ XChaCha20-Poly1305
   ▼
Vault Key (32 B, in unlocked session memory)
   │ XChaCha20-Poly1305
   ▼
Per-file / metadata FDK (32 B)
   │ XChaCha20-Poly1305 (4 MiB chunks, NANI format)
   ▼
Ciphertext in Local Storage or Google Drive
```

## Documents

- [Zero-Knowledge in Nanika](zero-knowledge.md) — what stays on the client, what the server sees, and per-provider limitations.
- [Cryptographic Model](crypto-model.md) — primitives, nonces, `NANI` format, Pubshare, and public links.
- [Key Lifecycle](keys-lifecycle.md) — creation, unlocking, passphrase rotation, locking, and revocation.
- [My Drive Format (`NANI`)](../architecture/my-drive-format.md) — binary header specification and encrypted byte ranges.
- [Trust Boundaries](../architecture/trust-boundaries.md) — trust split between browser, backend, and storage providers.
