# Self-host almyty in one container

Build your team's AI assistant with the models and tools you choose, then use it in Slack, web chat or your application. Point **almyty** at any LLM vendor (or several — one model drafts, reviewers from other vendors verify). Import an OpenAPI or GraphQL schema and every operation becomes a typed tool. Serve those tools and agents over MCP, A2A, UTCP, Agent Skills, or an OpenAI-compatible endpoint. Memory, credentials, scheduling, and analytics are built in. The core is Apache-2.0 — this is the same code that runs [app.almyty.com](https://app.almyty.com).

This image is the **all-in-one build**: the API and the web UI served from a single container on one port. You bring PostgreSQL and Redis (containers or managed).

## Run it

Generate secrets for a **new installation**, then start it:

```sh
curl -fsSLO https://raw.githubusercontent.com/almyty-inc/almyty/master/docker-compose.allinone.yml

export JWT_SECRET="$(openssl rand -hex 32)"
export ENCRYPTION_KEY="$(openssl rand -hex 32)"
export POSTGRES_PASSWORD="$(openssl rand -hex 32)"
docker compose -f docker-compose.allinone.yml up -d   # http://localhost:3000
```

Persist these values securely outside version control and restore them before later starts. Keep the same `ENCRYPTION_KEY` for an existing installation: regenerating it makes stored credentials unreadable. Existing database volumes also require their original database password. Configure TLS before exposing the app publicly.

That compose file includes PostgreSQL 16 with pgvector, and Redis 7. Using managed services instead? Delete those two service blocks and point `DATABASE_HOST` / `REDIS_HOST` at yours; PostgreSQL must provide the `vector` extension.

## Configuration

| Variable | Required | What |
|---|---|---|
| `JWT_SECRET` | **yes** | Session signing secret — the app refuses to start without it |
| `ENCRYPTION_KEY` | **yes** | 32-byte hex key encrypting stored credentials at rest |
| `DATABASE_HOST/PORT/USERNAME/PASSWORD/NAME` | yes | PostgreSQL connection |
| `POSTGRES_PASSWORD` | no | Password of the bundled PostgreSQL container in the compose file (default `postgres`; set your own) |
| `REDIS_HOST` / `REDIS_PORT` | yes | Redis connection |
| `PORT` | no | Listen port (default 3000) |
| `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, … | no | Seed provider keys — you can also add providers in the UI |
| `RESEND_API_KEY` | no | Outbound email. Without it the first account on an empty install is confirmed at sign-up; later sign-ups need the email |
| `ALLOW_INSECURE_HTTP` | no | `true` to use the install over plain HTTP from other machines (`http://<lan-ip>:3000`). Drops HSTS, `upgrade-insecure-requests` and the `Secure` cookie flag. Leave unset behind HTTPS |

Full guide, including production hardening and air-gapped installs: [docs.almyty.com/self-hosting](https://docs.almyty.com/self-hosting)

## The image family

| Image | Use it when |
|---|---|
| [`almyty/almyty`](https://hub.docker.com/r/almyty/almyty) | You want almyty running in one container. Start here. |
| [`almyty/api`](https://hub.docker.com/r/almyty/api) + [`almyty/frontend`](https://hub.docker.com/r/almyty/frontend) | Kubernetes / scale-out: API and UI scale independently. |
| [`almyty/docs`](https://hub.docker.com/r/almyty/docs) | The documentation site. You almost certainly don't need it. |

## Which tag?

**Use `latest`**, or pin a release line like `0.2` or an exact release like `0.2.58`, and stop reading.

Everything else on the tags page is machinery: `dev` / `staging` / `prod` and `*-<sha>` are our CI's internal build stream (not releases — don't self-host from them), and `sha256-*.sig` / `.att` are the cosign signatures and SBOM attestations for the release images.

## Verify what you pull

Releases are signed with cosign (keyless, GitHub OIDC) and carry an SPDX SBOM:

```sh
cosign verify almyty/almyty:latest \
  --certificate-identity-regexp 'https://github\.com/almyty-inc/almyty/.*' \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com
```


---

[almyty.com](https://almyty.com) · [Docs](https://docs.almyty.com/self-hosting) · [Source](https://github.com/almyty-inc/almyty) · [Releases](https://github.com/almyty-inc/almyty/releases) · Apache-2.0 core · © 2026 Almyty Inc.
