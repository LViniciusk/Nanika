# Quality

Quick reference for the project's automated verification suites:

- **Frontend (`frontend/`):** `npm run typecheck`, `npm run lint`, `npm run lint:fsd` (`steiger`), `npm run test:unit`, `npm run build`, and `npm run verify:public-bundle`.
- **Backend (`backend/`):** Catch2 v3 suite (`savebox_tests`), documented in [backend/tests/README.md](../../backend/tests/README.md).
- **Static contracts and security checks (`tools/quality/`):** OpenAPI validation, deployment/Compose hardening, HTTP body limits, network deadlines, memory/auth contracts, and documentation structure, detailed in [tools/quality/README.md](../../tools/quality/README.md).
- **Transfer benchmarks** — [ARM64 results, methodology and rerun commands](transfer-validation.md).
- **Drive, Kasumi and resilience** — [Incremental validation, benchmarks, migration and limitations](evolution-validation.md).

- [Antes e depois das 12 etapas, com impacto para o usuário](antes-e-depois-0.1.0.md)
- [Optimization review](optimization-review-0.1.0.md) and [implementation results](catalog-remediation.md) for Nanika 0.1.0.
