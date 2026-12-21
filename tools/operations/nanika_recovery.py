"""Quiesced PostgreSQL + Local recovery. Fresh restore only; never deletes operator data."""
from __future__ import annotations

import argparse
import datetime
import hashlib
import hmac
import tarfile
import json
import os
import re
import shutil
import stat
import subprocess
import sys
import tempfile
from pathlib import Path, PurePosixPath

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / 'tools/quality'))
from run_backend_shards import write_json_atomic


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        while chunk := handle.read(65536):
            digest.update(chunk)
    return digest.hexdigest()


class RecoveryError(RuntimeError): pass


def current_authority():
    directory = ROOT / 'backend/schema'
    return (json.loads((directory / 'authority.json').read_text(encoding='utf-8')),
            (directory / 'catalog.sql').read_text(encoding='utf-8'))


def checked_run(argv, **kwargs):
    """No stderr, command text, passwords or DB payloads in public failures."""
    try:
        result = subprocess.run(argv, stderr=subprocess.DEVNULL, check=False, **kwargs)
    except (OSError, subprocess.SubprocessError):
        raise RecoveryError('RECOVERY_PROCESS_UNAVAILABLE') from None
    if result.returncode: raise RecoveryError(f'RECOVERY_PROCESS_FAILED_EXIT_{result.returncode}')
    return result


class ComposeRuntime:
    def __init__(self, compose_file=None, project=None):
        self.prefix = ['docker', 'compose']
        if compose_file is None:
            # Use the same project and automatic overrides as docker compose up.
            self.prefix += ['--project-directory', str(ROOT)]
        else:
            for path in compose_file if isinstance(compose_file, list) else [compose_file]:
                self.prefix += ['-f', str(path.resolve())]
        self.volume = None
        if project: self.prefix += ['--project-name', project]

    def compose(self, *args, **kwargs):
        return checked_run([*self.prefix, *args], **kwargs)

    def backend_running(self):
        result = self.compose('ps', '--status', 'running', '-q', 'backend', stdout=subprocess.PIPE)
        return bool(result.stdout.strip())

    def stop_backend(self): self.compose('stop', 'backend', stdout=subprocess.DEVNULL)
    def start_backend(self): self.compose('start', 'backend', stdout=subprocess.DEVNULL)

    def storage_root(self):
        # Compose config may contain secrets; use it only in memory, never log or serialize it.
        result = self.compose('config', '--format', 'json', stdout=subprocess.PIPE)
        container_root = PurePosixPath('/app/nanika_storage')
        try:
            config = json.loads(result.stdout)
            backend = config['services']['backend']
            volumes = backend['volumes']
            environment = backend.get('environment', {})
            storage = PurePosixPath(environment.get('NANIKA_STORAGE_PATH') or container_root)
            pubshare = PurePosixPath(environment.get('PUBSHARE_ROOT') or storage / 'pubshare')
            mounts = [(PurePosixPath(volume['target']), volume) for volume in volumes]
            root_mounts = [volume for target, volume in mounts if target == container_root]
            if len(root_mounts) != 1 or root_mounts[0].get('type') not in ('bind', 'volume'):
                raise ValueError()
            if storage != container_root or '..' in pubshare.parts or not pubshare.is_relative_to(container_root):
                raise RecoveryError('RECOVERY_STORAGE_OUTSIDE_BIND')
            if any(target != container_root and target.is_relative_to(container_root) for target, _ in mounts):
                raise RecoveryError('RECOVERY_STORAGE_NESTED_MOUNT')
            self.volume = None
            self.environment = environment
            mount = root_mounts[0]
            if mount['type'] == 'volume':
                name = config['volumes'][mount['source']]['name']
                if not re.fullmatch(r'[a-zA-Z0-9][a-zA-Z0-9_.-]*', name):
                    raise ValueError()
                self.volume = name
                self.helper_image = config['services']['postgres-db']['image']
                return None
            return Path(mount['source'])
        except (KeyError, TypeError, ValueError): raise RecoveryError('RECOVERY_STORAGE_BIND_INVALID') from None

    def check_backend_configuration(self, source):
        # An edited .env or a missing override can point at an unrelated, empty volume.
        containers = self.compose('ps', '-a', '-q', 'backend', stdout=subprocess.PIPE).stdout.split()
        if not containers:
            raise RecoveryError('BACKUP_BACKEND_NOT_FOUND')
        if len(containers) != 1:
            raise RecoveryError('BACKUP_AMBIGUOUS_BACKEND')
        result = checked_run(['docker', 'inspect', containers[0].decode()], stdout=subprocess.PIPE)
        container = json.loads(result.stdout)[0]
        env = dict(entry.split('=', 1) for entry in container['Config']['Env'] if '=' in entry)
        for key in ('PASS_PEPPER', 'PUBSHARE_MASTER_KEY', 'NANIKA_STORAGE_PATH', 'PUBSHARE_ROOT'):
            if (env.get(key) or '') != (self.environment.get(key) or ''):
                raise RecoveryError('BACKUP_BACKEND_CONFIGURATION_MISMATCH')
        root = PurePosixPath('/app/nanika_storage')
        mounts = [m for m in container['Mounts'] if PurePosixPath(m['Destination']).is_relative_to(root)]
        if len(mounts) != 1 or PurePosixPath(mounts[0]['Destination']) != root:
            raise RecoveryError('BACKUP_STORAGE_MOUNT_MISMATCH')
        mount = mounts[0]
        if self.volume:
            valid = mount['Type'] == 'volume' and mount.get('Name') == self.volume
        else:
            valid = mount['Type'] == 'bind' and Path(mount['Source']).resolve() == source.resolve()
        if not valid:
            raise RecoveryError('BACKUP_STORAGE_MOUNT_MISMATCH')

    def key_check(self, salt):
        # Both keys are high-entropy deployment secrets, never vault passphrases.
        pepper = self.environment.get('PASS_PEPPER')
        pubshare = self.environment.get('PUBSHARE_MASTER_KEY') or ''
        if not pepper or (self.environment.get('PUBSHARE_ENABLED', 'true').lower() in ('true', '1') and not pubshare):
            raise RecoveryError('RECOVERY_KEY_MISSING')
        key = json.dumps([pepper, pubshare], separators=(',', ':')).encode()
        return hmac.new(key, ('nanika-recovery/' + salt).encode(), 'sha256').hexdigest()

    def volume_command(self, script, writable=False):
        # Do not silently create an empty volume if the Compose project is wrong.
        checked_run(['docker', 'volume', 'inspect', self.volume], stdout=subprocess.DEVNULL)
        mount = f'type=volume,source={self.volume},target=/data,volume-nocopy'
        if not writable:
            mount += ',readonly'
        return ['docker', 'run', '--rm', '--pull=never', '--network=none', '--read-only',
                '--mount', mount, '--entrypoint', 'sh', '-i', self.helper_image, '-ec', script]

    def copy_volume(self, destination, expected=None):
        command = self.volume_command('cd /data && tar -cf - .')
        with subprocess.Popen(command, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL) as process:
            try:
                with tarfile.open(fileobj=process.stdout, mode='r|') as stream:
                    unpack_storage(stream, destination, expected)
                # Drain padding so a short reader cannot terminate docker with SIGPIPE.
                while process.stdout.read(65536):
                    pass
            except Exception:
                process.kill()
                raise
            if process.wait():
                raise RecoveryError('BACKUP_VOLUME_READ_FAILED')

    def populate_volume(self, staging, rows):
        command = self.volume_command(
            'cd /data && test -z "$(ls -A)" && tar -xkf - && chown -R 10001:10001 . && chmod 750 .',
            writable=True)
        with subprocess.Popen(command, stdin=subprocess.PIPE, stdout=subprocess.DEVNULL,
                              stderr=subprocess.DEVNULL) as process:
            with process.stdin, tarfile.open(fileobj=process.stdin, mode='w|') as archive:
                for row in rows:
                    archive.add(staging / row['path'], arcname=row['path'], recursive=False)
            if process.wait():
                raise RecoveryError('RESTORE_VOLUME_NOT_FRESH_OR_WRITE_FAILED')
        # Verify the actual bytes from the mounted volume before importing the database.
        self.copy_volume(None, rows)

    def database(self, executable, *args, **kwargs):
        # POSTGRES_* already belongs to the selected container; no password on argv/stdout.
        script = f'exec {executable} --username="$POSTGRES_USER" --dbname="$POSTGRES_DB" "$@"'
        return self.compose('exec', '-T', 'postgres-db', 'sh', '-c', script, 'nanika-recovery', *args, **kwargs)

    def query(self, sql):
        result = self.database('psql', '-X', '-qAt', '-v', 'ON_ERROR_STOP=1', input=sql.encode(), stdout=subprocess.PIPE)
        return result.stdout.decode('utf-8').strip()

    def dump(self, path):
        with path.open('xb') as output:
            self.database('pg_dump', '--format=custom', '--no-owner', '--no-privileges', stdout=output)
            output.flush(); os.fsync(output.fileno())

    def restore_dump(self, path):
        with path.open('rb') as source:
            self.database('pg_restore', '--single-transaction', '--exit-on-error', '--no-owner', '--no-privileges',
                          stdin=source, stdout=subprocess.DEVNULL)


_RESTORED_TEXT_ARRAY_RE = re.compile(
    r"ARRAY\[((?:\('(?:[^']|'')*'(?:::[a-z_ ]+)?\)::text,\s*)*\('(?:[^']|'')*'(?:::[a-z_ ]+)?\)::text)\]"
)
_RESTORED_TEXT_ELEM_RE = re.compile(r"\(('(?:[^']|'')*'(?:::[a-z_ ]+)?)\)::text")


def normalize_catalog(catalog):
    """Canonicalize pg_restore's equivalent per-element ::text array casts."""
    if not isinstance(catalog, list):
        raise ValueError()
    normalized = []
    for entry in catalog:
        if not isinstance(entry, dict):
            raise ValueError()
        item = dict(entry)
        definition = item.get('definition')
        if item.get('kind') in ('constraint', 'index') and isinstance(definition, str):
            item['definition'] = _RESTORED_TEXT_ARRAY_RE.sub(
                lambda match: f"(ARRAY[{_RESTORED_TEXT_ELEM_RE.sub(r'\1', match.group(1))}])::text[]",
                definition,
            )
        normalized.append(item)
    return normalized


def schema_authority(runtime):
    expected, query = current_authority()
    try:
        identity = json.loads(runtime.query("SELECT row_to_json(s) FROM "
                                            "(SELECT version, name, checksum FROM nanika_schema WHERE singleton) s;"))
        if identity != expected:
            raise ValueError()
        catalog = normalize_catalog(json.loads(runtime.query(query)))
        serialized = json.dumps(catalog, sort_keys=True, separators=(',', ':'), ensure_ascii=False).encode('utf-8')
        if hashlib.sha256(serialized).hexdigest() != expected['checksum']:
            raise ValueError()
    except (TypeError, ValueError, RecoveryError): raise RecoveryError('BACKUP_SCHEMA_AUTHORITY_INVALID') from None
    return expected


FRESH_QUERY = """SELECT (NOT EXISTS(SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
 WHERE n.nspname='public') AND NOT EXISTS(SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
 WHERE n.nspname='public') AND NOT EXISTS(SELECT 1 FROM pg_type t JOIN pg_namespace n ON n.oid=t.typnamespace
 WHERE n.nspname='public'))::text;"""


def require_fresh_database(result):
    if result.strip() != 'true': raise RecoveryError('RESTORE_DATABASE_NOT_FRESH')


def relative_path(value):
    if not isinstance(value, str) or not value or '\\' in value or ':' in value or '\x00' in value:
        raise RecoveryError('BACKUP_PATH_INVALID')
    path = PurePosixPath(value)
    if path.is_absolute() or any(part in ('.', '..') for part in path.parts) or path.as_posix() != value or value == '.':
        raise RecoveryError('BACKUP_PATH_INVALID')
    return path


def safe_tree(root):
    """All regular files; no following links, junctions, devices or ambiguous hardlinks."""
    root = Path(root)
    def check(path):
        info = path.lstat()
        if stat.S_ISLNK(info.st_mode) or getattr(info, 'st_file_attributes', 0) & getattr(stat, 'FILE_ATTRIBUTE_REPARSE_POINT', 0):
            raise RecoveryError('BACKUP_SYMLINK_REJECTED')
        if not (stat.S_ISREG(info.st_mode) or stat.S_ISDIR(info.st_mode)):
            raise RecoveryError('BACKUP_SPECIAL_FILE_REJECTED')
        if stat.S_ISREG(info.st_mode) and info.st_nlink != 1: raise RecoveryError('BACKUP_HARDLINK_REJECTED')
        return info
    if not stat.S_ISDIR(check(root).st_mode): raise RecoveryError('BACKUP_STORAGE_ROOT_INVALID')
    files = []
    def visit(directory):
        for path in sorted(directory.iterdir()):
            info = check(path)
            if stat.S_ISDIR(info.st_mode): visit(path)
            else:
                relative = path.relative_to(root).as_posix(); relative_path(relative)
                files.append((relative, path, info))
    visit(root)
    return sorted(files)


def private_mode(path, mode):
    if os.name == 'posix': path.chmod(mode)


def copy_regular(source, target, recorded):
    """Check opened identity before reading. O_NOFOLLOW where the platform exposes it."""
    target.parent.mkdir(parents=True, exist_ok=True)
    private_mode(target.parent, 0o700)
    descriptor = os.open(source, os.O_RDONLY | getattr(os, 'O_BINARY', 0) | getattr(os, 'O_NOFOLLOW', 0))
    with os.fdopen(descriptor, 'rb') as input_file:
        actual = os.fstat(input_file.fileno())
        if not stat.S_ISREG(actual.st_mode) or actual.st_nlink != 1 or (actual.st_dev, actual.st_ino) != (recorded.st_dev, recorded.st_ino):
            raise RecoveryError('BACKUP_SOURCE_CHANGED')
        with target.open('xb') as output:
            shutil.copyfileobj(input_file, output); output.flush(); os.fsync(output.fileno())
    private_mode(target, 0o600)


def remove_staging(path, parent, prefix):
    if path.is_symlink() or path.resolve().parent != parent.resolve() or not path.name.startswith(prefix):
        raise RecoveryError('RECOVERY_STAGING_CLEANUP_BOUNDARY_INVALID')
    shutil.rmtree(path)


def unique_json(pairs):
    result = {}
    for key, value in pairs:
        if key in result: raise RecoveryError('BACKUP_DUPLICATE_JSON_KEY')
        result[key] = value
    return result


def verify(backup, *, staging=False):
    backup = Path(backup)
    if not staging and '.partial-' in backup.name: raise RecoveryError('BACKUP_NOT_COMPLETED')
    actual_files = {name: (path, info) for name, path, info in safe_tree(backup)}
    if not (backup / 'storage').is_dir(): raise RecoveryError('BACKUP_STORAGE_ROOT_MISSING')
    if 'manifest.json' not in actual_files or 'postgres.dump' not in actual_files:
        raise RecoveryError('BACKUP_REQUIRED_FILE_MISSING')
    try: manifest = json.loads((backup / 'manifest.json').read_text(encoding='utf-8'), object_pairs_hook=unique_json)
    except (OSError, ValueError): raise RecoveryError('BACKUP_MANIFEST_INVALID') from None
    if not isinstance(manifest, dict) or manifest.get('formatVersion') != 1: raise RecoveryError('BACKUP_FORMAT_VERSION_UNSUPPORTED')
    expected, _ = current_authority()
    database = manifest.get('database', {})
    if not isinstance(database, dict) or not isinstance(manifest.get('storage'), dict) or not isinstance(manifest['storage'].get('files'), list):
        raise RecoveryError('BACKUP_MANIFEST_INVALID')
    if manifest.get('consistencyMode') != 'backend-quiesced' or {key: database.get(key) for key in expected} != expected:
        raise RecoveryError('BACKUP_SCHEMA_AUTHORITY_INVALID')
    if database.get('format') != 'pg_dump-custom' or database.get('sha256') != sha256_file(backup / 'postgres.dump'):
        raise RecoveryError('BACKUP_DUMP_HASH_MISMATCH')
    names = set(); folded = set(); total = 0
    try:
        rows = manifest['storage']['files']
        for row in rows:
            if not isinstance(row, dict): raise RecoveryError('BACKUP_MANIFEST_INVALID')
            name = relative_path(row['path']).as_posix()
            if name in names or name.casefold() in folded: raise RecoveryError('BACKUP_DUPLICATE_PATH')
            names.add(name); folded.add(name.casefold())
            path, info = actual_files.get('storage/' + name, (None, None))
            if type(row['bytes']) is not int or row['bytes'] < 0 or info is None or info.st_size != row['bytes']:
                raise RecoveryError('BACKUP_STORAGE_SIZE_MISMATCH')
            if row['sha256'] != sha256_file(path): raise RecoveryError('BACKUP_STORAGE_HASH_MISMATCH')
            total += row['bytes']
        if manifest['storage']['fileCount'] != len(names) or manifest['storage']['totalBytes'] != total:
            raise RecoveryError('BACKUP_STORAGE_TOTAL_MISMATCH')
    except (KeyError, TypeError): raise RecoveryError('BACKUP_MANIFEST_INVALID') from None
    if set(actual_files) != {'manifest.json', 'postgres.dump', *('storage/' + name for name in names)}:
        raise RecoveryError('BACKUP_UNEXPECTED_FILE')
    return manifest


def unpack_storage(stream, destination, expected=None):
    remaining = {row['path']: row for row in expected} if expected is not None else None
    for entry in stream:
        if entry.isdir():
            continue
        if not entry.isfile():
            raise RecoveryError('BACKUP_VOLUME_NON_REGULAR_FILE')
        name = relative_path(entry.name.removeprefix('./'))
        if remaining is not None:
            row = remaining.pop(name.as_posix(), None)
            with stream.extractfile(entry) as source:
                digest = hashlib.file_digest(source, 'sha256').hexdigest()
            if not row or row['bytes'] != entry.size or row['sha256'] != digest:
                raise RecoveryError('RESTORE_VOLUME_COPY_MISMATCH')
            continue
        target = destination / name
        target.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        with stream.extractfile(entry) as source, target.open('xb') as output:
            shutil.copyfileobj(source, output)
            output.flush()
            os.fsync(output.fileno())
        private_mode(target, 0o600)
    if remaining:
        raise RecoveryError('RESTORE_VOLUME_COPY_MISMATCH')


def storage_rows(directory):
    return [{'path': name, 'bytes': info.st_size, 'sha256': sha256_file(path)}
            for name, path, info in safe_tree(directory)]


def backup(runtime, destination):
    destination = Path(destination).absolute()
    if destination.exists() or destination.is_symlink(): raise RecoveryError('BACKUP_DESTINATION_ALREADY_EXISTS')
    source = runtime.storage_root()
    key_check = None
    if isinstance(runtime, ComposeRuntime):
        runtime.check_backend_configuration(source)
        salt = os.urandom(16).hex()
        key_check = {'salt': salt, 'check': runtime.key_check(salt)}
        if source is None:
            runtime.volume_command('true')
    if source is not None and destination.resolve().is_relative_to(source.resolve()): raise RecoveryError('BACKUP_DESTINATION_INSIDE_STORAGE')
    schema_authority(runtime)  # Reject incompatible sources before interrupting service.
    running = runtime.backend_running(); staging = None
    try:
        if running: runtime.stop_backend()
        if runtime.backend_running(): raise RecoveryError('BACKUP_BACKEND_NOT_QUIESCED')
        authority = schema_authority(runtime)
        # Validate BEFORE copying; backend is stopped throughout both data authorities.
        files = safe_tree(source) if source is not None else []
        destination.parent.mkdir(parents=True, exist_ok=True)
        staging = Path(tempfile.mkdtemp(prefix=destination.name + '.partial-', dir=destination.parent))
        private_mode(staging, 0o700)
        runtime.dump(staging / 'postgres.dump'); private_mode(staging / 'postgres.dump', 0o600)
        (staging / 'storage').mkdir(mode=0o700)
        if source is None:
            runtime.copy_volume(staging / 'storage')
        for name, path, info in files:
            copy_regular(path, staging / 'storage' / name, info)
        rows = storage_rows(staging / 'storage')
        head = checked_run(['git', '-c', 'safe.directory=' + ROOT.as_posix(), 'rev-parse', 'HEAD'],
                           cwd=ROOT, stdout=subprocess.PIPE).stdout.decode().strip()
        manifest = {'formatVersion': 1, 'consistencyMode': 'backend-quiesced',
            'deploymentKeys': key_check, 'createdAt': datetime.datetime.now(datetime.timezone.utc).isoformat(), 'gitHead': head,
            'database': {'format': 'pg_dump-custom', 'sha256': sha256_file(staging / 'postgres.dump'), **authority},
            'storage': {'files': rows, 'fileCount': len(rows), 'totalBytes': sum(row['bytes'] for row in rows)},
            'externalStorage': {'googleDriveBytesIncluded': False}, 'environmentSecretsIncluded': False,
            'databaseContainsSensitiveState': True,
            'permissionEnforcement': 'POSIX_0700_0600' if os.name == 'posix' else 'NOT_AVAILABLE'}
        write_json_atomic(staging / 'manifest.json', manifest); private_mode(staging / 'manifest.json', 0o600)
        with (staging / 'manifest.json').open('r+b') as manifest_file: os.fsync(manifest_file.fileno())
        verify(staging, staging=True)
        if destination.exists() or destination.is_symlink(): raise RecoveryError('BACKUP_DESTINATION_ALREADY_EXISTS')
        staging.rename(destination); staging = None
        return manifest
    finally:
        try:
            if staging is not None: remove_staging(staging, destination.parent, destination.name + '.partial-')
        finally:
            if running:
                runtime.start_backend()
                if not runtime.backend_running(): raise RecoveryError('BACKUP_BACKEND_RESTART_FAILED')


def restore(runtime, backup_root, storage_target=None):
    manifest = verify(backup_root)  # All backup bytes validated BEFORE target DB/storage mutation.
    volume = False
    if isinstance(runtime, ComposeRuntime):
        configured = runtime.storage_root()
        volume = configured is None
        proof = manifest.get('deploymentKeys')
        if (not isinstance(proof, dict) or not isinstance(proof.get('salt'), str)
                or not isinstance(proof.get('check'), str) or not proof['check'].isascii()
                or not hmac.compare_digest(runtime.key_check(proof['salt']), proof['check'])):
            raise RecoveryError('RESTORE_DEPLOYMENT_KEYS_MISMATCH')
        if storage_target is not None and (volume or Path(storage_target).resolve() != configured.resolve()):
            raise RecoveryError('RESTORE_STORAGE_CONFIG_MISMATCH')
        storage_target = configured
    target = None if volume else Path(storage_target).absolute()
    parent = target.parent if target else Path(backup_root).absolute().parent
    if target:
        if target.exists() or target.is_symlink(): raise RecoveryError('RESTORE_STORAGE_TARGET_NOT_FRESH')
        if target.resolve().is_relative_to(Path(backup_root).resolve()): raise RecoveryError('RESTORE_STORAGE_TARGET_OVERLAPS_BACKUP')
    if runtime.backend_running(): raise RecoveryError('RESTORE_BACKEND_MUST_BE_STOPPED')
    require_fresh_database(runtime.query(FRESH_QUERY))
    if not parent.is_dir(): raise RecoveryError('RESTORE_STORAGE_PARENT_MISSING')
    staging = Path(tempfile.mkdtemp(prefix='.nanika-storage-restore-', dir=parent))
    try:
        private_mode(staging, 0o700)
        source_files = {name: (path, info) for name, path, info in safe_tree(Path(backup_root) / 'storage')}
        for row in manifest['storage']['files']:
            path, info = source_files[row['path']]; copied = staging / row['path']
            copy_regular(path, copied, info)
            if copied.stat().st_size != row['bytes'] or sha256_file(copied) != row['sha256']:
                raise RecoveryError('RESTORE_STORAGE_COPY_MISMATCH')
        if runtime.backend_running(): raise RecoveryError('RESTORE_BACKEND_MUST_BE_STOPPED')
        require_fresh_database(runtime.query(FRESH_QUERY))
        if volume:
            runtime.populate_volume(staging, manifest['storage']['files'])
            if runtime.backend_running(): raise RecoveryError('RESTORE_BACKEND_MUST_BE_STOPPED')
        runtime.restore_dump(Path(backup_root) / 'postgres.dump')
        if schema_authority(runtime) != {key: manifest['database'][key] for key in ('version', 'name', 'checksum')}:
            raise RecoveryError('RESTORE_SCHEMA_AUTHORITY_MISMATCH')
        if target:
            if target.exists() or target.is_symlink(): raise RecoveryError('RESTORE_STORAGE_TARGET_NOT_FRESH')
            if isinstance(runtime, ComposeRuntime) and os.name == 'posix' and os.geteuid() == 0:
                for item in [staging, *staging.rglob('*')]:
                    os.chown(item, 10001, 10001)
            staging.rename(target); staging = None
        return manifest  # Operator explicitly starts current backend for C.01 no-op/startup validation.
    finally:
        if staging is not None: remove_staging(staging, parent, '.nanika-storage-restore-')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--compose-file', type=Path, action='append')
    parser.add_argument('--project')
    commands = parser.add_subparsers(dest='command', required=True)
    commands.add_parser('backup').add_argument('--destination', type=Path, required=True)
    commands.add_parser('verify').add_argument('--backup', type=Path, required=True)
    restore_parser = commands.add_parser('restore')
    restore_parser.add_argument('--backup', type=Path, required=True)
    restore_parser.add_argument('--storage-target', type=Path)
    args = parser.parse_args()
    try:
        runtime = ComposeRuntime(args.compose_file, args.project)
        if args.command == 'backup': manifest = backup(runtime, args.destination)
        elif args.command == 'verify': manifest = verify(args.backup)
        else: manifest = restore(runtime, args.backup, args.storage_target)
        print(json.dumps({'status': 'PASS', 'operation': args.command, 'storageFiles': manifest['storage']['fileCount']}))
        return 0
    except (RecoveryError, OSError, tarfile.TarError) as error:
        print(json.dumps({'status': 'FAIL', 'code': str(error) if isinstance(error, RecoveryError) else 'RECOVERY_FILESYSTEM_FAILED'}))
        return 1


if __name__ == '__main__': raise SystemExit(main())
