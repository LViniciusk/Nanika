"""Explicit offline update from the original 0.1.0 catalog. Default to rollback."""
from __future__ import annotations

import argparse
import hashlib
import json
import re
import subprocess
import sys
from pathlib import Path

from nanika_recovery import current_authority, normalize_catalog

SOURCE = "2870f67e015d304bc12a7947a9e67a72927c46b359e4a34103f9c2fafbbfb0db"
MARKER = "-- BEGIN catalog hardening"


def fingerprint(payload: str) -> str:
    catalog = normalize_catalog(json.loads(payload))
    text = json.dumps(catalog, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
    return hashlib.sha256(text.encode()).hexdigest()


def upgrade(command: list[str], apply: bool) -> None:
    target, catalog_query = current_authority()
    baseline = Path(__file__).resolve().parents[2] / "backend/schema/baseline.sql"
    _, ddl = baseline.read_text(encoding="utf-8").split(MARKER)
    if target["version"] != 1 or target["name"] != "nanika" or not re.fullmatch(
        r"[0-9a-f]{64}", target["checksum"]
    ):
        raise ValueError("Autoridade de destino inválida.")

    # One psql session keeps preflight, DDL, fingerprint and identity atomic.
    # An unexpected disconnect rolls back, including on a failed fingerprint.
    with subprocess.Popen(
        command, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
        text=True, encoding="utf-8",
    ) as process:
        def query(sql: str) -> str:
            process.stdin.write(sql + "\n\\echo __nanika_end__\n")
            process.stdin.flush()
            result = []
            for line in process.stdout:
                if line.rstrip() == "__nanika_end__":
                    return "".join(result).strip()
                result.append(line)
            raise RuntimeError("Falha no PostgreSQL. Verifique conexão, permissões, locks e esquema.")

        query("""
            BEGIN;
            SET LOCAL search_path = public;
            SET LOCAL lock_timeout = '5s';
            SET LOCAL idle_in_transaction_session_timeout = '60s';
            SELECT pg_advisory_xact_lock(748272931);
            LOCK TABLE nanika_schema, pubshare_items, pubshare_settings, files, folders,
                drive_heads, drive_changes, pinned_folders IN ACCESS EXCLUSIVE MODE;
        """)
        stored = query("SELECT checksum FROM nanika_schema WHERE singleton AND version=1 AND name='nanika';")
        if stored not in {SOURCE, target["checksum"]} or fingerprint(query(catalog_query)) != stored:
            raise ValueError("A origem não corresponde à assinatura esperada. Nenhum dado alterado.")
        if stored == target["checksum"]:
            query("ROLLBACK;")
            print("Catálogo já atualizado e verificado.")
            return
        duplicates = query("""
            SELECT count(*) FROM (
              SELECT 1 FROM pubshare_items GROUP BY parent_id, lower(name) HAVING count(*) > 1
            ) duplicates;
        """)
        if duplicates != "0":
            raise ValueError(f"Grupos de nomes duplicados no Pubshare encontrados ({duplicates}). Resolva os conflitos antes de continuar.")
        overlaps = query("""
            SELECT count(*) FROM folders d JOIN files f
                ON d.user_id=f.user_id AND d.name_hash=f.name_hash
                AND d.parent_id IS NOT DISTINCT FROM f.folder_id
            WHERE d.deleted_at IS NULL AND f.deleted_at IS NULL;
        """)
        if overlaps != "0":
            raise ValueError(f"Conflitos entre arquivos e pastas no Drive ({overlaps}). Resolva os conflitos antes de continuar.")
        query(ddl)
        if fingerprint(query(catalog_query)) != target["checksum"]:
            raise ValueError("A assinatura do catálogo atualizado divergiu. Transação desfeita.")
        changed = query(f"UPDATE nanika_schema SET checksum='{target['checksum']}' "
                        f"WHERE singleton AND checksum='{SOURCE}' RETURNING 1;")
        if changed != "1":
            raise ValueError("Identidade alterada durante a atualização.")
        query("COMMIT;" if apply else "ROLLBACK;")
        print("Catálogo atualizado e verificado." if apply else "Simulação validada. Nenhum dado alterado.")


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--container", help="Nome do contêiner PostgreSQL, se usar Docker.")
    parser.add_argument("--database", required=True)
    parser.add_argument("--user", required=True)
    parser.add_argument("--apply", action="store_true", help="Confirmar a transação após validar as assinaturas.")
    args = parser.parse_args()
    for name in [args.user, args.database, args.container or "local"]:
        if not re.fullmatch(r"[A-Za-z0-9_][A-Za-z0-9_.-]*", name):
            parser.error("Nome inválido.")
    command = ["docker", "exec", "-i", args.container] if args.container else []
    command += ["psql", "-qAtX", "-w", "-v", "ON_ERROR_STOP=1",
                "-U", args.user, "-d", args.database]
    try:
        upgrade(command, args.apply)
    except (OSError, ValueError, RuntimeError) as error:
        print(error, file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
