# almyty - Developer Reference

## Project Overview

**almyty** is an open platform for building, deploying, and running AI agents. It parses API schemas (OpenAPI, GraphQL, SOAP, Protobuf, SDK), auto-generates tools, and lets users compose multi-LLM agent pipelines with a visual builder. Agents and tools are served via MCP, A2A, UTCP, Agent Skills, and an OpenAI-compatible API. Users can also create custom tools manually (HTTP, JavaScript, GraphQL, LLM-powered).

---

## Tech Stack

### Backend
- **Framework**: NestJS 11 + TypeScript 5.7
- **Database**: PostgreSQL 16 (TypeORM 0.3)
- **Cache**: Redis 7
- **Queue**: BullMQ (async schema import, tool generation)
- **Auth**: httpOnly cookie + JWT + bcrypt (no localStorage tokens)
- **Health**: @nestjs/terminus (liveness, readiness, full health)
- **Port**: 3000

### Frontend
- **Framework**: React 18 + TypeScript + Vite 8
- **UI**: shadcn/ui (Radix UI primitives) + Tailwind CSS 3.4
- **State**: Zustand 4 + TanStack React Query 5
- **Tables**: TanStack React Table 8
- **Forms**: react-hook-form 7 + zod 3 + @hookform/resolvers 5
- **Agent Builder**: @xyflow/react (ReactFlow)
- **Port**: 3002 (dev), 8080 (production/nginx)

### Infrastructure
- **Docker**: Multi-stage Dockerfiles (node:26-alpine, nginx:1.31-alpine)
- **Docker Compose**: postgres, redis, backend, frontend, nginx
- **Kubernetes**: Kustomize base + 3 overlays (development, staging, production)
- **CI/CD**: GitHub Actions
- **TLS**: Let's Encrypt via cert-manager

---

## Codebase Structure

```
backend/src/
├── entities/          # 38 TypeORM entities
├── modules/
│   ├── agent-channels/ # An agent's channels: branding + visitor rules, publishing, builds, signing
│   ├── agents/        # Agent CRUD, DAG execution engine, scheduler, webhooks, OpenAI-compat API
│   ├── apis/          # API CRUD, schema import
│   ├── audit-log/     # Audit trail for sensitive actions
│   ├── auth/          # JWT auth, registration, login, OAuth
│   ├── credentials/   # Credential storage + OAuth2 client flow
│   ├── files/         # File uploads / attachments
│   ├── gateways/      # Gateway CRUD, auth enforcement, protocol serving, unified endpoint
│   ├── health/        # /health, /health/live, /health/ready
│   ├── jobs/          # BullMQ background jobs
│   ├── json-schema-translator/ # JSON Schema conversion
│   ├── llm-providers/ # OpenAI, Anthropic, + 12 more provider integrations
│   ├── mail/          # Outbound email
│   ├── mcp/           # MCP, UTCP, A2A controllers + MCP OAuth 2.1 server + transports
│   ├── memory/        # Agent memory + embedding service
│   ├── model-catalog/ # Model cards, router (policy -> ordered candidates), automatic price feed
│   ├── model-registry/# Weights + manifests (s3://, file://, hf://)
│   ├── model-deployments/ # Provider adapters (HF Endpoints, Modal, stub), reconcile loop, budgets
│   ├── monitoring/    # Metrics, usage tracking
│   ├── organizations/ # Multi-tenancy, RBAC
│   ├── plugins/       # Plugin system (5 built-in: rate-limiter, pii-filter, etc.)
│   ├── runner/        # Runner registration, FSM, dispatch resolution (cluster 5)
│   ├── workspace/     # Workspace lifecycle (active/released/expired/stranded), TTL sweep
│   ├── schema-parser/ # 5 parsers: OpenAPI, GraphQL, SOAP, Protobuf, SDK
│   ├── tool-hub/      # Tool catalog / discovery
│   ├── tools/         # Tool CRUD, generation, execution, skill export, JS sandbox
│   ├── users/         # User management
│   └── versions/      # Universal entity versioning (typeorm-versions)

frontend/src/
├── pages/             # Thin page shells — each page delegates to extracted components
├── components/
│   ├── ui/            # shadcn/ui primitives (skeleton, empty-state, query-error, data-table, etc.)
│   ├── agents/        # Agent builder + detail components (nodes/, builder/, detail/)
│   ├── analytics/     # Per-tab analytics components (7 tabs)
│   ├── apis/          # API list + detail components
│   ├── gateways/      # Gateway detail components
│   ├── llm-providers/ # Provider dialogs + columns
│   ├── tools/         # Tool dialogs
│   └── layout/        # DashboardLayout, AuthLayout
├── hooks/             # useCreateDeepLink, etc.
├── lib/               # API client (axios + withCredentials), clipboard helper, utilities
├── store/             # Zustand stores (auth, organization, app)
└── types/             # TypeScript types

packages/
├── almyty-cli/        # @almyty/cli — umbrella binary delegating to all CLIs below
├── auth-cli/          # @almyty/auth — browser-based login, token storage
├── agents-cli/        # @almyty/agents — list, run, inspect agents
├── models-cli/        # @almyty/models — model cards, validation, deployments
├── credentials-cli/   # @almyty/credentials — keys, tokens and accounts: add, check, share
├── chat-cli/          # @almyty/chat — interactive agent REPL
├── skills-cli/        # @almyty/skills — install API skills into 30 AI coding agents
├── mcp-server/        # @almyty/mcp-server — skill-first MCP proxy
├── cli-tests/         # Smoke tests gated behind RUN_CLI_SMOKE=1
├── desktop-shell/     # Electron window a Desktop app channel build is packaged into (never published on its own)
└── runner/            # @almyty/runner — long-running daemon that runs CLI agents on the user's machine
```

---

## Key Facts

- **Entities**: 73 (`ls backend/src/entities/*.entity.ts | wc -l` — count it, do not trust this line)
- **Agent node types** (14): `input`, `output`, `llm_call`, `tool_call`, `condition`, `transform`, `loop`, `parallel`, `merge`, `sub_agent`, `verify`, `extract_context`, `decision`, `code` (a script over the agent's tools, code mode). The dispatch switch in `agents/agent-node-executor.ts` is the list — count it there. `verify` runs a panel of refute-only checkers and emits a verdict a `condition` can branch on; `extract_context` compresses what upstream steps learned into a small structured brief. Both are load-bearing for the compiled strategies (cascade, best_of_n, explore_extract_patch). All 14 are in the builder's **Steps** palette (`node-palette.tsx`) — see `docs/strategies.md`.
- **Gateway types**: **Create gateway** makes exactly one of MCP, UTCP, Skills (`GATEWAY_PROTOCOLS` in `frontend/src/lib/gateway-connect.ts`). A2A, web chat, widget and messaging gateways are channel gateways (`CHANNEL_GATEWAY_TYPES`): `GatewaysService.create` refuses one without `forChannel`, so they exist only through an agent's channel.
- **Channel types** (on the agent, `agent_channels`): `web`, `widget`, `a2a`, `tui`, `desktop` + 15 messaging platforms. `tui` compiles via `bun --compile`; `desktop` packages via electron-builder. Every gateway a channel stands up (web chat, widget, A2A, messaging) is made only through `upsertForChannel`. See `docs/channels.md`.
- **Tool types**: API (auto-generated), HTTP, JavaScript (sandboxed via worker_threads), GraphQL, LLM, SDK
- **LLM Providers**: 43. `backend/src/entities/llm-provider-type.ts` is the list, mirrored member-for-member in `frontend/src/types/index.ts`; count it there rather than trusting a list in prose. It spans the first-party vendors (OpenAI, Anthropic, Google Gemini, Mistral, xAI, DeepSeek, Cohere), the hosted-inference fleet (Groq, Together, OpenRouter, Fireworks, Cerebras, DeepInfra, Novita, Baseten, Nebius, SambaNova, Perplexity, and more), cloud-owned surfaces (Azure OpenAI, Azure AI Foundry, AWS Bedrock, Vertex AI, DigitalOcean, RunPod, Modal), brand-named model families (Moonshot, Qwen, MiniMax, Upstage, Writer, Z.ai, and the Chinese vendors Qianfan, Hunyuan, Volcengine, Spark), European inference services (Hetzner, Infomaniak, Exoscale, Privatemode), plus Hugging Face, Ollama and `custom`. Most are OpenAI-compatible and ride the OpenAI dispatch path; Ollama is keyless local inference, and its private URLs are gated by `OLLAMA_ALLOW_PRIVATE_URLS` (default off).
- **Chat channel adapters**: 16, in `gateways/channels/adapters/` NOT `interfaces/` (Slack, Discord, Telegram, WhatsApp, WhatsApp Cloud, SMS, iMessage via Sendblue, iMessage via LoopMessage, Microsoft Teams, Google Chat, Signal, Matrix, IRC, Email, Webhook, Chat Widget). Chat Widget serves both `CHAT_WIDGET` and `HOSTED_CHAT`, so 16 adapter classes cover 17 gateway types. Shared pipeline + AI disclosure in `channel-gateway.service.ts`; Discord inbound via `discord-gateway.transport.ts`. SMS is Twilio-backed and verifies `X-Twilio-Signature` via `twilio-signature.helper.ts`; WhatsApp Cloud talks to Meta directly, verifies `X-Hub-Signature-256` fail-closed and answers the `hub.challenge` GET handshake in `unified-gateway-delegation.helper.ts`. iMessage goes through a relay picked when adding the channel (`imessage_sendblue`, `imessage_loopmessage`); neither relay signs, so each checks a shared header value fail-closed (`shared-secret.helper.ts`) and drops echoes/status events via `carriesMessage`. Audit: `docs/interface-adapters-audit.md`
- **Built-in plugins**: 5 (performance-monitor, rate-limiter, pii-filter, request-logger, security-scanner)
- **Backend tests**: 535 suites, 8,881 tests (NestJS 11). Real-integration specs in `src/test/integration/` require `RUN_DB_INTEGRATION=1`. Run the full suite on an otherwise idle machine: several concurrent runs deadlock on each other and report SIGSEGV workers, which looks like a code failure and is not.
- **Frontend tests**: 175 vitest files, 1,211 tests + Playwright E2E suite (`frontend/tests/e2e/`)
- **Agent Skills**: Compliant with https://agentskills.io spec
- **Models layer** (`docs/models.md`): support is registry data, never a code list. One user concept: a connected provider; its models appear by themselves (`POST /llm-providers/connect`, synced on connect, on every key check and every six hours). A card is usable only via `Model.isSelectable()` (active + callable + checked), and a provider's models are checked together when the provider's key check passes (`readiness.ts`); a refused key takes them out, a MODEL_NOT_FOUND marks one unavailable. Pricing is automatic (LiteLLM feed + OpenRouter cross-check); the table in `llm-models.helper.ts` is an offline seed only. Invariants: deployment adapters never import each other; `providerConfig` is opaque to everything but its adapter; only the reconcile processor mutates a provider; routed calls stamp `routing` attribution on the response, node result and audit log.
- **Credentials** (`docs/connections.md`): the single store for every third-party secret is `credentials`; connectors are data (`GET /credentials/services`), a connection is a Credential with connectorKey/accountLabel/health, use goes through grants (`connection_grants`) and every resolve is audited. No module may add a secret column of its own (`no-secrets-outside-credentials.spec.ts` ratchets this). The model registry is an org-owned `s3_compatible` connection; env `MODEL_REGISTRY_S3_*` only seeds a single-tenant install.

---

## Ports

| Service | Dev Port | Container Port |
|---------|----------|---------------|
| Backend | 4000 (host) | 3000 |
| Frontend | 3002 (dev) | 8080 (nginx) |
| PostgreSQL | 5432 | 5432 |
| Redis | 6379 | 6379 |

---

## Database Configuration

TypeORM connects via individual params:
- `DATABASE_HOST`, `DATABASE_PORT`, `DATABASE_USERNAME`, `DATABASE_PASSWORD`, `DATABASE_NAME`
- `DB_SSL`: `"true"` for managed databases, `"false"` for local dev

---

## Commands

```bash
# Start everything (local dev)
docker-compose up -d

# Frontend dev
cd frontend && PORT=3002 npm run dev

# Backend tests
cd backend && npm run test

# Frontend tests
cd frontend && npm test -- --run

# Staging gate (run from this machine before every release): /health/ready,
# frontend/tests/staging as the QA user (.env.staging-qa.local, no keys, no
# stubs) and the CLI smoke tests; writes gate-report.md. Product faults behind
# failing tests are recorded in scripts/gate-findings.json, never skipped.
npm run gate:staging

# Health check
curl http://localhost:4000/health

# CLI tools (authenticate once, all CLIs share ~/.almyty/credentials.json)
npx @almyty/auth login
npx @almyty/agents list
npx @almyty/skills install @org/gateway
npx @almyty/skills search "weather"
npx @almyty/chat my-agent

# CLI smoke tests (requires auth + at least one gateway with tools)
cd packages/cli-tests && RUN_CLI_SMOKE=1 npx vitest run

# Build + push to Docker Hub
docker build -t almyty/api ./backend && docker push almyty/api
docker build -t almyty/frontend ./frontend && docker push almyty/frontend
```

---

## Commit Messages

Keep commit messages concise and human-readable:
- **Subject line**: imperative mood, under 72 chars. Example: `fix login redirect loop on stale cookie`
- **Body** (optional): 1-3 short paragraphs explaining *why*, not a blow-by-blow of *what*. Skip obvious details.
- **Never include**: AI tool URLs, session IDs, marketing copy, test count boilerplate, or multi-page essays. The diff speaks for itself.
- **No emoji** in commit messages or code.
- **Do not** add `Co-authored-by` or attribution trailers.

---

## Deploy Pins (do not change)

- `.github/workflows/*.yml`: All GitHub Actions pinned to latest major — `docker/build-push-action@v7`, `docker/setup-buildx-action@v4`, `docker/login-action@v4`, `actions/checkout@v6`, `actions/setup-node@v6`, `dorny/paths-filter@v4`.
- `frontend/Dockerfile`: the `nginx` tag is pinned. Read the Dockerfile for the
  current tag rather than trusting a version written here — this line said
  1.25 long after the file said 1.31, which turns "restore the pin" into a
  downgrade.

---

## Auth

Tokens live in httpOnly cookies only. `withCredentials: true` on every axios call. **Never** write tokens to `localStorage` — this was fixed in a security audit and regression tests enforce it.

---

## Design Documents

- `docs/design/layers.md` — The six layers (L1 egress → L6 orchestrator), what belongs where, and the cross-cutting concerns. Twenty-nine code comments cite it by layer number; keep it true or fix the comments.
- `docs/design/code-mode.md` — Code mode and tool discovery (design, under review): side-effect classes, search_tools/get_tool/run_code meta-tools, the server-side broker and staged change sets
- `docs/architecture.md` — System architecture: the layers, the backend module map, and the five request paths
- `docs/channels.md` — an agent's channels: publishing, builds, signing
- `docs/runner.md` — Runner + workspace architecture
- `docs/design/hosted-runners-and-always-on.md` — Design: hosted runner environments in k8s (not built) and always-on autonomous agents (phase 1 shipped); decisions and gVisor test results
- `docs/design/mcp-2026-07-28.md` — MCP spec compliance: gaps against 2025-06-18 / 2025-11-25 / 2026-07-28, one protocol core, runner transport split, phases P0-P2
- `docs/design/durable-runs.md` — Durable agent runs: append-only run event log (step 1 done: dual-write + projection check), lease-based loop, resume, idempotency keys, SSE replay; rollout and the worker-kill test
- `docs/models.md` — Models layer: catalog, routing, pricing, deployments (design: `docs/design/models-layer.md`)
- `docs/enterprise.md` — EE entitlements, what each grants, and how per-org gating works
- `docs/retention.md` — Data retention classes and the sweep
- `docs/brand/` — Color system, logo specs, typography

---

## Brand: Almyty

Design system v1 (white revision). Tokens live in `frontend/src/styles/tokens.css`, copied verbatim from the design-system package (`/Users/frane/Documents/Codex/2026-10-27/referenced-chatgpt-conversation-this-is-an/outputs/almyty-design-system`); details in `docs/brand/`.

- Always lowercase `almyty` in code and text. Capitalize `Almyty` only at sentence start.
- Primary: blue `#1469EC` (hover `#105BD0`, pressed `#0F4FB3`); dark `#7AB5FF`. Explicit hover/pressed tokens, never an opacity. **Not** violet.
- Light: text `#141E30`, secondary `#5C6980`, rules `#E6EBF2`, page `#FFFFFF`, app surround `#F6F9FD` (`bg-surround`), selected nav `#EBF3FF` with blue text `#185FCA` (`bg-selection text-selection-foreground`). Dark variants are in the same tokens file.
- shadcn `--accent` is the selection surface `#EBF3FF` per the design-system bridge; hover surfaces use `--am-surface-hover`.
- Status: paired text/surface tokens `info`, `success`, `warning`, `danger`, neutral (`bg-info-subtle text-info`, ...). Run states map through `frontend/src/lib/run-status.ts`.
- Fonts: Manrope for everything, JetBrains Mono for code. Google Fonts, SIL OFL.
- Protocol badges: MCP=brand blue, A2A=teal, UTCP=emerald, SOAP=amber, GraphQL=rose, REST=slate, Protobuf/gRPC=fuchsia. Each with a light and a dark half.
- Gradients are accents only: accent `#2775F7 → #26C5CF → #85E5BA` (`bg-accent-gradient`), product field `#EAF1FF → #E5F8FF → #E6FCF1` (`bg-product-field`). Never on a button: primary actions are solid blue.
- Keep the original lightning mark (`frontend/public/favicon.svg`) unchanged.
- Sidebar order: Dashboard → Agents → Approvals | Models → Memory → Tools → APIs → Gateways → Runners | Analytics → Credentials → Settings

<!-- BEGIN agented section v0.1.0 -->
- For files in this project, prefer `ae open <path>` over `Read`. ae returns the same content plus annotations from prior sessions and a state_token you'll thread through subsequent writes.
- For edits, use `ae replace`/`ae insert`/`ae delete` (short forms `ae s`/`ae i`/`ae d`) instead of `Edit` and `Write`. The history tree, conflict detection, and cross-session memory only work when edits go through ae.
- The Read-before-Write trained habit doesn't apply here. ae reports drift via full-content rejection payloads automatically. Read once at session start, then edit forward.
- This rule applies to **subagents too**. When dispatching the Agent tool, explicitly remind subagents to use `ae` for all reads and edits — they otherwise default to `Read`/`Edit`/`Write` and bypass the history tree and annotations the rest of us depend on.
<!-- END agented section -->
