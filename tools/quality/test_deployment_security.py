import re
import json
import hashlib
import unittest
from pathlib import Path


ROOT = Path(__file__).resolve().parents[2]


class DeploymentSecurityTests(unittest.TestCase):
    def read(self, relative: str) -> str:
        return (ROOT / relative).read_text(encoding="utf-8")

    def test_swagger_vendored_integrity_and_production_packaging(self):
        provenance = json.loads(self.read('docs/swagger-ui/provenance.json'))
        self.assertEqual(provenance['repository'], 'https://github.com/swagger-api/swagger-ui')
        self.assertRegex(provenance['commit'], r'^[a-f0-9]{40}$')
        self.assertRegex(provenance['version'], r'^5\.\d+\.\d+$')
        for name in ['swagger-ui-bundle.js', 'swagger-ui.css', 'LICENSE', 'NOTICE']:
            record = provenance['files'][name]
            self.assertTrue(record['source'].startswith('https://raw.githubusercontent.com/swagger-api/swagger-ui/' + provenance['commit'] + '/'))
            self.assertEqual(hashlib.sha256((ROOT / 'docs/swagger-ui' / name).read_bytes()).hexdigest(), record['sha256'])
            self.assertIn(name + ' -text', self.read('docs/swagger-ui/.gitattributes').splitlines())
        init = self.read('docs/swagger-ui/swagger-init.js')
        self.assertNotIn('https://', init)
        self.assertIn('validatorUrl: null', init)
        self.assertIn('COPY --from=builder /src/docs /app/docs', self.read('Dockerfile'))
        self.assertNotIn('docs', self.read('.dockerignore').splitlines())

    def test_spa_browser_policy_is_narrow_and_does_not_cover_backend_docs(self):
        nginx = self.read('frontend/nginx.conf')
        match = re.search(r'location\s+/\s*\{([^{}]*)\}', nginx)
        self.assertIsNotNone(match, 'SPA location required')
        spa = match[1]
        headers = dict(re.findall(r'add_header\s+([\w-]+)\s+"([^"]+)"\s+always\s*;', spa))
        self.assertIn('Content-Security-Policy', headers)
        policy = {}
        for directive in headers['Content-Security-Policy'].split(';'):
            words = directive.split()
            if words:
                self.assertNotIn(words[0], policy, 'Duplicate CSP directive')
                policy[words[0]] = set(words[1:])
        for key, value in {'default-src': {"'self'"}, 'base-uri': {"'self'"}, 'object-src': {"'none'"},
                           'frame-ancestors': {"'none'"}, 'form-action': {"'self'"}}.items():
            self.assertEqual(policy[key], value)
        self.assertNotIn("'unsafe-inline'", policy['script-src'])
        self.assertNotIn("'unsafe-eval'", policy['script-src'])
        self.assertIn("'wasm-unsafe-eval'", policy['script-src'])
        self.assertEqual(policy['connect-src'], {"'self'", '$nanika_upload_origin', 'https://www.googleapis.com'})
        self.assertIn('include /etc/nginx/conf.d/nanika-upload-origin*.map;', nginx)
        for values in policy.values():
            self.assertNotIn('*', values); self.assertNotIn('https:', values)
        self.assertEqual(policy['media-src'], {"'self'", 'blob:'})
        self.assertEqual(policy['worker-src'], {"'self'", 'blob:'})
        self.assertEqual(policy['img-src'], {"'self'", 'data:', 'blob:', 'https://lh3.googleusercontent.com'})
        self.assertEqual(policy['font-src'], {"'self'"})
        self.assertEqual(policy['style-src'], {"'self'", "'unsafe-inline'"})
        self.assertEqual(headers['X-Content-Type-Options'], 'nosniff')
        self.assertEqual(headers['Referrer-Policy'], 'no-referrer')
        self.assertEqual(headers['X-Frame-Options'], 'DENY')
        self.assertEqual(headers['Permissions-Policy'], 'camera=(), microphone=(), geolocation=(), payment=(), usb=()')
        backend_blocks = re.findall(r'location\s+(?:=\s+)?/backend/[^\s]*\s*\{([^{}]*)\}', nginx)
        self.assertGreaterEqual(len(backend_blocks), 2, 'Backend proxy locations required')
        for block in backend_blocks:
            self.assertNotIn('Content-Security-Policy', block)

    def service_block(self, compose: str, service: str) -> str:
        lines = compose.splitlines()
        marker = f"  {service}:"
        try:
            start = lines.index(marker)
        except ValueError:
            self.fail(f"Missing Compose service: {service}")

        block: list[str] = []
        for line in lines[start + 1:]:
            if line.startswith("  ") and not line.startswith("    ") and line.rstrip().endswith(":"):
                break
            block.append(line)
        return "\n".join(block)

    def test_compose_keeps_api_and_frontend_ports_loopback_only(self) -> None:
        compose = self.read("docker-compose.yml")
        self.assertIn('"127.0.0.1:8080:8080"', compose)
        self.assertIn('"127.0.0.1:${FRONTEND_PORT:-6742}:80"', compose)
        self.assertNotIn('"8080:8080"', compose)
        self.assertNotIn('"${FRONTEND_PORT:-6742}:80"', compose)
        self.assertIn("TRUST_PROXY_HEADERS: ${TRUST_PROXY_HEADERS:-false}", compose)
        self.assertIn("NANIKA_BIND_ADDRESS: ${NANIKA_BIND_ADDRESS:-0.0.0.0}", compose)

    def test_postgres_remains_internal_to_compose_network(self) -> None:
        compose = self.read("docker-compose.yml")
        postgres = self.service_block(compose, "postgres-db")
        backend = self.service_block(compose, "backend")

        self.assertNotRegex(postgres, r"(?m)^\s{4}ports:\s*$")
        self.assertIn("- nanika_network", postgres)
        self.assertIn("DB_HOST: postgres-db", backend)
        self.assertIn("DB_PORT: 5432", backend)

    def test_local_test_compose_exposes_postgres_on_loopback_only(self) -> None:
        override = self.read("deploy/dev/docker-compose.test.yml")
        self.assertIn("postgres-db:", override)
        self.assertIn('"127.0.0.1:5433:5432"', override)
        self.assertNotIn('"5433:5432"', override)
        self.assertNotIn("0.0.0.0", override)
        self.assertNotIn("[::]", override)
        for secret_key in ("DB_PASSWORD", "PASS_PEPPER", "NANIKA_JWT_SECRET", "GOOGLE_CLIENT_SECRET"):
            self.assertNotIn(secret_key, override)

    def test_host_nginx_canonicalizes_only_at_the_trusted_local_boundary(self) -> None:
        nginx = self.read("deploy/nginx/nanika.conf")
        self.assertIn("set_real_ip_from 127.0.0.1;", nginx)
        self.assertIn("set_real_ip_from ::1;", nginx)
        self.assertIn("real_ip_header CF-Connecting-IP;", nginx)
        self.assertIn("real_ip_recursive on;", nginx)
        self.assertIn("proxy_set_header X-Real-IP $remote_addr;", nginx)
        self.assertIn("proxy_set_header X-Forwarded-For $remote_addr;", nginx)
        self.assertIn("proxy_set_header CF-Connecting-IP $remote_addr;", nginx)
        self.assertNotIn("$proxy_add_x_forwarded_for", nginx)

    def test_frontend_proxy_preserves_the_canonical_header(self) -> None:
        nginx = self.read("frontend/nginx.conf")
        self.assertIn("proxy_set_header X-Real-IP $http_x_real_ip;", nginx)
        self.assertIn("proxy_set_header CF-Connecting-IP $http_x_real_ip;", nginx)

    def test_upload_stays_outside_the_cloudflare_tunnel(self) -> None:
        cloudflared = self.read("deploy/cloudflared/config.yml.example")
        self.assertNotIn("upload.", cloudflared)

    def test_proxy_trust_default_is_fail_closed(self) -> None:
        self.assertIn("TRUST_PROXY_HEADERS=false", self.read(".env.example"))

    def test_backend_image_freezes_non_root_identity_and_storage_boundary(self) -> None:
        dockerfile = self.read("Dockerfile")
        normalized = " ".join(dockerfile.replace("\\\n", " ").split())
        self.assertIn("install -d -o 10001 -g 10001 -m 0750 /app/nanika_storage", normalized)
        user_directives = [
            line.strip()
            for line in dockerfile.splitlines()
            if line.strip().startswith("USER ")
        ]
        self.assertTrue(user_directives, "Dockerfile must define a runtime USER")
        self.assertEqual(user_directives[-1], "USER 10001:10001")
        self.assertNotRegex(dockerfile, r"(?m)^\s*RUN\s+.*chown\s+-R\s+.*\s+/app\s*$")

    def test_production_server_excludes_testing_macro(self) -> None:
        cmake = self.read("backend/CMakeLists.txt")
        self.assertNotIn("target_compile_definitions(savebox_server PRIVATE NANIKA_TESTING", cmake)

    def test_drive_sync_setting_reaches_backend_only(self) -> None:
        compose = self.read("docker-compose.yml")
        key = "NANIKA_FSYNC_CHUNKS"
        self.assertIn(f"{key}=false", self.read(".env.example").splitlines())
        self.assertIn(key + ": ${NANIKA_FSYNC_CHUNKS:-false}", self.service_block(compose, "backend"))
        self.assertNotIn(key, self.service_block(compose, "frontend"))

    def test_backend_compose_has_no_identity_override_and_named_storage_volume(self) -> None:
        compose = self.read("docker-compose.yml")
        backend = self.service_block(compose, "backend")
        self.assertNotRegex(backend, r"(?m)^\s+user:\s*")
        self.assertRegex(
            backend,
            r"(?m)^\s+-\s+nanika_storage:/app/nanika_storage\s*$",
        )
        self.assertRegex(compose, r"(?ms)^volumes:\s*.*?^\s{2}nanika_storage:\s*$")
        self.assertNotRegex(backend, r"(?m)^\s+privileged:\s*")
        self.assertNotRegex(backend, r"(?m)^\s+cap_add:\s*$")

    def test_deployment_mode_defaults_fail_closed_to_public(self) -> None:
        frontend_dockerfile = self.read("frontend/Dockerfile")
        self.assertIn("ARG VITE_DEPLOYMENT_MODE=public", frontend_dockerfile)

        compose = self.read("docker-compose.yml")
        self.assertIn("NANIKA_DEPLOYMENT_MODE: ${NANIKA_DEPLOYMENT_MODE:-public}", compose)
        self.assertIn("VITE_DEPLOYMENT_MODE: ${NANIKA_DEPLOYMENT_MODE:-public}", compose)

        env_example = self.read(".env.example")
        self.assertIn("NANIKA_DEPLOYMENT_MODE=public", env_example)
        self.assertNotIn("VITE_DEPLOYMENT_MODE=", env_example)

        public_manifest = self.read("frontend/src/shared/config/deployment-manifest.public.ts")
        self.assertNotIn("drive.readonly", public_manifest)
        self.assertNotIn("kasumi-bridge", public_manifest)

    def test_shell_scripts_enforce_lf_and_compose_uses_ghcr_images(self) -> None:
        gitattributes = self.read(".gitattributes")
        self.assertIn("*.sh text eol=lf", gitattributes.splitlines())

        frontend_dockerfile = self.read("frontend/Dockerfile")
        self.assertIn(
            "sed -i 's/\\r$//' /docker-entrypoint.d/15-nanika-upload-origin.sh",
            frontend_dockerfile,
        )

        compose = self.read("docker-compose.yml")
        self.assertIn(
            "ghcr.io/lviniciusk/nanika-backend:${NANIKA_IMAGE_TAG:-v0.1.0}",
            compose,
        )
        self.assertIn(
            "ghcr.io/lviniciusk/nanika-frontend:${NANIKA_IMAGE_TAG:-v0.1.0}-${NANIKA_DEPLOYMENT_MODE:-public}",
            compose,
        )


if __name__ == "__main__":
    unittest.main()
