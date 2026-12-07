# Trust Boundaries

Nanika splits responsibilities between the **browser** (plaintext and private user keys zone) and the **server/infrastructure** (control, authorization, and encrypted storage zone).

```text
Browser (plaintext + keys)
   ├── Client-side encryption / decryption (NANI)
   └── Direct ciphertext upload ──────────────────► Google Drive
   │
   ▼ HTTPS (ciphertext + metadata)
C++ / Crow Backend (authorization + control plane)
   ├── PostgreSQL (users, folders, metadata, shares, jobs)
   └── Local Storage (/app/nanika_storage: encrypted chunks)
```

## What Lives in Each Zone

| Zone | Accessible Data | No Access To |
| --- | --- | --- |
| **Browser** | Passphrase, Master Key, `Vault Key`, FDKs, and plaintext files | Third-party session tokens, OAuth `client_secret`, Kasumi Service Account |
| **Backend + PostgreSQL** | Identity (`user_id`), JWT sessions, folder hierarchy (`parent_id`), encrypted names, sizes, timestamps, and `encrypted_fdk` | Passphrase, `Vault Key`, My Drive file keys |
| **Google Drive** | Encrypted blobs within the restricted `drive.file` scope | Complete user vault structure (no plaintext names in private cloud storage) |
| **Pubshare** | Public/shared content encrypted on disk by the server's `PUBSHARE_MASTER_KEY` | Users' private Vault keys |

## Properties and Limits

- The backend validates ownership (`user_id`) on every authenticated route before reading or deleting records in PostgreSQL or files on disk.
- Operational metadata (byte sizes, file counts, parent-child relationships) exists in the database for quota accounting, pagination, and garbage collection.
- For My Drive public shares, the file key is carried in the **URL fragment (`#...`)**, which browsers never transmit in HTTP requests to the server.
