# Contributing to Nanika

Thank you for your interest in contributing to Nanika. This guide summarizes the repository layout, the development environment, and the checks expected before opening a Pull Request.

---

## Codebase Structure

- `backend/` — C++20 HTTP server (Crow), SQL migrations in `backend/schema/`, domain modules in `backend/src/modules/`, and Catch2 v3 test suite in `backend/tests/`.
- `frontend/` — Vue 3 + TypeScript application organized with Feature-Sliced Design, along with Vitest and Playwright tests.
- `deploy/` — Development Docker Compose setup, Nginx configs, and observability recipes.
- `docs/` — Architecture, security, data, and OpenAPI documentation.
- `tools/` — Quality, performance, and icon utility scripts.

---

## Development Environment

See [deploy/dev/README.md](deploy/dev/README.md) to spin up the isolated development stack (`nanika_dev_frontend`, `nanika_dev_api`, and `nanika_dev_postgres`) with Vite HMR and automatic backend rebuilds.

> **Important:** Never point development scripts or tests at production databases or storage directories.

---

## Running Local Checks

### Frontend

From `frontend/`:

```bash
npm ci
npm run typecheck
npm run lint
npm run lint:fsd
npm run test:unit
npm run build
```

To verify the public build profile has no self-hosted markers:

```bash
VITE_BASE=/ npm run build && npm run verify:public-bundle
```

### Backend

To build the server and native tests with CMake:

```bash
cmake -B backend/build -DCMAKE_BUILD_TYPE=Debug
cmake --build backend/build --parallel
```

For details on running sharded tests against disposable PostgreSQL instances, see [tools/quality/README.md](tools/quality/README.md).

### Quality and Documentation Contracts

From the repository root:

```bash
python3 -m unittest discover -s tools/quality -p "test_*.py"
```

---

## Pull Request Guidelines

1. Create a descriptive branch from the current working branch and keep commits focused.
2. Never commit secrets, tokens, `.env` files, compiled binaries, or local benchmark results.
3. Update `docs/` and `docs/swagger.yaml` whenever you modify HTTP routes, limits, or architectural contracts.
4. Ensure unit tests, type checks, linters (`eslint` + `steiger`), and `tools/quality/` checks pass before marking the PR ready for review.
