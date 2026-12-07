# My Drive File Format

## Nanika Container

The Nanika container format is used for private My Drive files, with the same binary layout on local disks and Google Drive. Public My Drive links read this same container using the per-file key. Vaults synced by Kasumi Desktop use the public Kasumi protocol.

Each file uses a random 32-byte key and a random 24-byte base nonce. Header integers are encoded in little-endian. Offsets below are zero-based.

| Offset | Bytes | Field |
| --- | ---: | --- |
| 0 | 24 | Base nonce |
| 24 | 8 | Plaintext file size, `uint64` |
| 32 | 4 | ASCII magic marker `NANI` |
| 36 | 4 | Encrypted metadata length `M`, `uint32` |
| 40 | 16 | Authentication tag for header and metadata |
| 56 | `M` | Encrypted metadata |
| `56 + M` | variable | Encrypted content chunks |

The metadata payload is a UTF-8 JSON object. The optional `thumb` field stores the thumbnail as a data URL in an image format allowed by the frontend. `M = 0` indicates no metadata. The full prefix is capped at 2 MiB, so `M` ranges from 0 to 2,097,096 bytes.

The format uses XChaCha20-Poly1305 with detached 16-byte tags. The first 40 bytes act as associated data authenticating both the metadata and the content chunks. The metadata nonce is the base nonce XORed with `ff ff ff ff ff ff ff ff` in the last eight bytes. For chunk `i`, XOR those same eight bytes with the big-endian representation of `i`. Chunk indexing starts at zero. Every new encryption generates a fresh base nonce. Local resume reuses the original ciphertext only after verifying content identity.

Each chunk contains the 16-byte tag followed by the ciphertext. The plaintext chunk capacity is `C = 4,194,304` bytes. The final chunk holds only the remaining bytes. For a file with `P` plaintext bytes and a prefix of `H = 56 + M` bytes, chunk `i` starts at `H + i × (16 + C)`. Total container size is `H + P + 16 × ceil(P / C)`. Empty files occupy only the authenticated prefix. Readers validate geometry and total size before computing or fetching byte ranges. HTTP byte ranges end at the last included byte.

## Resume

The client computes a 32-byte BLAKE3 digest over the exact bytes that will be encrypted. The wrapped key entry stored in `encrypted_fdk` holds the key and that digest as two standard Base64 strings joined by `.`. The same Vault key protects both strings. Public share URL fragments continue to carry only the 32-byte key. Before resuming, the client compares the unwrapped digest under the Vault key against the digest of the selected file. Local resume reconstructs the header and chunks using the nonce and metadata from the recorded upload. Google recovery can either start a new upload session from scratch or finalize an object that Google has already confirmed as complete.

Clients require the `NANI` magic marker and header authentication before reading encrypted byte ranges. To recover files created by earlier pre-release formats, use the client version that encrypted them and re-import them through the current client.

## Validation Criteria

- Open, download, generate thumbnails, play, and seek inside empty files, files with and without thumbnails, and multi-chunk files.
- Exercise local resume with already uploaded parts and Google recovery via resumable sessions, including rejecting a different file of identical size.
- Validate anonymous link reads across aligned ranges and ranges crossing an upload transport chunk boundary.
- Compare time-to-first-frame, seek latency, continuity, stalls, and memory usage against the same browser, network, and fixture matrix as the baseline.
- Separately validate Kasumi Desktop against a synced vault with loose files, packed files, and chunked files.
