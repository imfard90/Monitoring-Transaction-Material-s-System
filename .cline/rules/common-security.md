# Security Guidelines

## Mandatory Security Checks

Before ANY commit:
- [ ] No hardcoded secrets (API keys, passwords, tokens)
- [ ] All user inputs validated
- [ ] SQL injection prevention (parameterized queries)
- [ ] XSS prevention (sanitized HTML)
- [ ] CSRF protection enabled
- [ ] Authentication/authorization verified
- [ ] Rate limiting on all endpoints
- [ ] Error messages don't leak sensitive data

## Secret Management

- NEVER hardcode secrets in source code
- ALWAYS use environment variables or a secret manager
- Validate that required secrets are present at startup
- Rotate any secrets that may have been exposed

## Security Response Protocol

If security issue found:
1. STOP immediately
2. Apply `.agents/skills/security-review/SKILL.md` or run `/security` workflow when relevant
3. Fix CRITICAL issues before continuing
4. Rotate any exposed secrets
5. Review entire codebase for similar issues

## MTMS-Specific Security Checks

- Better Auth: verify credentials (`verifyPassword`) before session revocation (`revokeAllUserSessions`)
- Rate limiting: `@/lib/security/rate-limit` with `{ failClosed: true }` on auth and critical mutation routes
- Server Actions: enforce `getSessionUser()`/`requireWarehouseAccess()` **before** state mutation; keep decrypted credential helpers outside `'use server'` files
- Internal routes: restrict `/api/internal/*` and redact `pid`/`checks` externally on `/api/health`
- PostgreSQL: pin `SET search_path` on all `SECURITY DEFINER` routines and maintain Full RLS + FK indexes
