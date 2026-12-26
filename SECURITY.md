# Security Policy

## Security Boundaries

- **Loopback-only consoles**: Bot consoles (`:3200` / `:3201`) and Fleet Console (`:3202`) bind to `127.0.0.1` and require a randomly generated `x-console-token` header with constant-time comparison, JSON content-type checks, and Origin/Host validation.
- **Fail-closed allowlists**: Empty `allow.private` / `allow.groups` deny all messages when `allowAllWhenEmpty` is `false`.
- **Session-scoped agent tokens**: Tool calls from group/private AI sessions use `x-agent-token` + `x-agent-call` headers so missing tokens cannot escalate to operator privileges.
- **Utility LLM SSRF guard**: Active Memory and Offline Diary default to loopback-only URLs unless `allowRemote: true` is explicitly configured for HTTPS endpoints.
- **Media safety**: `src/safe-fetch.js` enforces SSRF/Fake-IP protections and size limits; `src/vision-image.js` decodes images in an isolated worker with pixel/RGBA budgets.
- **Active Memory deterministic gates**: Six code-level gates (archive backup, JSON schema validation, `isOwner` isolation, `explicit > inferred`, hallucination circuit breaker, DLP and `{{` escaping) guard memory updates.
- **Offline privacy gate**: Run `npm run privacy-scan` before committing or publishing to catch real IDs, host paths, credentials, and ignored runtime files.

## Reporting a Vulnerability

Please do **not** open a public issue containing live tokens, credentials, personal data, or working exploit payloads against a production deployment.

Instead, report security issues privately to the repository maintainer via GitHub Security Advisories (Private Vulnerability Reporting) with:
- A concise description of the vulnerability and affected file/route;
- Minimal reproduction steps using synthetic placeholder data;
- Impact assessment and suggested remediation (if available).
