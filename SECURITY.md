# Security Policy

## Reporting a vulnerability

**Do not open a public GitHub issue for security vulnerabilities.** Use
[GitHub's private vulnerability reporting](https://github.com/matematicsolutions/patron/security/advisories/new).

We aim to acknowledge within **72 hours** and coordinate a disclosure timeline.

For email contact (if GitHub reporting is unavailable):
**security@matematic.co**

## What we treat as critical

- **Audit chain integrity bypass.** If you find a way to mutate
  `audit_log` without `npm run audit:verify` detecting it,
  this is a P0. Hash-chain integrity is a Constitution-level
  guarantee (Konstytucja AI Art. 3).
- **Tajemnica zawodowa leak.** Any path that surfaces document content,
  chat messages, or user metadata to an unauthorized party (cross-user,
  cross-tenant, public unauthenticated). Patron is built for law firms -
  this is the heaviest single concern.
- **Authentication / Authorization bypass.** Any flow that lets a user
  reach data of another user without an explicit grant.
- **SSRF / RCE / Path traversal** in document conversion (libreoffice),
  PDF extraction (pdfjs), or MCP connector handlers.

## In-scope

- Patron shell (`patron` repo): backend, frontend, governance docs.
- The 7 Polish and EU MCP connectors (`mcp-saos`, `mcp-nsa`, `mcp-isap`, `mcp-krs`,
  `mcp-eureka`, `mcp-eu-sparql`, `mcp-eu-compliance`).
- Deployment artifacts (`Dockerfile`, `docker-compose.yml`, `bundle-mcp.cjs`).

## Out-of-scope

- Supabase, MinIO, LibreOffice - report upstream.
- Vulnerabilities in user-supplied LLM providers (Anthropic / Google /
  OpenAI) - report to provider.
- DoS via expensive queries - Patron has rate limiting; we treat
  rate-limit bypass as in-scope but pure traffic flooding is not a
  Patron bug.
- Vulnerabilities in dependencies that are not exploitable in the
  Patron codepath. Reporting tools like Snyk / Dependabot occasionally
  flag transitive deps that we don't actually call.

## PII pseudonymization layer

Before a chat request goes to a cloud model, Patron replaces personal data with tokens
(`[PERSON_1]`, `[PESEL_1]`, `[ORG_2]`) and restores the originals in the answer. It covers Polish
identifiers (PESEL, NIP, REGON, KRS), names, organization names, addresses, e-mail addresses and
phone numbers. The token map is kept in memory for the request and is never sent to the provider.
Code: `backend/src/lib/pseudonim/`.

**Masking lowers the risk; it does not remove it.** Some names and companies slip through, bank
account numbers and phone numbers without +48 are not masked, and a misspelled PESEL (for example
from a scan) can pass. That is why privileged matters are limited to a local model by default
([Constitution](governance/CONSTITUTION.md) Art. 5). A bypass of that block is in scope and critical.

**Decision records**: [ADR-0003](governance/adr/0003-pseudonimizacja-pii-pre-llm.md) (the design) and
[ADR-0067](governance/adr/0067-governance-routingu-llm-data-residency.md) (wiring into chat).

**Cherry-picked from**: [sure-scale/hey-jude](https://github.com/sure-scale/hey-jude)
(AGPL-3.0). The module stays under AGPL-3.0.

## Known acceptable risks

| Risk | Mitigation | Accepted because |
|---|---|---|
| CBOSA cert chain not in default trust store | `mcp-nsa` uses `rejectUnauthorized: false` for `orzeczenia.nsa.gov.pl` only | Public judgments data, no PII transit, MITM risk negligible vs reach |
| CSP disabled in helmet | Headers `Permissions-Policy`, `Referrer-Policy`, HSTS still active | CSP tuning for Supabase + MinIO + chat streaming requires per-deployment work; targeted Phase 4.4 follow-up |
| Input-security open-mode globalny (ADR-0105, `PATRON_INPUT_SECURITY_ENFORCE` default OFF) | Desktop single-user: własne skany kancelarii nie trafiają do kwarantanny (statek w porcie) | Akceptowalne na desktopie. **PRZED wdrożeniem serwerowym / multi-tenant** ustawić enforce ON per-mode (`!isSqliteBackend()` → ON) — rezerwacja ADR-0105 niezmaterializowana; audyt Fable5 2026-06-11 oś 2 (D4) |

## Supported versions

| Version | Supported |
|---|---|
| 1.x | ✅ - fixes ship in the latest release |
| pre-fork (Mike upstream) | ❌ - report to https://github.com/open-legal-products/mike |

## How we run security

- **Static analysis**: CodeQL; Dependabot watches dependencies.
- **Tests**: CI runs the backend and frontend suites, and a separate audit chain self-test
  (21 tests, 4 attack scenarios) whose count is pinned, so a skipped test fails the build.
- **Leak scan**: the publication gate checks changes for personal data and secrets, and scans the
  full git history once a week.
- **Constitution**: breaking a rule from `governance/CONSTITUTION.md` requires an ADR and a new
  version of the Constitution.

## Hardening checklist dla operatorów kancelarii

Patrz `deploy/README.md` § Troubleshooting + `deploy/BACKUP.md`.
Skrót:

- [ ] Rotacja `DOWNLOAD_SIGNING_SECRET` i `USER_API_KEYS_ENCRYPTION_SECRET`
      co najmniej raz w roku.
- [ ] Sekrety w `.env.docker` z ACL `600`, tylko właściciel kontenera czyta.
- [ ] Reverse proxy (Caddy / nginx) terminuje TLS, backend nasłuchuje
      lokalnie (loopback / docker network).
- [ ] `npm run audit:verify` jako cotygodniowy cron (Phase 4.4 follow-up:
      wbudować w `backup.sh`).
- [ ] Backup szyfrowany `age` zgodnie z `deploy/BACKUP.md`, test
      odtworzenia raz na kwartał.
- [ ] Monitoring (Uptime Kuma) na `/health` + healthcheck Postgresa /
      MinIO.
- [ ] Aktualizacje `docker compose pull && docker compose up -d --build`
      co miesiąc albo natychmiast przy security advisory.

## Coordinated disclosure

Po raportowaniu:

1. Potwierdzenie 72h.
2. Wstępna ocena (impact, exploit complexity) w 5 dni.
3. Patch + advisory w 30 dni (P0) / 90 dni (inne).
4. Publikacja po patch + 7 dni heads-up dla głównych instalacji
   (kancelarie pilotażowe).

## Credits

W przyszłości - Hall of Fame dla zgłaszających, gdy będziemy mieli
pierwsze raporty.
