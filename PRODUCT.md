# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Users

Two kinds of operator use the same admin dashboard (`/admin`) on the same build:

- **A self-hoster running a server alone.** Checks in occasionally. Needs to know the server is healthy, finish setup (email, providers, branding), and act on the rare thing that needs them.
- **Cilica Cloud's ops team.** Daily work across many accounts: support lookups, moderating reported links, retrying failed work, managing plans and integrations. Roles: owner, admin, support, billing; each sees only the pages its scopes allow.

Confirmed for the dashboard redesign (2026-11-29): build the home around both, role-aware, leading with what needs a person.

## Product Purpose

Cilica Server is the sync server for Cilica, a private, local-first notes app: end-to-end encrypted sync and backup, sharing and realtime collaboration, cloud transcription and AI gateways, remote scheduled tasks, an admin dashboard and a management API. The dashboard exists so an operator can see what is true now, change it safely, and see who did what.

## Positioning

The server never holds plaintext content or keys. The dashboard shows metadata only and says plainly where content is sealed, rather than leaving blanks. Cilica Cloud and self-hosters run the exact same build; nothing is Cloud-only.

## Operating Context

- Browser dashboard served by the server itself; also reachable through the jump palette (Cmd/Ctrl K).
- Every change is audited in the same transaction; destructive actions need a fresh sign-in (5 minutes).
- Background work runs through job queues; webhooks deliver signed events; a separate billing service drives plans through the management API.

## Capabilities and Constraints

- Accounts: list, search, create with sign-in link, rename, suspend/restore, sign out everywhere, devices and sessions, reset two-factor, resend verification, export metadata, delete (scheduled purge), usage, remote tasks.
- Organisations: create, members within seats, delete.
- Plans and add-ons, default plan, entitlements (grant, revoke).
- Sharing: shared notes by metadata, links, reports (reveal with reporter's key, dismiss, revoke), revoke links.
- AI providers and models (Anthropic, OpenAI-compatible, Ollama) with credit pricing; transcription providers (Soniox, Deepgram, AssemblyAI, OpenAI, compatible) with a default.
- Service accounts and API keys (scopes, IP allowlist, signatures, expiry); webhooks (events, deliveries, replay, rotate secret).
- Jobs (queues, failed jobs, retry), remote tasks runner (runs, runner key rotation), audit log, system (versions, migrations, nodes), runtime settings, admins and roles.
- Constraints: no content, keys or tokens in the server's hands, logs, jobs or audit entries; one build for every scale; shared state via adapters so self-hosters need only Postgres.

## Brand Commitments

- Cilica's own design system: one calm opaque sheet, monochrome with a single graphite accent, Inter for UI, Newsreader for headings on account pages, warm graphite dark mode, springs for motion, pixel ridgeline scene and pixel illustrations on the pages a browser sees before the notes open.
- Voice: plain, second person, sentence case, buttons name outcomes, errors say what went wrong and what to do next, no emoji.
- The admin dashboard should feel part of the same product as the sign-in/setup pages and the app (user request, 2026-11-29).
- Licence: source-available (Cilica Server License); never call it open source.

## Evidence on Hand

- Current dashboard: `src/admin/client/`, design system in `docs/admin-design-system/`.
- Account pages and ridgeline art: `src/web/client/` (`scene.tsx`, `art.tsx`, `styles/`).
- App design system: `../Cilica/docs/design-system/`.
- No customer quotes, usage numbers or benchmarks exist for marketing use; dashboard mockups use labelled sample data.

## Product Principles

1. Lead with what needs a person; analytics support decisions, they don't replace actions.
2. Every page answers: what is true now, what will this action do, who did what.
3. Show what the server knows and say plainly what it can't (sealed content).
4. Same pages for one person and for a team; scale changes rows, not structure.
5. Role-aware, never role-confusing: hide what a role can't open, explain what it can't do.

## Accessibility & Inclusion

Status never relies on colour alone; text meets 4.5:1 in both themes; full keyboard use including the jump palette; reduce motion respected.
