# Observability

Docker Compose overlay with **Prometheus**, **Grafana**, and **Jaeger** integrated with backend telemetry (`OpenTelemetry`) and anonymous browser signals.

## Startup (Dev Example)

```bash
./deploy/observability/init-secrets.sh
docker compose --env-file .env.dev -p nanika-dev \
  -f deploy/dev/docker-compose.dev.yml -f deploy/observability/docker-compose.observability.yml \
  up -d --build backend frontend prometheus grafana jaeger
```

- **Grafana:** `http://127.0.0.1:3300` (user `admin`; password generated at `.dev-data/monitoring/grafana-password`).
- **Prometheus:** defaults to `127.0.0.1:9090` (use `NANIKA_GRAFANA_BIND` / `NANIKA_PROMETHEUS_BIND` for private binding; avoid `0.0.0.0` on a public network).
- **Production:** pass `docker-compose.yml` as the first Compose file and set `NANIKA_MONITORING_DIR` outside the repository. For native builds with OTel, compile with `-DNANIKA_ENABLE_OTEL=ON`.

## Retention, Security, and Tracing

- `/metrics` requires a scrape token and returns `404` on the public proxy.
- Prometheus retains up to 15 days or 2 GB and evaluates `alerts.yml` (inspectable under `ALERTS` in Grafana).
- Jaeger is pinned to `2.20.0` for compatibility with `/api/services` and `/api/traces` used by the Grafana datasource, with a 48 h Badger TTL.
- Default sampling rate: `10%` (`NANIKA_TRACE_SAMPLE_RATIO`, `0` disables export). `NANIKA_BROWSER_TELEMETRY=false` disables browser metrics.
- Backend JSON logs and API responses correlate errors via `X-Request-ID`, `trace_id`, and `span_id`, without logging filenames, private URLs, or credentials.
