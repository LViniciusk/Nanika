# Operations

## Operational Guides

- [Production deployment](../../deploy/README.md) — Nginx, Certbot, `NANIKA_UPLOAD_ORIGIN`, ownership migration (`10001:10001`), backups, and smoke tests.
- [Development environment](../../deploy/dev/README.md) — isolated stack with Vite HMR and automatic C++ rebuilds.
- [Observability](../../deploy/observability/README.md) — Prometheus, Jaeger (OpenTelemetry), and alert rules.

## Environment Recovery

The [tools/operations/nanika_recovery.py](../../tools/operations/nanika_recovery.py) utility assists with consistent backup and restore of the database and storage directory, verified by the tests in `tools/quality/test_nanika_recovery.py`.

- [Offline catalog update](catalog-update.md) — preflight, explicit upgrade, rollback and Pubshare cleanup.
