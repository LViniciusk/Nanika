#!/usr/bin/env python3
"""Ponto 4 — Benchmark de Exaustão de Escala de Catálogo no Postgres (db_bench.py).

Avalia a degradação de cardinalidade do banco (10k -> 50k -> 100k+ arquivos) nas
consultas reais da arquitetura atual (Cofre Google-only + max_files + Pubshare):
  1. Curva de cardinalidade via pgbench em múltiplos patamares (--tiers 10000,50000,100000)
     cobrindo:
       - auth_lookup (validação de sessão/token_version)
       - user_quota_count (cota de max_files com COUNT(*) sobre 100k arquivos)
       - files_page_offset0 vs files_page_deep (paginação rasa vs profunda em /tree)
       - folder_contents (listagem de pasta com milhares de itens)
       - pending_uploads (uploads incompletos)
       - google_sync_map (mapa de reconciliação de conta Google Drive)
       - batch_collision_check (verificação de colisão de name_hash no batch-init)
       - pubshare_listing (listagem ordenada de diretório no Pubshare com 5.000 itens)
  2. Auditoria de planos de execução (EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)) no
     maior patamar, identificando Index Scan vs Seq Scan e leituras de buffers.
  3. Sonda HTTP real contra a API C++ (nanika_dev_api) com o catálogo de 100.000
     arquivos carregado (GET /users/me/quota, GET /folders/:id/contents,
     GET /tree?file_limit=100&after_id=0 e GET /tree com cursor profundo).

Mantém compatibilidade com os argumentos clássicos (--files, --pending, --folders,
--clients, --seconds) usados pelo run_all.sh. Remove todos os dados sintéticos no final.
"""

from __future__ import annotations

import argparse
import json
import re
import subprocess
import sys
import time
import uuid
from datetime import datetime, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from http_bench import HttpClient  # noqa: E402

ROOT = Path(__file__).resolve().parents[2]
RESULTS = ROOT / "tools" / "performance" / "results"
PASSWORD = "BenchP4-Catalog-Password-2026!"


def _dev_db_credentials() -> tuple[str, str]:
    env_dev = ROOT / ".env.dev"
    user = "nanika_dev"
    db = "nanika_dev"
    if env_dev.is_file():
        for line in env_dev.read_text(encoding="utf-8", errors="ignore").splitlines():
            if line.startswith("DB_USER="):
                user = line.split("=", 1)[1].strip()
            elif line.startswith("DB_NAME="):
                db = line.split("=", 1)[1].strip()
    return user, db


def run(cmd: list[str], sql: str | None = None, check: bool = True) -> str:
    result = subprocess.run(cmd, input=sql, text=True, capture_output=True)
    if check and result.returncode != 0:
        print(result.stdout, file=sys.stderr)
        print(result.stderr, file=sys.stderr)
        raise SystemExit(f"comando falhou: {' '.join(cmd)}")
    return result.stdout


def psql(container: str, sql: str) -> str:
    db_user, db_name = _dev_db_credentials()
    return run(
        [
            "docker",
            "exec",
            "-i",
            container,
            "psql",
            "-U",
            db_user,
            "-d",
            db_name,
            "-v",
            "ON_ERROR_STOP=1",
            "-qtA",
        ],
        sql,
    ).strip()


def write_remote(container: str, path: str, content: str) -> None:
    run(["docker", "exec", "-i", container, "sh", "-c", f"cat > {path}"], content)


def pgbench(container: str, script: str, clients: int, seconds: int) -> dict:
    db_user, db_name = _dev_db_credentials()
    output = run(
        [
            "docker",
            "exec",
            container,
            "pgbench",
            "-U",
            db_user,
            "-d",
            db_name,
            "-n",
            "-c",
            str(clients),
            "-j",
            str(min(clients, 4)),
            "-T",
            str(seconds),
            "-f",
            script,
        ]
    )
    tps = re.search(r"tps = ([0-9.]+)", output)
    latency = re.search(r"latency average = ([0-9.]+) ms", output)
    stddev = re.search(r"latency stddev = ([0-9.]+) ms", output)
    failed = re.search(r"number of failed transactions: ([0-9]+)", output)
    return {
        "tps": round(float(tps.group(1)), 2) if tps else 0.0,
        "latency_ms": round(float(latency.group(1)), 3) if latency else 0.0,
        "stddev_ms": round(float(stddev.group(1)), 3) if stddev else 0.0,
        "failed": int(failed.group(1)) if failed else 0,
    }


def explain_query(container: str, sql: str) -> dict:
    stmt = sql.strip().rstrip(";")
    raw = psql(container, f"EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) {stmt};")
    plan_root = json.loads(raw)[0]
    top_node = plan_root.get("Plan", {})

    def collect_node_types(node: dict) -> list[str]:
        types = [node.get("Node Type", "Unknown")]
        for child in node.get("Plans", []):
            types.extend(collect_node_types(child))
        return types

    node_types = collect_node_types(top_node)
    return {
        "execution_time_ms": round(float(plan_root.get("Execution Time", 0.0)), 3),
        "planning_time_ms": round(float(plan_root.get("Planning Time", 0.0)), 3),
        "top_node_type": top_node.get("Node Type"),
        "node_types": node_types,
        "uses_seq_scan": "Seq Scan" in node_types,
        "shared_hit_blocks": top_node.get("Shared Hit Blocks", 0),
        "shared_read_blocks": top_node.get("Shared Read Blocks", 0),
    }


def probe_http_endpoints(
    base: str, token: str, folder_id: int, deep_cursor: int, samples: int = 15
) -> dict[str, dict]:
    client = HttpClient(base, timeout=60.0)
    client.auth_token = token
    endpoints = [
        ("GET /users/me/quota", "/users/me/quota"),
        ("GET /folders/:id/contents", f"/folders/{folder_id}/contents"),
        ("GET /tree (first page)", "/tree?file_limit=100&after_id=0"),
        ("GET /tree (deep cursor)", f"/tree?file_limit=100&after_id={deep_cursor}"),
    ]
    out: dict[str, dict] = {}
    for label, path in endpoints:
        lats: list[float] = []
        errors = 0
        for i in range(samples):
            res = client.request(
                "GET",
                path,
                headers={"X-Real-IP": f"14.100.{i % 250}.{(i * 7) % 250 + 1}"},
                auth="bearer",
            )
            if res.status == 200:
                lats.append(res.elapsed * 1000.0)
            else:
                errors += 1
        lats.sort()
        p50 = lats[len(lats) // 2] if lats else 0.0
        p95 = lats[min(len(lats) - 1, int(len(lats) * 0.95))] if lats else 0.0
        out[label] = {
            "samples": samples,
            "errors": errors,
            "p50_ms": round(p50, 2),
            "p95_ms": round(p95, 2),
            "max_ms": round(lats[-1], 2) if lats else 0.0,
        }
    return out


def main() -> int:
    parser = argparse.ArgumentParser(
        description="Ponto 4: Exaustão de Escala de Catálogo no Postgres"
    )
    parser.add_argument("--container", default="nanika_dev_postgres")
    parser.add_argument("--base", default="http://127.0.0.1:8180")
    parser.add_argument("--files", type=int, default=10000)
    parser.add_argument(
        "--tiers",
        default=None,
        help="Lista de patamares de arquivos (ex: 10000,50000,100000). Se omitido, usa --files.",
    )
    parser.add_argument("--pending", type=int, default=500)
    parser.add_argument("--folders", type=int, default=100)
    parser.add_argument("--pubshare-items", type=int, default=5000)
    parser.add_argument("--clients", type=int, default=8)
    parser.add_argument("--seconds", type=int, default=5)
    parser.add_argument("--json-out", default=None)
    args = parser.parse_args()

    if (
        subprocess.run(
            ["docker", "inspect", args.container], capture_output=True
        ).returncode
        != 0
    ):
        raise SystemExit(f"container {args.container} não encontrado")

    tiers = (
        [int(x.strip()) for x in args.tiers.split(",") if x.strip()]
        if args.tiers
        else [args.files]
    )
    tiers.sort()

    stamp = f"{int(time.time())}_{uuid.uuid4().hex[:6]}"
    username = f"bench_p4_{stamp}"
    pubshare_root_public_id = f"p4root{uuid.uuid4().hex[:14]}"
    RESULTS.mkdir(parents=True, exist_ok=True)

    print("==================================================================")
    print(f" Ponto 4 — Exaustão de Escala de Catálogo Postgres (tiers={tiers})")
    print("==================================================================")

    script_names: list[str] = []
    try:
        # Registra e loga o usuário via HTTP para ter um token JWT válido para a sonda HTTP
        http_client = HttpClient(args.base, timeout=60.0)
        token: str | None = None
        try:
            http_client.request(
                "POST",
                "/register",
                body=json.dumps(
                    {
                        "username": username,
                        "email": f"{username}@example.com",
                        "password": PASSWORD,
                    }
                ).encode(),
                headers={"Content-Type": "application/json", "X-Real-IP": "14.1.1.1"},
            )
            login_res = http_client.request(
                "POST",
                "/login",
                body=json.dumps({"username": username, "password": PASSWORD}).encode(),
                headers={"Content-Type": "application/json", "X-Real-IP": "14.1.1.2"},
            )
            if login_res.status == 200:
                token = json.loads(login_res.body)["token"]
        except Exception:
            token = None

        if token is None:
            psql(
                args.container,
                f"INSERT INTO users (username, email, password_hash, is_email_verified, "
                f"is_vault_initialized, max_storage_bytes, used_storage_bytes) "
                f"VALUES ('{username}', '{username}@example.com', 'x', TRUE, TRUE, 1000000000, 0) "
                f"ON CONFLICT (username) DO NOTHING;",
            )

        base_setup = f"""
BEGIN;
INSERT INTO folders (user_id, encrypted_name, name_hash)
SELECT id, 'root-folder', md5('root-folder') FROM users WHERE username = '{username}';

INSERT INTO folders (user_id, parent_id, encrypted_name, name_hash)
SELECT u.id, f.id, 'folder-' || g, md5('folder-' || g)
FROM users u
JOIN folders f ON f.user_id = u.id AND f.parent_id IS NULL
CROSS JOIN generate_series(1, {args.folders}) g
WHERE u.username = '{username}';

INSERT INTO user_sessions (session_id, user_id)
SELECT 's4_' || g, u.id FROM users u
CROSS JOIN generate_series(1, 10) g WHERE u.username = '{username}'
ON CONFLICT DO NOTHING;

INSERT INTO user_external_storages (user_id, provider, account_email, refresh_token, root_folder_id, is_unlinking)
SELECT u.id, 'google_drive', '{username}@gdrive.test', 'enc_refresh', 'root_p4', FALSE
FROM users u WHERE u.username = '{username}';

INSERT INTO pubshare_items (public_id, parent_id, is_folder, name, mime_type, size_bytes, total_chunks, uploaded_chunks, status)
VALUES ('{pubshare_root_public_id}', NULL, TRUE, 'bench_p4_pubshare_{stamp}', 'inode/directory', 0, 0, 0, 'ready');

-- Metadata-only rows for catalog benchmarks.
INSERT INTO pubshare_items (public_id, parent_id, is_folder, name, mime_type, size_bytes, total_chunks, uploaded_chunks, status, encryption_key_wrapped)
SELECT substr(md5('p4ps-' || '{stamp}' || '-' || g), 1, 22), p.id, FALSE,
       'arquivo_pubshare_' || lpad(g::text, 6, '0') || '.bin',
       'application/octet-stream', 4096, 1, 1, 'ready', 'synthetic_catalog_key'
FROM pubshare_items p
CROSS JOIN generate_series(1, {args.pubshare_items}) g
WHERE p.public_id = '{pubshare_root_public_id}';
COMMIT;
"""
        psql(args.container, base_setup)
        ids_raw = psql(
            args.container,
            f"""
SELECT u.id,
       (SELECT id FROM folders WHERE user_id = u.id AND parent_id IS NULL LIMIT 1),
       (SELECT session_id FROM user_sessions WHERE user_id = u.id LIMIT 1),
       (SELECT id FROM user_external_storages WHERE user_id = u.id LIMIT 1),
       (SELECT id FROM pubshare_items WHERE public_id = '{pubshare_root_public_id}' LIMIT 1)
FROM users u WHERE u.username = '{username}';
""",
        )
        user_id, root_folder_id, session_id, storage_id, pubshare_folder_id = (
            ids_raw.split("|")
        )

        # Insere os arquivos pendentes uma vez
        psql(
            args.container,
            f"""
INSERT INTO files (user_id, folder_id, encrypted_name, name_hash, encrypted_fdk,
                   size_bytes, total_chunks, uploaded_chunks_count,
                   is_upload_complete, is_hidden, storage_provider, external_storage_id)
SELECT {user_id}, {root_folder_id}, repeat('P', 44), md5('p-' || g), repeat('D', 64),
       1024, 0, 0, FALSE, FALSE, 'google_drive', {storage_id}
FROM generate_series(1, {args.pending}) g;
""",
        )

        # Pega a lista de pastas filhas para distribuir os arquivos
        child_folders_raw = psql(
            args.container,
            f"SELECT id FROM folders WHERE user_id = {user_id} ORDER BY id ASC;",
        )
        all_folder_ids = [
            int(x) for x in child_folders_raw.splitlines() if x.strip().isdigit()
        ]
        hot_folder_id = all_folder_ids[0]

        current_seeded_files = 0
        tier_reports: dict[str, dict] = {}
        last_scripts: dict[str, str] = {}

        for tier_files in tiers:
            delta = tier_files - current_seeded_files
            if delta > 0:
                print(
                    f"\n[db] Semeando +{delta} arquivos Google Drive (total={tier_files} arquivos)..."
                )
                t_seed = time.perf_counter()
                # Distribui 20% na pasta raiz (hot_folder_id) e 80% nas demais pastas
                psql(
                    args.container,
                    f"""
INSERT INTO files (user_id, folder_id, encrypted_name, name_hash, encrypted_fdk,
                   size_bytes, total_chunks, uploaded_chunks_count,
                   is_upload_complete, is_hidden, storage_provider,
                   external_storage_id, external_file_id)
SELECT {user_id},
       CASE WHEN (g % 5) = 0 THEN {hot_folder_id}
            ELSE ({hot_folder_id} + 1 + (g % GREATEST(1, {len(all_folder_ids) - 1})))
       END,
       repeat('A', 44),
       md5('f-' || g),
       repeat('B', 64),
       1048576, 0, 0, TRUE, FALSE, 'google_drive',
       {storage_id},
       'gext_' || g
FROM generate_series({current_seeded_files + 1}, {tier_files}) g;
ANALYZE files;
ANALYZE folders;
ANALYZE pubshare_items;
""",
                )
                seed_s = time.perf_counter() - t_seed
                print(
                    f"  -> +{delta} arquivos inseridos e ANALYZE concluído em {seed_s:.2f}s"
                )
                current_seeded_files = tier_files

            deep_offset = max(0, tier_files // 2)
            scripts = {
                "auth_lookup": f"""
SELECT u.token_version, u.deleted_at
FROM users u
JOIN user_sessions s ON s.user_id = u.id
WHERE u.id = {user_id} AND s.session_id = '{session_id}';
""",
                "user_quota_count": f"""
SELECT COUNT(*) FROM files WHERE user_id = {user_id};
""",
                "files_page_offset0": f"""
SELECT id, folder_id, encrypted_name, size_bytes, encrypted_fdk,
       storage_provider, proxy_external_file_id, proxy_size_bytes,
       proxy_encrypted_fdk, is_hidden, external_storage_id
FROM files
WHERE user_id = {user_id} AND is_upload_complete = TRUE AND deleted_at IS NULL
ORDER BY id ASC LIMIT 101 OFFSET 0;
""",
                "files_page_deep": f"""
SELECT id, folder_id, encrypted_name, size_bytes, encrypted_fdk,
       storage_provider, proxy_external_file_id, proxy_size_bytes,
       proxy_encrypted_fdk, is_hidden, external_storage_id
FROM files
WHERE user_id = {user_id} AND is_upload_complete = TRUE AND deleted_at IS NULL
ORDER BY id ASC LIMIT 101 OFFSET {deep_offset};
""",
                "folder_contents": f"""
SELECT id, encrypted_name, size_bytes, encrypted_fdk
FROM files
WHERE folder_id = {hot_folder_id} AND user_id = {user_id}
  AND is_upload_complete = TRUE AND deleted_at IS NULL;
""",
                "pending_uploads": f"""
SELECT id, folder_id, encrypted_name, size_bytes, total_chunks,
       encrypted_fdk, storage_provider, external_storage_id,
       uploaded_chunks_count
FROM files
WHERE user_id = {user_id} AND is_upload_complete = FALSE
  AND deleted_at IS NULL AND is_hidden = FALSE
ORDER BY id DESC;
""",
                "google_sync_map": f"""
SELECT id, external_file_id
FROM files
WHERE user_id = {user_id} AND external_storage_id = {storage_id}
  AND storage_provider = 'google_drive' AND is_upload_complete = TRUE
  AND deleted_at IS NULL AND external_file_id IS NOT NULL;
""",
                "batch_collision_check": f"""
SELECT id, is_upload_complete, size_bytes
FROM files
WHERE user_id = {user_id} AND folder_id = {hot_folder_id}
  AND name_hash = md5('f-5') AND deleted_at IS NULL;
""",
                "pubshare_listing": f"""
SELECT id, public_id, parent_id, is_folder, name, mime_type, size_bytes, status
FROM pubshare_items
WHERE parent_id = {pubshare_folder_id} AND status = 'ready'
ORDER BY is_folder DESC, lower(name) ASC LIMIT 200;
""",
            }
            last_scripts = scripts
            script_names = list(scripts.keys())

            tier_result: dict[str, dict] = {}
            print(
                f"[db] Executando pgbench para tier={tier_files} arquivos ({args.clients} clientes, {args.seconds}s/query)..."
            )
            for name, sql in scripts.items():
                remote = f"/tmp/nanika_{name}.sql"
                write_remote(args.container, remote, sql)
                res = pgbench(args.container, remote, args.clients, args.seconds)
                tier_result[name] = res
                print(
                    f"  -> {name:22s} | TPS={res['tps']:8.1f} | "
                    f"lat={res['latency_ms']:7.3f}ms (±{res['stddev_ms']:.2f}ms) | falhas={res['failed']}"
                )
            tier_reports[str(tier_files)] = tier_result

        # Auditoria EXPLAIN (ANALYZE, BUFFERS) no maior tier
        max_tier = tiers[-1]
        print(
            f"\n[explain] Auditando planos EXPLAIN (ANALYZE, BUFFERS) em {max_tier} arquivos..."
        )
        explain_reports: dict[str, dict] = {}
        for name, sql in last_scripts.items():
            exp = explain_query(args.container, sql)
            explain_reports[name] = exp
            print(
                f"  -> {name:22s} | exec={exp['execution_time_ms']:7.3f}ms | "
                f"plan={exp['top_node_type']} | seq_scan={exp['uses_seq_scan']} | "
                f"hits={exp['shared_hit_blocks']}"
            )

        # Sonda HTTP real contra nanika_dev_api com o catálogo no maior tier
        http_probe_report: dict[str, dict] = {}
        if token is not None:
            print(
                f"\n[http] Sondando endpoints HTTP da API C++ com {max_tier} arquivos no cofre..."
            )
            cursor_offset = max(0, max_tier // 2 - 1)
            deep_cursor = psql(args.container, f"""
SELECT id FROM files WHERE user_id = {user_id} AND is_upload_complete = TRUE AND deleted_at IS NULL
ORDER BY id LIMIT 1 OFFSET {cursor_offset};
""").strip()
            http_probe_report = probe_http_endpoints(
                args.base, token, int(hot_folder_id), int(deep_cursor or 0), samples=15
            )
            for label, stat in http_probe_report.items():
                print(
                    f"  -> {label:28s} | p50={stat['p50_ms']:7.2f}ms | "
                    f"p95={stat['p95_ms']:7.2f}ms | max={stat['max_ms']:7.2f}ms | erros={stat['errors']}"
                )

        # Mantém a chave "results" apontando para o maior tier para retrocompatibilidade
        report = {
            "point": "4_postgres_catalog_scale_exhaustion",
            "environment": {
                "timestamp": datetime.now(timezone.utc).isoformat(),
                "container": args.container,
                "tiers": tiers,
                "files": max_tier,
                "pending": args.pending,
                "folders": args.folders,
                "pubshare_items": args.pubshare_items,
                "clients": args.clients,
                "seconds": args.seconds,
                "user_id": user_id,
                "folder_id": hot_folder_id,
            },
            "results": tier_reports[str(max_tier)],
            "tiers_curve": tier_reports,
            "explain_analyze": explain_reports,
            "http_api_probe_at_max_tier": http_probe_report,
        }

        path = args.json_out or str(
            RESULTS / f"p4_db_catalog_scale_{time.strftime('%Y%m%d-%H%M%S')}.json"
        )
        with open(path, "w", encoding="utf-8") as handle:
            json.dump(report, handle, indent=2, ensure_ascii=False)
        print(f"\n[ok] Relatório JSON salvo em: {path}")
        return 0
    finally:
        print("[cleanup] limpando catálogo sintético do Ponto 4...")
        try:
            psql(
                args.container,
                f"DELETE FROM users WHERE username = '{username}'; "
                f"DELETE FROM pubshare_items WHERE public_id = '{pubshare_root_public_id}';",
            )
        except Exception as exc:
            print(f"[cleanup] aviso: {exc}", file=sys.stderr)
        for name in script_names:
            subprocess.run(
                ["docker", "exec", args.container, "rm", "-f", f"/tmp/nanika_{name}.sql"],
                capture_output=True,
            )


if __name__ == "__main__":
    raise SystemExit(main())
