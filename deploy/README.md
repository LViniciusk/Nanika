# Production Deployment

## Nginx and TLS

Copy `deploy/nginx/nanika.conf` to `/etc/nginx/sites-available/nanika`, update `server_name` for your instance domains, and enable the site:

```bash
sudo ln -s /etc/nginx/sites-available/nanika /etc/nginx/sites-enabled/nanika
sudo nginx -t
sudo systemctl reload nginx
sudo certbot --nginx -d nanika.example.com -d upload.nanika.example.com
```

Keep the default `client_max_body_size 16m` in both HTTP and HTTPS blocks, as well as the `/backend/folders/batch-create` override with `client_max_body_size 64m`.

`docker-compose.yml` exposes the backend only on `127.0.0.1:8080` and the frontend on `127.0.0.1:6742`. PostgreSQL remains isolated on the internal Compose network; to expose it only on `127.0.0.1:5433` during native tests, explicitly pass the override file:

```bash
docker compose -f docker-compose.yml -f deploy/dev/docker-compose.test.yml up -d postgres-db
```

## Environment Variables

Create `.env` from `.env.example` and configure at minimum:

```dotenv
FRONTEND_PORT=6742
PORT=8080
CORS_ORIGIN=https://nanika.example.com
CORS_ALLOWED_ORIGINS=https://nanika.example.com
TRUST_PROXY_HEADERS=true
NANIKA_BIND_ADDRESS=0.0.0.0
NANIKA_INSTANCE_URL=https://nanika.example.com
NANIKA_UPLOAD_ORIGIN=https://upload.nanika.example.com
RESEND_FROM_EMAIL=Nanika@verify.example.com
```

- `NANIKA_UPLOAD_ORIGIN` is required in both `public` and `self-hosted` profiles; point it to a dedicated HTTPS origin (DNS-only) outside Cloudflare Tunnel.
- Set `TRUST_PROXY_HEADERS=true` only behind a local Nginx that sanitizes `X-Real-IP`; keep `false` for direct local access.
- For Pubshare, generate `PUBSHARE_MASTER_KEY` (`openssl rand -base64 32`) and set `PUBSHARE_ADMIN_USERNAMES`. Without the key, Pubshare starts disabled.
- For native execution outside Docker, set `NANIKA_BIND_ADDRESS=127.0.0.1`.

## Local Storage and Identity (`10001:10001`)

The production backend runs as numeric UID/GID `10001:10001`, writing only to `/app/nanika_storage`. By default, `docker-compose.yml` uses the named Docker volume `nanika_storage`, which Docker automatically creates and initializes from the image directory (`10001:10001`, `0750`) on both Linux and Windows (inside WSL 2 ext4 for Docker Desktop).

### Optional: Bind Mount Override (Custom Host Path or External Disk)

To store encrypted chunks in a specific host directory or on an external drive instead of the default Docker volume:

1. Create the target directory on the host first:

```bash
# Linux
sudo install -d -o 10001 -g 10001 -m 0750 /path/to/nanika_storage
```

```powershell
# Windows (PowerShell + Docker Desktop)
New-Item -ItemType Directory -Force C:\path\to\nanika_storage
```

2. Create a `docker-compose.override.yml` next to `docker-compose.yml` replacing the named volume with a bind mount (`create_host_path: false`):

```yaml
services:
  backend:
    volumes: !override
      - type: bind
        source: /path/to/nanika_storage
        target: /app/nanika_storage
        bind:
          create_host_path: false
```

3. Recreate the backend service:

```bash
docker compose up -d backend
```

For an existing Linux bind-mount installation that previously ran as root, stop the backend and fix host ownership:

```bash
docker compose stop backend
sudo chown -R --no-dereference 10001:10001 /path/to/nanika_storage
sudo chmod 0750 /path/to/nanika_storage
docker compose up -d --build backend
```

Do not use `chmod 777` or restore `user: root` in Compose.

## Cloudflare Tunnel

Keep only the main frontend behind the Tunnel (`deploy/cloudflared/config.yml.example`), leaving `upload.nanika.example.com` as a DNS-only `A` record:

```yaml
ingress:
  - hostname: example.com
    service: http://localhost:80
  - hostname: nanika.example.com
    service: http://localhost:80
  - service: http_status:404
```

## Startup, Smoke Tests, and Observability

```bash
# Pull and start prebuilt GHCR images (optional: set NANIKA_IMAGE_TAG=v0.1.0 in .env; defaults to latest)
docker compose up -d

# Or build images locally from source instead
docker compose up -d --build

bash deploy/prod/smoke.sh
bash deploy/prod/deploy.sh
```

For metrics, Grafana, and OpenTelemetry traces, see [deploy/observability/README.md](observability/README.md).

## `public` and `self-hosted` Modes

- `public` (default): strips private-instance-only features (`Kasumi`) from the frontend build and enforces per-user quotas.
- `self-hosted`: enables configurable local quotas (`NANIKA_LOCAL_QUOTA_BYTES=0` for unlimited) and optional read access to Kasumi vaults via a Google Service Account.

| Variable | Scope | Purpose |
| --- | --- | --- |
| `NANIKA_DEPLOYMENT_MODE` | Backend | `public` or `self-hosted`. |
| `VITE_DEPLOYMENT_MODE` | Frontend | `public` or `self-hosted`. |
| `NANIKA_LOCAL_UPLOADS` | Backend | `true` to enable uploads to local storage. |
| `NANIKA_LOCAL_QUOTA_BYTES` | Backend | Per-user local quota in bytes (`0` = unlimited in `self-hosted` mode). |
| `NANIKA_KASUMI_GDRIVE_SA_FILE` | Backend | Container path to the Kasumi Service Account JSON mounted as `:ro`. |

### Google OAuth and Kasumi Service Account

- **OAuth:** set `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, and `GOOGLE_REDIRECT_URI` (`https://nanika.example.com/auth/callback`) in `.env`; the browser fetches the Client ID at runtime via `/backend/api/config`.
- **Kasumi:** create a Service Account with no project IAM roles and the Google Drive API enabled, save its JSON key with `chmod 600`, mount it as `:ro` at `NANIKA_KASUMI_GDRIVE_SA_FILE`, and share the vault root folder with the account's `client_email` as **Viewer**.
