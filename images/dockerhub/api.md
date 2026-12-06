# almyty API server

Build your team's AI assistant with the models and tools you choose, then use it in Slack, web chat or your application. Point **almyty** at any LLM vendor (or several — one model drafts, reviewers from other vendors verify). Import an OpenAPI or GraphQL schema and every operation becomes a typed tool. Serve those tools and agents over MCP, A2A, UTCP, Agent Skills, or an OpenAI-compatible endpoint. Memory, credentials, scheduling, and analytics are built in. The core is Apache-2.0 — this is the same code that runs [app.almyty.com](https://app.almyty.com).

This image is the **API server alone**, for deployments where the API and UI scale independently — pair it with [`almyty/frontend`](https://hub.docker.com/r/almyty/frontend). Just want almyty running? Use the all-in-one [`almyty/almyty`](https://hub.docker.com/r/almyty/almyty) instead.

Needs PostgreSQL with the `vector` extension and Redis, plus two required secrets (`JWT_SECRET`, `ENCRYPTION_KEY` — it refuses to start without them). Kubernetes deployment walkthrough, env reference, and migration notes: [docs.almyty.com/self-hosting](https://docs.almyty.com/self-hosting). The server applies pending migrations when it starts (`DB_MIGRATIONS_RUN` defaults to `true`). With several replicas, set `DB_MIGRATIONS_RUN=false` and run migrations once as a job before rolling out a new version, so replicas do not race each other.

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
cosign verify almyty/api:latest \
  --certificate-identity-regexp 'https://github\.com/almyty-inc/almyty/.*' \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com
```


---

[almyty.com](https://almyty.com) · [Docs](https://docs.almyty.com/self-hosting) · [Source](https://github.com/almyty-inc/almyty) · [Releases](https://github.com/almyty-inc/almyty/releases) · Apache-2.0 core · © 2026 Almyty Inc.
