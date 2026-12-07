# API

The versioned OpenAPI specification lives at [`docs/swagger.yaml`](../swagger.yaml) and serves as the HTTP contract reference, hosted by the backend at `/api/docs` and `/api/docs/swagger.yaml`.

## Repository Sources

- [`docs/swagger.yaml`](../swagger.yaml) — OpenAPI contract.
- `backend/src/app/ApiRouter.cpp` — central route registration.
- `backend/src/modules/` — domain route handlers.
- `tools/quality/test_openapi_contract.py` — OpenAPI contract adherence checks.
