# Backend Tests (Catch2 v3)

- `unit/`: unit tests without PostgreSQL dependencies.
- `integration/`: HTTP route, schema, persistence, and fixture tests against a disposable PostgreSQL instance.

## Prerequisites

- Catch2 3.x available in the build environment.
- Test PostgreSQL reachable via `DB_HOST`, `DB_PORT`, `DB_NAME`, `DB_USER`, and `DB_PASSWORD`.

## Build and Run

```bash
cmake -S backend -B backend/build -DCMAKE_BUILD_TYPE=Debug -DBUILD_TESTS=ON
cmake --build backend/build --target savebox_tests --parallel
```

Run from `backend/build/` so temporary fixture files stay contained in the build directory (without `NANIKA_DEV_AUTO_VERIFY` enabled, so the email verification flow is exercised):

```bash
cd backend/build
env -u NANIKA_DEV_AUTO_VERIFY \
  NANIKA_SESSION_CACHE_TTL_SECONDS=0 \
  CORS_ORIGIN=http://localhost:4200 \
  CORS_ALLOWED_ORIGINS=http://localhost:4200 \
  ./savebox_tests
```

Tag filter examples:

```bash
./savebox_tests "[api][pubshare]"
./savebox_tests "[api][trash][retention]"
```

> Never run `savebox_tests` against the production database.
