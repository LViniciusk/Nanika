# Quality Tooling

Static contracts, security checks, and repository test orchestration under `tools/quality/`.

## Frontend

From `frontend/`:

```bash
npm ci
npm run typecheck
npm run lint
npm run lint:fsd
npm run test:unit
npm run test:coverage
npm run build
VITE_BASE=/ npm run build && npm run verify:public-bundle
```

## Backend

Build and run against a disposable PostgreSQL instance and storage directory (see [backend/tests/README.md](../../backend/tests/README.md) for details):

```bash
cmake -S backend -B backend/build -DCMAKE_BUILD_TYPE=Debug -DBUILD_TESTS=ON
cmake --build backend/build --target savebox_tests --parallel
```

To run the Catch2 suite partitioned into isolated shards backed by temporary databases:

```bash
python3 tools/quality/run_backend_shards.py --help
```

## Static Contracts, Analysis, and Metrics

Install Python dependencies and run from the repository root:

```bash
python3 -m pip install -r tools/quality/requirements.txt
python3 -m unittest discover -s tools/quality -p "test_*.py"
python3 tools/quality/module_metrics.py --root . --output .quality/module-metrics.json
python3 tools/quality/run_cppcheck.py --root . --output .quality/cppcheck.xml
```

Contracts in `tools/quality/` verify:

- Minimal documentation structure and source authority paths (`test_documentation_structure.py`).
- Deployment hardening, `10001:10001` permissions, bind addresses, and Cloudflare Tunnel setup (`test_deployment_security.py`).
- Adherence to the OpenAPI contract in `docs/swagger.yaml` (`test_openapi_contract.py`).
- HTTP body limits, network deadlines, and the recovery utility (`test_http_body_limits.py`, `test_network_deadlines.py`, `test_nanika_recovery.py`).
