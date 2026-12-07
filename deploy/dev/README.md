# Development Environment

Isolated stack separated from production, without sharing networks, databases, storage, or environment variables.

## Services

| Service | Container | Port | Role |
| --- | --- | --- | --- |
| frontend | `nanika_dev_frontend` | `127.0.0.1:4300` | Vite dev server with HMR |
| backend | `nanika_dev_api` | `127.0.0.1:8180` | Recompiles and restarts `savebox_server` on save |
| database | `nanika_dev_postgres` | internal | Volume `nanika-dev_pg_data_dev` |

## Commands

```bash
./deploy/dev/dev.sh up        # start or update the dev stack
./deploy/dev/dev.sh logs      # stream logs from all services
./deploy/dev/dev.sh logs backend
./deploy/dev/dev.sh api       # manually restart the API
./deploy/dev/dev.sh down      # stop containers while keeping volumes
./deploy/dev/dev.sh ps
```

- **Frontend:** changes in `frontend/src/` reload via Vite HMR; when changing `frontend/package.json`, remove the `nanika-dev_frontend_node_modules` volume and run `up` again.
- **Backend:** changes in `backend/src`, `backend/include`, or `backend/CMakeLists.txt` trigger automatic rebuilds via `deploy/dev/backend-entrypoint.sh`.

## Isolation and Configuration

- **Storage and secrets:** uses `.dev-data/storage` and `.env.dev` (both ignored by Git).
- **Automatic account verification:** `.env.dev` enables `NANIKA_DEV_AUTO_VERIFY=true` to skip sending emails in dev (never enable in production).
- **Google OAuth:** register `https://dev.example.com` under *Authorized JavaScript origins* and `https://dev.example.com/auth/callback` under *Authorized redirect URIs*.
- **Nginx HTTP protection (optional):** when exposing behind Basic Auth (`deploy/dev/nginx-public-share.conf`), use a gate cookie to avoid conflicts between the SPA's `Authorization: Bearer` header and Basic Auth.
