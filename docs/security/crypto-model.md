# Cryptographic Model

## Primitives

| Usage | Algorithm / Parameters | Execution Location |
| --- | --- | --- |
| Derivation salt | BLAKE2b (`crypto_generichash`, 16 B over normalized email) | Browser (`master-key.ts`) |
| Master Key derivation | Argon2id (`crypto_pwhash`, 32 B) | Browser (`master-key.worker.ts`) |
| Authenticated symmetric encryption | XChaCha20-Poly1305 detached (24 B nonce, 16 B MAC tag) | Browser / Server (Pubshare) |
| Resume integrity | BLAKE3 (32 B over plaintext bytes) | Browser (`recovery-file.ts`) |
| Account passwords (auth) | Argon2id / server-side hash + signed JWT | Backend (`AuthService`) |

## Format and Enveloping (`NANI`)

- **Names and keys:** URL-safe Base64 encoded without padding as `nonce(24) || mac(16) || ciphertext`.
- **`encrypted_fdk`:** concatenates the `FDK` protected by the `Vault Key` and the file's BLAKE3 digest (protected by the same key) separated by `.`.
- **Data files:** follow the authenticated `NANI` container format in `4,194,304`-byte chunks with a 16-byte Poly1305 tag per chunk. Binary details and per-chunk nonce derivation are in [my-drive-format.md](../architecture/my-drive-format.md).

## Public Links and Resume

- **Local public share:** the browser re-wraps or exposes the file key in the URL `#` fragment (`drive-file-secret.ts`); the backend stores only public metadata, optional password verification, and access counters.
- **Local resume:** when re-uploading an interrupted file, the client recomputes the BLAKE3 digest before retransmitting chunks, rejecting any file different from the original upload even if it has the same size.

## Server-Side Pubshare

- Each upload receives its own random key wrapped by the 32-byte `PUBSHARE_MASTER_KEY` (`crypto_secretbox_easy`).
- 4 MiB chunks and thumbnails are written exclusively in authenticated `nonce(24) || mac(16) || ciphertext` envelopes (`PubshareStorage`).
