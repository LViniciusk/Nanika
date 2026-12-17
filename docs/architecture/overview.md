# Architecture Overview

## Documentation Status

Describes the components and boundaries of the versioned codebase. Instance-specific settings belong in the environment `.env`.

## Authoritative repository sources

- `frontend/src/main.ts` — Vue 3 SPA entry point.
- `backend/src/main.cpp` — Crow server entry point.
- `docker-compose.yml` — container and volume orchestration.

## Out of Scope

Credentials, production operational tuning, and benchmark scripts.

---

## Topology and Separation of Responsibilities

Nanika separates **client-side encryption and plaintext data** from **server-side authentication, metadata, and persistence**.

```mermaid
flowchart LR
    subgraph CLIENT["Browser"]
        FE[UI]
        CRYPTO[Cryptography]
    end

    subgraph SERVER["Backend"]
        API[HTTP API]
        DB[(PostgreSQL)]
        LOCAL[(Local Storage)]
    end

    GOOGLE[(Google Drive)]

    FE --> CRYPTO
    FE -->|metadata + ciphertext| API
    API --> DB
    API --> LOCAL
    API -. OAuth control plane .-> GOOGLE
    CRYPTO -. direct ciphertext .-> GOOGLE
```

### Components

- **Frontend (`frontend/`):** Vue 3 + TypeScript SPA that derives keys, encrypts/decrypts names, thumbnails, and files, and manages upload/download queues.
- **Backend (`backend/`):** C++20/Crow API responsible for JWT sessions, ownership authorization (`user_id`), PostgreSQL logical catalog, local disk chunks (`FileChunker`), encrypted Pubshare blocks (`PubshareStorage`), and Google Drive OAuth control.
- **Storage:**
  - **Local:** 4 MiB binary chunks in the `/app/nanika_storage` volume.
  - **Google Drive:** direct browser ↔ Google data traffic in authenticated flows (`drive.file`), without proxying private media through the server.
  - **Kasumi (`self-hosted`):** optional vault reader via Service Account (`drive.readonly`), with client-side decryption.

## Guarantees and Limits

- **Locked vault:** the server never receives the passphrase or the `Vault Key`.
- **Structural metadata:** sizes, timestamps, folder links, and storage provider identifiers remain visible to the database for pagination, quota accounting, and garbage collection.
- **Build profiles:** `public` and `self-hosted` isolate internal features in both the frontend build and backend configuration.
