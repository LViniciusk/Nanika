# Architecture

Technical overview of the system layout across the Vue 3 client, C++20 backend, and Docker infrastructure.

## Documents

- [Overview](overview.md) — components, providers, and the client/server boundary.
- [Frontend](frontend.md) — Vue 3 FSD structure, browser cryptography, transfers, and media viewers.
- [Backend](backend.md) — C++20/Crow server, domain modules, PostgreSQL, and chunked storage.
- [Deployment](deployment.md) — Docker Compose, Nginx reverse proxy, `public`/`self-hosted` profiles, and upload origin.
- [Trust boundaries](trust-boundaries.md) — plaintext, ciphertext, and control-plane zones.
- [My Drive Format (`NANI`)](my-drive-format.md) — binary structure, nonces, 4 MiB chunks, and resume support.
