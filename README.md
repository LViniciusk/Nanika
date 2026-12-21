# Nanika

**Zero-Knowledge** cloud storage aggregator with end-to-end encryption, a **C++20 / Crow** backend, a **Vue 3 / TypeScript** frontend, and support for local storage plus multiple **Google Drive** accounts.

---

## Key Features

- **Encryption:** metadata and files encrypted in the browser with **XChaCha20-Poly1305**, **Argon2id**, and **BLAKE3** (`NANI`), keeping private keys off the server.
- **Resumable chunked upload and download:** 4 MiB chunk transfers, integrity verification for safe resume, and full HTTP `Range` support for streaming and video seeking.
- **Multiple storage backends:** unifies local storage and multiple linked Google Drive accounts (via OAuth `drive.file`), with resumable physical moves between providers.
- **Full organization:** custom folders (Papirus icons and colors), pinned folders, configurable trash retention, and native previews (images, video, audio, text/code, PDF, and more).
- **`public` and `self-hosted` profiles:** public mode or private self-hosted instance with optional **Kasumi** module integration (`self-hosted`).

---

## Tech Stack

- **Frontend:** Vue 3, TypeScript, Vite, libsodium, `@noble/hashes`
- **Backend:** C++20, Crow, libpqxx, PostgreSQL, libsodium, OpenSSL, libcurl
- **Infrastructure:** Docker, Docker Compose, Nginx

---

## Repository Structure

```text
├── backend/       # C++20/Crow REST API, SQL schema, storage, and Catch2 tests
├── frontend/      # Vue 3 + TypeScript application (FSD), Vitest, and Playwright tests
├── deploy/        # Dev Compose, Nginx, Cloudflare Tunnel, and observability configs
├── docs/          # Technical, security, data, and OpenAPI documentation
└── tools/         # Quality, performance, icon, and operational tooling
```

---

## Quick Start (Docker Compose)

> **Upgrading an existing 0.1.0 installation?** Follow the [offline catalog update](docs/operations/catalog-update.md) before starting the new images. The schema version remains v1 and its signature has changed.

> For complete production setup, domains, TLS, and upload origin configuration, see [deploy/README.md](deploy/README.md).

1. Copy the example environment file and fill in your credentials and secrets (including the required `https://` `NANIKA_UPLOAD_ORIGIN`):

```bash
# Linux / macOS
cp .env.example .env
```

```powershell
# Windows (PowerShell)
Copy-Item .env.example .env
```

2. Start the services:

```bash
docker compose up -d
```

By default, Docker Compose pulls the prebuilt GHCR images (`ghcr.io/lviniciusk/nanika-backend` and `ghcr.io/lviniciusk/nanika-frontend`). To build locally from source instead, run `docker compose up -d --build`.

Docker automatically creates and initializes the `nanika_storage` named volume with the container's `10001:10001` permissions on both Linux and Windows. If you want to store encrypted chunks on a custom host path or external drive instead, see the bind-mount override guide in [deploy/README.md](deploy/README.md).

By default, `docker-compose.yml` binds on loopback (`127.0.0.1:6742` for the frontend and `127.0.0.1:8080` for the backend) behind an Nginx reverse proxy.

To spin up the isolated development environment with hot-reload, see [deploy/dev/README.md](deploy/dev/README.md).

---

## Documentation

The full technical documentation portal is at [docs/README.md](docs/README.md):

- [Nanika 0.1.0 performance and reliability report (Português)](docs/quality/antes-e-depois-0.1.0.md)
- [Architecture overview](docs/architecture/overview.md) · [Backend](docs/architecture/backend.md) · [Frontend](docs/architecture/frontend.md) · [Deployment](docs/architecture/deployment.md)
- [Security and Zero-Knowledge model](docs/security/README.md) · [Encryption format (`NANI`)](docs/architecture/my-drive-format.md)
- [API documentation](docs/api/README.md) and [OpenAPI specification (`swagger.yaml`)](docs/swagger.yaml)
- [Production deployment](deploy/README.md) · [Development environment](deploy/dev/README.md) · [Operations](docs/operations/README.md) · [Quality](docs/quality/README.md)

---

## Contributing, Security, and Changelog

- See [CONTRIBUTING.md](CONTRIBUTING.md) for the development workflow and running tests.
- See [SECURITY.md](SECURITY.md) to report vulnerabilities responsibly.
- See [CHANGELOG.md](CHANGELOG.md) for release notes and change history.

## License

Distributed under the **GNU General Public License v3.0 (GPL-3.0)**. See [LICENSE](LICENSE) and [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
