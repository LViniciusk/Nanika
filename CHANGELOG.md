# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.1.0] - 2026-12-06

### Added

- **Browser Zero-Knowledge encryption**: `NANI` envelopes using `XChaCha20-Poly1305` (master key derived via `Argon2id`), ephemeral keys for URL-fragment sharing (`#...`), and an encrypted JSON recovery file.
- **Authentication, sessions, and access control**: C++20/Crow backend with PostgreSQL 19, memory-only `accessToken`, `HttpOnly` `refresh_token` cookie with rotation and revocation, password change with key-envelope rotation, rate limiting, and public endpoint hardening.
- **Unified storage and chunked transfers**: resumable 4 MiB chunked uploads and downloads, HTTP `Range` streaming, support for local storage (`NANIKA_STORAGE_PATH`) and multiple Google Drive accounts via OAuth (`drive.file`), and resumable physical moves between providers.
- **Sharing and deployment modes**: public `Pubshare` publishing, public share links (`s/:token`) with password protection, access limits, and expiration, plus configurable modes (`public`, `self-hosted`, and Kasumi mode for public links).
- **Drive organization, previews, and profile**: hierarchical folders with Papirus icons and colors, pinned folders, configurable trash retention, native previews (images, audio, video, PDF, Markdown, and code), and validated local profile avatar upload/serving (`/users/me/profile-pic`, `/users/avatars/:filename`).
- **Infrastructure, observability, and quality**: Docker Compose (development and multi-stage production builds), Nginx with security headers and CSP, OpenTelemetry (`OTel`), OpenAPI documentation (`docs/swagger.yaml`), and Catch2, Vitest, Playwright, and `tools/quality` test suites.
- **Performance and reliability** — incremental Drive sync, progressive Pubshare listings, resumable uploads in Firefox, concurrent write protection, and native AMD64 and ARM64 images. Existing 0.1.0 installations require an [offline catalog update](https://github.com/LViniciusk/Nanika/blob/v0.1.0/docs/operations/catalog-update.md). See the [before-and-after report](https://github.com/LViniciusk/Nanika/blob/v0.1.0/docs/quality/antes-e-depois-0.1.0.md).
