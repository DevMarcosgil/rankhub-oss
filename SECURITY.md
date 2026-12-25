# Security Policy

RankHub handles business records, proposals, customer portals, double-entry accounting (`Books`), and scoped AI agent execution (`MCP` + `Harness`). We treat security and tenant isolation issues as top priority.

## Reporting a Vulnerability Privately

**Please do NOT report security vulnerabilities in public GitHub Issues, Discussions, or Pull Requests.**

Report suspected vulnerabilities through either private channel:

1. **GitHub Private Vulnerability Reporting:** Use the **Security → Report a vulnerability** button on this GitHub repository (preferred, encrypted end-to-end with maintainers).
2. **Email:** Send details to **security@verticalagent.app**.

### What to Include

- Affected route, MCP tool, file path, and commit SHA or release tag.
- Minimal reproduction steps using **fictional test data only** (never test against another tenant's workspace on `verticalagent.app`).
- Impact assessment (for example: cross-workspace/project read or write, auth/2FA/CSRF bypass, SSRF, privilege escalation, or approval-tier bypass).

## Response & Coordinated Release Policy

- **Acknowledgement:** Within **48 hours** of receipt.
- **Triage & Fix Plan:** Within **5 business days** for confirmed vulnerabilities.
- **Patch & Disclosure:** Confirmed fixes are deployed to official hosted workspaces (`verticalagent.app`) first and pushed to the public open-source repository **the same day**, followed by release notes crediting the reporter (unless you prefer to remain anonymous).

## High-Priority Scope

- Cross-workspace (`workspace_id`) or cross-project (`project_id`) data access
- Authentication, TOTP 2FA, session revocation, or CSRF validation (`src/auth.js`, `src/security.js`)
- Harness Tier-3 approval bypass, API key scope escape, or custom-tool sandbox escape (`src/harness/`)
- Double-entry ledger immutability or Stripe webhook signature verification (`src/books/`, `src/stripe-billing.js`, `src/signup-billing.js`)
- Server-Side Request Forgery (SSRF), SQL injection, or Stored XSS in customer-facing documents
