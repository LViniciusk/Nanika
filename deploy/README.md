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
- For Pubshare, generate `PUBSHARE_MASTER_KEY` (`openssl rand -base64 32`) and set `PUBSHARE_ADMIN_USERNAMES`. Set `PUBSHARE_ENABLED=false` to disable the module.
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
# Pull and start prebuilt GHCR images (NANIKA_IMAGE_TAG defaults to v0.1.0)
docker compose up -d

# Or build images locally from source instead
docker compose up -d --build

bash deploy/prod/smoke.sh
bash deploy/prod/deploy.sh build
```

For metrics, Grafana, and OpenTelemetry traces, see [deploy/observability/README.md](observability/README.md).

## `public` and `self-hosted` Modes

- `public` (default): strips private-instance-only features (`Kasumi`) from the frontend build and enforces per-user quotas.
- `self-hosted`: enables configurable local quotas (`NANIKA_LOCAL_QUOTA_BYTES=0` for unlimited) and optional read access to Kasumi vaults via a Google Service Account.

| Variable | Scope | Purpose |
| --- | --- | --- |
| `NANIKA_DEPLOYMENT_MODE` | Both | Selects the API profile, frontend image suffix and Vite build argument. |
| `NANIKA_LOCAL_UPLOADS` | Backend | `true` to enable uploads to local storage. |
| `NANIKA_LOCAL_QUOTA_BYTES` | Backend | Per-user local quota in bytes (`0` = unlimited in `self-hosted` mode). |
| `NANIKA_KASUMI_GDRIVE_SA_FILE` | Backend | Container path to the Kasumi Service Account JSON mounted as `:ro`. |

### Google OAuth and Kasumi Service Account

- **OAuth:** set `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, and `GOOGLE_REDIRECT_URI` (`https://nanika.example.com/auth/callback`) in `.env`; the browser fetches the Client ID at runtime via `/backend/api/config`.
- **Kasumi:** create a Service Account with no project IAM roles and the Google Drive API enabled, save its JSON key with `chmod 600`, mount it as `:ro` at `NANIKA_KASUMI_GDRIVE_SA_FILE`, and share the vault root folder with the account's `client_email` as **Viewer**.


## Updating and recovering an instance

Use `NANIKA_DEPLOYMENT_MODE` for both containers. For published builds pin `NANIKA_IMAGE_TAG` to the release tag or `sha-<full commit>`. The release workflow targets linux/amd64 and linux/arm64. The previous release tag does not include unreleased source changes.

If your 0.1.0 instance uses the original catalog, follow the [offline catalog update guide](../docs/operations/catalog-update.md) before starting these images. Back up with the matching old tools first and keep the old image pair for recovery.

Before updating, finish pending uploads and check the [file format transition](../docs/architecture/my-drive-format.md#data-cut). Save the deployment secrets separately in a protected location. The following commands require Python 3.12+, Docker Compose and access to the source checkout. Run from the repository root with credentials that can read the storage mount.

```bash
python3 tools/operations/nanika_recovery.py backup --destination /secure/nanika-backup
python3 tools/operations/nanika_recovery.py verify --backup /secure/nanika-backup
```

Backup stops the backend while copying PostgreSQL and local storage and restarts it only if previously running. The utility follows Compose's default override resolution. Repeat `--compose-file` before the subcommand to select an explicit stack. The standard named volume uses the installed PostgreSQL Alpine image as an offline tar helper. The backup contains sensitive database records. It excludes Google Drive content and environment secrets. Keep `PASS_PEPPER`, `PUBSHARE_MASTER_KEY`, OAuth credentials, vault recovery material and other instance secrets separately. The deployment key check verifies the pepper and Pubshare key during restore. It cannot validate a user's vault phrase.

On an isolated installation with a new empty database and a fresh storage volume, matching secrets and a distinct Compose project, run the following. Use a separate host or change the fixed container names and ports. For a host bind mount choose a new path that does not exist yet, omit the backend creation step and check ownership under UID 10001 before startup.

```bash
docker compose up -d --wait postgres-db
docker compose create backend
python3 tools/operations/nanika_recovery.py restore --backup /secure/nanika-backup
docker compose up -d --no-build
```

Reopen the vault and compare downloaded file hashes before switching traffic. A failed restore may leave a partially populated target. Retry with a fresh target. Backups without the deployment key check require their matching recovery utility.

Run `bash deploy/prod/deploy.sh pull` for prebuilt images or `bash deploy/prod/deploy.sh build` for local sources. The script keeps the running pair as local rollback tags and verifies the schema on replacement. Only use `bash deploy/prod/deploy.sh rollback` with the same deployment profile and compatible file format. Otherwise use the isolated restore procedure.

### Image compatibility and promotion

The [release workflow](../.github/workflows/release-docker.yml) builds the backend and both frontend profiles on [native GitHub runners](https://docs.github.com/en/actions/reference/runners/github-hosted-runners) for Linux AMD64 and ARM64. All six jobs build from the same commit and publish candidates by digest only. Each job checks the platform, revision, NANI compatibility label and frontend profile. It runs a smoke test with the exact image. The backend starts against disposable PostgreSQL. Both frontends serve the Drive route and check whether Kasumi is present. The public build also checks the bundle for self-hosted code.

The promotion job requires all six passing reports. It resolves the digests again, previews the [Buildx merge](https://docs.docker.com/reference/cli/docker/buildx/imagetools/create/) and checks both platform digests and their [attestations](https://docs.docker.com/build/metadata/attestations/attestation-storage/). The packages and tag format are unchanged. Unqualified frontend aliases select the public build. Commit tags carry an explicit profile. The job saves previous targets before writing, verifies each change and updates `latest` last.

Tag changes across repositories are separate registry operations. On an error the job tries to restore existing targets in reverse order, refusing to overwrite targets that have changed again. New tags stay available for manual review. A job interruption or a concurrent publisher can still leave a partial release. After a failure, compare the current tags with `previous.json` in the `rollback-<attempt>` workflow artifact and pin both services to the same known good commit. Save records outside Actions before the 30-day artifact expiry.

Run these checks from the repository root on a machine with Python 3.10+ and Docker Buildx. They use simulated package data and a read-only loopback registry.

```bash
python3 -m unittest tools.quality.test_promote_images tools.quality.test_registry_retention
python3 -m tools.quality.check_release_merge
```

To review unused versions, authenticate `gh` and Docker with read access. Supply the owner and a complete rollback record from a release that updated `latest`. Repeat `--record` for each older release you need to keep. Use `--kind orgs` for an organization.

```bash
python3 -m deploy.registry_retention --owner example --package frontend --record previous.json
python3 -m deploy.registry_retention --owner example --package backend --record previous.json
```

The report reads all [package version pages](https://docs.github.com/en/rest/packages/packages) twice and inspects manifest references. It protects tags, platform images, attestations, linked signatures, rollback targets and versions updated in the last seven days. Incomplete or changing inventories stop the review. The output contains unreferenced candidates for inspection only. The tool cannot delete a package or a tag. Account for any additional clients pinned exclusively by digest before any manual cleanup.

The deployment script requires `org.nanika.nani-format=nani-60-recovery-blake3` on both images and the selected `org.nanika.profile` on the frontend. It checks the running pair before saving rollback tags and the requested pair before switching services. Schema checks remain mandatory on replacement and rollback. Older images without these labels cannot be used for automatic replacement or rollback. Keep the old binaries and a verified backup, rehearse recovery in isolation and re-import incompatible content using the original reader. A pinned tag from before this change lacks the new checks. Direct `docker compose up` also bypasses the script's compatibility checks.
