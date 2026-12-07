# Security Policy

## Supported Versions

| Version | Security Support |
| --- | --- |
| `0.1.x` | Supported |
| `< 0.1` | Unsupported |

---

## Reporting a Vulnerability

**Do not open a public issue** for security vulnerabilities, key/metadata leaks, or authentication/authorization bypasses.

If you discover a vulnerability:

1. Use **GitHub Security Advisories** (*Report a vulnerability* in the repository's *Security* tab) or contact the maintainers directly in private.
2. Include in your report:
   - Issue type and affected component (`frontend/`, `backend/`, `deploy/`).
   - Clear reproduction steps or a minimal PoC.
   - Expected impact (e.g., cross-user isolation break, `Authorization` bypass, key exposure, or path traversal).
3. Wait for confirmation and remediation before public disclosure.

---

## Security Model and Scope

Nanika's Zero-Knowledge model, trust boundaries, and cryptographic guarantees are documented in:

- [Security Model](docs/security/README.md)
- [Zero-Knowledge in Nanika](docs/security/zero-knowledge.md)
- [Key Lifecycle](docs/security/keys-lifecycle.md)
- [Trust Boundaries](docs/architecture/trust-boundaries.md)
- [My Drive Format (`NANI`)](docs/architecture/my-drive-format.md)
