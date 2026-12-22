# Models layer

The models layer decides which model answers a call, what it costs, and where it runs. It has three parts:

| Module | Path | Owns |
|--------|------|------|
| Catalog | `backend/src/modules/model-catalog/` | Model cards, the router, the automatic price feed |
| Registry | `backend/src/modules/model-registry/` | Weights and manifests (`s3://`, `file://`, `hf://`) |
| Deployments | `backend/src/modules/model-deployments/` | Models on the customer's own cloud account: provider adapters, the reconcile loop, budgets |

Design and provider deltas: `docs/design/models-layer.md`. Registry details: `docs/model-registry.md`.

## Support is data, not a list

There is one concept a person deals with: a **provider connection**, an `llm_providers` row with a name, a key (a Credential row it manages, named like the connection; renaming either renames both) and the models it offers. You connect a provider (a vendor API key, your own OpenAI-compatible server, Ollama Cloud or an Ollama you run, or a cloud account) as often as you like; every model a connection's key reaches appears on its own, everywhere a model is chosen. Nothing is added per model.

There is no code list of supported models. A model is usable when its card exists in the org's catalog and:

1. it has a way to be called (a stored LLM provider row, or an endpoint URL from a model running on the customer's cloud account),
2. its status is `active`,
3. it is **checked**, and
4. its connection **offers** it (below).

### Which models a connection offers

`llm_providers.allowNewModels` (default `true`), `hiddenModels` and `allowedModels` (`llm-providers/allowed-models.ts`, the one reader). Switch on: every model except `hiddenModels`, and a model listed later is offered. Switch off: only `allowedModels` (at least one), and a model listed later is not offered until added. Both lists are stored, so flipping loses nothing. The rule is applied in five places: the catalog stamps `allowed` on each card it returns (`ModelCatalogService.markAllowed`, so `isSelectable()`, `GET /models`, `?selectable=true` and the MCP tools agree); the router removes a card its connection hides before ranking (a pin or fallback entry for that id then finds the copy another connection offers) and rejects it with the reason; a role naming a hidden card is refused (`providerForModelId`); the default model a call falls back to is picked from the offered ones; and the call itself (`LlmChatRunnerHelper.callWithRetries`, and the streaming path) throws `MODEL_NOT_ALLOWED` before anything is sent.

### Model change notices

A sync that creates cards (not the first import of a connection) or retires usable ones, a key check that takes a connection's models away, and a `MODEL_NOT_FOUND` on a call are reported to `ModelChangeNoticesService` (`model-catalog/notices`, injected as `MODEL_CHANGE_LISTENER`). Each change becomes `model_change_events` rows: a model is new once per connection, and unavailable at most once a day per connection and model, serialized per connection with an advisory lock. Recipients are the connection's owner and the org's owners and admins (the owner alone for a private connection), plus the owners of agents that name a lost model (`collectModelReferences` and pinned `agent_roles`), one message each. In-app (`models.new`, `models.unavailable`, `inAppLocked`) always; email at once for a lost model an agent uses, otherwise in the daily digest, each following the person's email preference. The digest job runs hourly (`MODEL_CHANGE_DIGEST_CRON`) and sends to each person whose local time (`users.timezone`, UTC when unset) is 08:00, claiming them with a conditional update of `users.modelDigestSentAt` so two instances never both send. A model a connection does not offer (switch off) is still announced, with `offered: false` on its row and a "not allowed on" line. Removing a connection announces its agent-used models as gone (`connectionRemoved`). Unticking a model an agent uses is refused with `MODEL_IN_USE` (`LlmProvidersService.assertNoAgentLosesModel`, reading `ModelUsageService`); a connection may offer no model at all (paused). The agent's banner reads `GET /models/agents/:agentId/issues`, worked out from the cards as they are.

### Readiness

A provider's models become usable when the **provider's key check** passes, all of them at once. The check is one real, short chat call with that key (`LlmProvidersService.performHealthCheck`); the list the models came from is the vendor's own statement that it serves them. There is no per-model step.

- **Passed.** Every card of the provider still waiting on the check is marked checked (`validationStatus: passed`, `metadata.checkedBy: provider_check`, one `model_validated` audit row with `source: provider_check` and the count). Models synced from a provider whose last check passed arrive checked (`readiness.ts`, `providerChecked`: the provider is `active`, `isHealthy`, and `lastHealthCheckAt` is set; `isHealthy` alone defaults to true, so it cannot tell "never checked" from "passed").
- **Key rejected.** A 401/403, or the vendor's words for one, sends the provider's checked cards back to waiting with the reason, so nothing served by a key the vendor refuses is offered. The next passing check restores them. Any other failure (outage, timeout) changes nothing: the router already skips an unhealthy provider, and a blip must not empty every model list.
- **No credits.** A key check or a real call the vendor refuses for payment (402, OpenAI's `insufficient_quota`, Anthropic's "credit balance is too low"; a per-minute rate limit does not count) does the same with the reason in plain words, "The provider's account has no credits." (`metadata.unavailableReason: no_credits`), and marks the provider unhealthy with that error (`ModelRouterService.markProviderOutOfCredits`, called from the chat runner; `applyProviderCheck` with `outOfCredits` from the key check). The call is not retried. An answer check whose every reviewer failed for it says so on the run: "the checker could not give a verdict: its provider's account has no credits". The next passing check restores the models.
- **Model gone.** A real call the vendor answers `MODEL_NOT_FOUND` (retired, never offered to this key, or outside the key's plan: "not available in your subscription tier", also on a 403) marks that one card `failed` / `error` with the vendor's message (`ModelRouterService.markModelNotFound`, called from the chat runner), so no list offers it again. A key check does not revive it; a passing check of that model does. A model the provider stops listing goes `inactive` on the next sync (below).
- **The check's own model is gone.** A key check the vendor answers with `MODEL_NOT_FOUND` says nothing about the key, so the check tries another model the vendor lists (`DefaultModelResolver.alternative`, two more at most) and passes on the first that answers; the refused model's card is marked `failed`. A working key whose configured model is outside its plan still makes every other model it lists usable.
- **Endpoint with no provider row.** Checked by its own call, `POST /models/:id/validate`. A model started on the customer's cloud is checked this way by itself when it reaches ready (below).
- **Cards the check never saw.** A card still waiting under a provider whose check passed (imported before this rule, or by a sync that ran while the provider read as unchecked) is marked the same way, with no vendor call, at boot, before each sweep, and whenever `GET /models` would show one (`ModelCatalogService.reconcileReadiness`). The provider API sends the rule itself as `keyChecked`, which is what a connection's page shows as "Key works": the connection and its model rows read one rule. It also sends `modelCounts: { listed, usable }` (`LlmProvidersService.attachModelCounts`); a connection whose key works but lists models of which none can be used says "No usable models" instead of "Key works".
- **Default choices.** A new reviewer, and the chat page, start on a model that can be used now (`firstUsableModel` in the model picker), never on the first connection in the list.

`Model.isSelectable()` is the only definition of "usable" (active, callable, `validationStatus: passed`). The router, `GET /models?selectable=true`, the MCP tools and the CLI all read it.

### Connect

`POST /llm-providers/connect { type, name?, configuration?, credentialId?, visibility?, teamId?, allowNewModels?, hiddenModels?, allowedModels? }` does the whole thing in one request: saves the provider (the name defaults to the provider's own; visibility to org-wide), runs the key check, lists the models and answers `{ provider, models, check }`. A check that fails leaves nothing behind (the provider and the key row it made are removed, the removal audited) and answers 400 with `error: KEY_REJECTED | CHECK_FAILED | INVALID_CONFIGURATION`, one plain sentence in `message` ("OpenAI rejected this key."), the vendor's own words in `detail` and where to get a key in `keyUrl`. There is no model field: the models come from the provider. The key lives in `credentials` like every other secret.

### Starter model

A new organization has no provider, so nothing runs until someone fetches a key from a vendor. The starter connection closes that gap: an `llm_providers` row with `starter: true`, backed by almyty's own key, with a lifetime allowance per organization. It is a provider connection like any other, so its model appears on the Models page and in every picker, passes `Model.isSelectable()` once its key check passes, and a routed call on it carries `routing` attribution.

Configuration, all server env, read at call time (`llm-providers/starter-model.config.ts`):

| Variable | Default | |
|----------|---------|--|
| `STARTER_MODEL_API_KEY` | unset | The key. Unset: the feature is off (self-host), and existing starter rows go inactive at boot and are left out of the provider list. |
| `STARTER_MODEL_PROVIDER` | `anthropic` | Any `LlmProviderType`; resolved through the same profiles and dispatch as every connection. An unknown type turns the feature off. |
| `STARTER_MODEL` | `claude-haiku-5-5` | The one model the connection offers (`allowNewModels: false`, `allowedModels: [model]`; the catalog sync imports only that card). |
| `STARTER_MODEL_CONFIG` | `{}` | Other connection fields as JSON (an `apiUrl`, a region), as the connect form takes them. `apiKey` in it is dropped. |
| `STARTER_ALLOWANCE_USD` | `1.00` | What one organization may spend on it, ever. |
| `STARTER_RATE_LIMIT_PER_MINUTE` | `20` | Calls per organization per minute (`CompatRateLimiter`, Redis with a per-pod fallback). `0` turns the limit off. |

A change of provider or model moves every starter row to it at boot (`StarterModelService.reconcile`); the next sync lists the new model and retires the old card. There is no instance-settings surface to change it at runtime: there is no platform-admin role in this codebase.

**Default model.** Claude Haiku 5.5 costs $0.10 in / $0.50 out per million tokens (seeded in `llm-models.helper.ts`; the feed overrides it). Mistral Small costs $0.10 / $0.30. Agent calls are mostly input (tool schemas, history), so the two cost about the same per run, and Haiku 5.5 calls tools more reliably. At these prices $1.00 is several hundred short agent runs. A model with no known price costs nothing against the allowance, so only configure a priced model.

**Who gets it.** `StarterModelService.ensureFor` makes the row for an organization that has no provider row at all and whose owner has a verified email (`users.verifiedAt` or `isVerified`). `GET /llm-providers` and the on-load catalog sync (`CatalogWarmupService.warmOnLoad`) call it, so the Models page and the builder have it on first load; the warm-up then checks the key and lists the model like any new connection. A partial unique index keeps it to one row per organization. The row has no credential: `LlmProvider.getDecryptedApiKey()` returns the env key for a starter row, so the key is never stored, never masked-and-returned, never exported and never listed under Credentials. The row cannot be changed or removed (`STARTER_READ_ONLY`).

**Every call** (`LlmChatRunnerHelper.callWithRetries`, and the streaming path) runs `StarterModelService.assertUsable` first: the feature is on (403 `STARTER_NOT_ALLOWED`), the owner is verified (403 `STARTER_NOT_ALLOWED`), the allowance is not spent (402 `STARTER_ALLOWANCE_USED`: "Your free starter allowance of $1.00 is used up. Connect your own model provider on the Models page to keep going: <url>/models"), and the organization is under its rate (429 `STARTER_RATE_LIMITED`). Chat checks it before the health gate, so the person reads why rather than "not healthy". A routed call walks past a refused starter candidate to the next one, so an organization with its own connection keeps working.

**Spend.** After each answer the call's USD price is added to `organizations.starterSpentUsd` with one atomic `UPDATE ... RETURNING`. The column is not mapped on the `Organization` entity: only `StarterModelService` reads and writes it, with its own SQL, so no save writes it back. The call that crosses the allowance takes the starter's model out of the lists the way an account with no credits does (`ModelRouterService.markProviderOutOfCredits`, with the message above), so pickers stop offering it and agents that use it get the model-unavailable notice. The API view of the row carries `starterAllowance: { allowanceUsd, spentUsd, remainingUsd, exhausted }`, which the Models page and the connection's page show.

**New agents** start on the starter model while it is the organization's only connection and has allowance left (`starterDefault` in `frontend/src/lib/starter-model.ts`, applied once by the builder). The guide's "Connect a provider" step counts it, since it is an active, healthy provider. `first_run_succeeded` carries `starter_model: true` when the run's agent uses it.

## Provider profiles and protocols

**Status: BUILT** (2026-09-10). Layer 2 of `docs/design/layers.md`.

A vendor is a row, not code. Adding one used to mean editing eight files
across two languages: an enum member, a base URL case, an auth case, two
dispatch lists, a model-list case, a price-feed row, a usage-capability
row and five catalog maps. That is why the provider list grew by whoever
was cheapest to wire rather than by who mattered, and why the question of
which vendors we carry kept being reopened.

A profile carries the base URL, auth, the path, the listing shape, the
pricing source, the capabilities, the key and docs URLs, and the date the
surface was last checked against the vendor's own documentation.

### Protocols

There is no single generic path with exceptions. There are several real
wire protocols, each spoken by many vendors, and each is **one
implementation that many vendors share**: implement it once, and every
vendor speaking it becomes a row.

| Protocol | Notes |
|----------|-------|
| `chat_completions` | OpenAI Chat Completions |
| `responses` | OpenAI Responses; Perplexity is this shape |
| `anthropic_messages` | Not Anthropic-only: Baseten, Z.ai and Moonshot expose it |
| `gemini_generate_content` | Google direct and Vertex |
| `bedrock_converse` | |
| `cohere_v2` | |
| `dashscope_native` | Qwen; its OpenAI mode hides DashScope features |
| `embeddings` | |
| `rerank` | |

"Closed" means adding one is a deliberate code change with an
implementation, a test and documentation. It is not a frozen list: vendor
natives keep appearing and several expose capabilities their
OpenAI-compatible mode hides, which is why they earn a protocol rather
than a quirk field.

**Auth is a separate, orthogonal enum**: `bearer`, `x_api_key`, `sigv4`,
`service_account`, `azure_key`, `custom_headers`. Vertex minting a
one-hour token per call is auth, not a different wire shape.

A profile holds a map of protocols with one preferred, so a vendor
speaking two is two entries rather than a quirk override. Cohere serving
chat on the compatibility base while its listing stays native is two
protocol entries with different bases.

### Quirks are fields

Writer's chat path is `/chat`, not `/chat/completions`. Spark serves each
model generation on its own base and the current two share the model id
`spark-x`, so the generation is required. Ark is a different product
inside and outside mainland China, so the edition is chosen. A base that
embeds an account's own region, resource name or endpoint id is a
template filled from the configuration.

None of those is a reason to exclude a vendor.

More quirks that are fields on the row rather than code:

- `fields`: what connecting the vendor asks for besides the key. This is
  the one mechanism for such values, for every vendor: the connect form
  and the provider's page render them as given (`GET
  /llm-providers/provider-types` serves them, `connectFields`), and saving
  checks them (`connectFieldErrors`, on create, update and connect).
  Bedrock's region, Azure's resource and model name, RunPod's endpoint and
  Vertex AI's project are fields like Infomaniak's AI product id
  (`infomaniak.productId`), Exoscale's shared on-demand host or dedicated
  deployment (`exoscale.kind` / `exoscale.deploymentId` /
  `exoscale.zone`, through `bases` / `basesField`) and Privatemode's proxy
  address (`apiUrl`). Azure OpenAI and Vertex AI build their addresses in
  code of their own and have no row, so their fields sit beside the rows
  in the same shape. A field says, in plain words, what to add when it is
  missing (`missingMessage`) and what it must look like (`pattern`,
  `invalidMessage`). A value that goes into a base address is checked
  again when the address is built: Exoscale's deployment id and zone
  (`^[a-z0-9-]+$`), Infomaniak's product id (`^\d+$`), and any other
  filled value (letters, digits, `_`, `-` and inner dots, never `/`, `@`,
  `:`, `?` or `#`). So nobody, including a member using a shared key, can
  point the key at a host the vendor does not own through a field.
- `inlineImagesOnly`: the vendor refuses an image given as a link for
  every model it serves (Hetzner documents that its API rejects images
  from external URLs with a 400, for all endpoints). A linked image is said
  in text instead of being sent and refused.
- `unknownModelStatus: 401`: the vendor answers a model it does not serve
  with a 401, like a refused key (Hetzner). On such a 401 the runner asks
  for the model list once: a key that still lists models, without this
  one, refused the model, which becomes `MODEL_NOT_FOUND`.
- `quotaExhausted`: the vendor's own words for "the account's quota is
  used up", consulted for that vendor only. Hetzner answers a 429
  "token limit exceeded" once the project's monthly token limit is used,
  and "rate limit exceeded" for a per-minute limit that clears on its own;
  only the first takes its models out as out of credits. The same words
  from another vendor are a rate limit.
- `prices`: the vendor's own price list (see Pricing).
- An `embeddings` binding with a `defaultModel` lets memory use the
  vendor for embeddings with nobody choosing a model (Hetzner's
  `BAAI/bge-m3`, 1024 dimensions), after OpenAI and Mistral and before
  Ollama.

### Privatemode and its proxy

Privatemode runs open models on confidential-computing hardware. By
default almyty calls its proxyless API
(`https://proxyless-api.privatemode.ai/v1`) with the key as a bearer
token: prompts are processed in encrypted memory, but almyty doesn't
check that Privatemode's servers are the confidential ones. If you need
that check, run Privatemode's proxy next to almyty and set its address as
the provider's proxy address. The proxy checks the servers and encrypts
prompts before they leave your network. It passes almyty's key through to
Privatemode, so the key lives only in almyty's credentials store and the
proxy needs none of its own:

```yaml
# docker-compose.yml, next to the backend
privatemode-proxy:
  image: ghcr.io/edgelesssys/privatemode/privatemode-proxy:latest   # pin a digest in production
  expose: ["8080"]
```

On Kubernetes the same container runs as a sidecar in the backend pod
(address `http://localhost:8080/v1`) or as its own Service
(`http://privatemode-proxy:8080/v1`). Either address is private, so it
has to be allowed. Add the proxy's host to the organization's egress
allowlist first (`settings.egressAllowlist` on the organization, e.g.
`privatemode-proxy`): that opens this one host and nothing else.
`LLM_ALLOW_PRIVATE_URLS=true` on the backend also works, but it opens
every private address a customer types in, for every provider with an
address of its own. Neither ever opens the cloud metadata service
(`169.254.169.254`, `fd00:ec2::254`, `metadata.google.internal`,
`100.100.100.200` and the like), by name or by the address a name
resolves to.

### Inbound, and native first

The same protocol implementation serves inbound clients and calls outbound
vendors; writing it twice is the duplication that caused most of a week's
bugs. Inbound protocols are translators at the edge, never branches
through the core.

`anthropic_messages` inbound is what lets an Anthropic SDK client reach an
almyty agent with a base URL change, carrying thinking blocks and real tool
use instead of flattening them. Claude Code is **not** one of those clients:
it always declares tools, and this endpoint refuses client-declared tools for
the reason set out below.

Point one at `POST /v1/messages`:

```bash
curl https://api.almyty.com/v1/messages \
  -H "x-api-key: $ALMYTY_API_KEY" \
  -H "content-type: application/json" \
  -d '{"model":"agent:my-agent","max_tokens":1024,
       "messages":[{"role":"user","content":"hello"}]}'
```

`model` names the agent, as `agent:<id>` or its name. The key goes in
`x-api-key`, the way an Anthropic client already sends it, or as a bearer
token if you have one already. A tool result arrives as a user message of
`tool_result` blocks and stays a tool turn rather than being flattened
into text, which is the difference between a client's tool loop working
and stopping without an error.

The conversation, the `system` prompt, `temperature` and `max_tokens` all
reach the run. `/v1/messages` is stateless, so the `messages` array is the
conversation and a client resends it whole every turn; it is rendered into
the agent's input as a labelled transcript, because an agent prompt binds one
string and anything left beside it reaches no model. `system` is folded into
the same transcript, ahead of the turns. `temperature` and `max_tokens` are
applied to the run's `llm_call` nodes and to `modelConfig` for the length of
the request; nothing is written back to the stored agent.

Three things worth knowing before a client finds them at run time.

**Client-declared tools are refused.** An almyty agent runs its own
tools: a `tool_call` node executes inside the run and the answer comes
back finished, so there is no turn at which a tool could be handed to you
to run. A request carrying `tools` gets a 400 saying so. Accepting them
and answering normally would leave a client whose tools never fire and
nothing to debug. Give the agent the tools instead. This is the reason
Claude Code, which always sends tools, does not work against this
endpoint yet — the loop would have to run on our side and be reported
back, which is not built.

**Streaming follows the agent's shape.** `"stream": true` answers with
Anthropic's event stream. The answer streams token by token when it is one
model call's text (a workflow `llm_call` feeding the output node unchanged, or
an autonomous agent's answer step) and arrives in one piece at the end
otherwise. `/v1/messages` and `/v1/chat/completions` run agents through the
same invocation path (`CompatAgentInvoker`), so this, autonomous agents, key
scoping and budgets behave identically on both; see the Anthropic- and
OpenAI-compatible API reference pages.

**Usage is split only where it was measured.** A workflow run records the
input/output split each provider reported, and `usage` carries it. An
autonomous run records one total, so `input_tokens` and `output_tokens` are 0
there. The `x-almyty-usage-split` header (`measured`, `unavailable`,
`in-stream`) says which case a response is.

Compatibility shims are a fallback, not the default: Anthropic's
OpenAI-compatible endpoint drops thinking blocks, Gemini's shim loses
safety settings and grounding, Vertex's loses context caching. Routing
everything through chat completions would make every model worse than
calling it directly.

Native-first is a **default and a tie-break, not an invariant**. Once
routing filters on `(model, protocol)` pairs, a requirement asking for a
capability the native path lacks must be able to select a compat path.
The invariant is narrower: when two paths both satisfy a requirement,
prefer native, and record any downgrade in the route trace with the
capabilities dropped. Silence is forbidden, not the downgrade.

### The OpenAI-compatible route

`POST /v1/chat/completions` and `GET /v1/models` follow the same three rules:
the whole `messages` array reaches the run as a transcript, `temperature` and
`max_tokens` are honoured per request, and the token split is disclosed rather
than invented — `total_tokens` is measured, `prompt_tokens` and
`completion_tokens` are 0, and the same `x-almyty-usage-split` header says so.

What it cannot honour, it refuses with a 400 naming the field in
`error.param`: `tools`, `tool_choice`, `functions`, `function_call`, a
`response_format` other than `text`, `n` other than 1, `top_p` other than 1,
non-zero `frequency_penalty` or `presence_penalty`, `stop`, `seed`,
`logprobs` and `top_logprobs`. The defaults a client library sends unasked
(`n: 1`, `top_p: 1`, zero penalties) pass. `stream_options.include_usage` is
honoured: the final chunk before `[DONE]` carries `usage` with an empty
`choices` array.

A stream that fails after the headers are flushed ends with an SSE frame
carrying an `error` object, which is what the real API sends and what both
SDKs raise on, rather than `finish_reason: "error"` — not one of the five
OpenAI values, so a consumer switching on it reads a truncated answer as a
finished one. A non-streaming run that does not complete is a 502 carrying an
error object, for the same reason.

### Capabilities are protocol-scoped

"Z.ai supports extended thinking" is meaningless alone: true on its
`anthropic_messages` path, false on its `chat_completions` path. So
capabilities live per protocol and routing filters on `(model, protocol)`
pairs rather than on models.

### A generic provider per protocol

Every implemented protocol gets the same escape hatch the OpenAI path
already had: a base URL, auth and a model id for a vendor we have never
heard of, an internal endpoint, or a self-hosted server. No per-protocol
work; if the protocol is implemented, its generic provider is free. Those
take a user-supplied URL, so they pass through the L1 egress allowlist,
and a custom endpoint has no listing and no known capabilities, so the
user declares what it supports and validation is a real call.

## Cards

`GET/POST /models`, `GET/PATCH/DELETE /models/:id`. A card carries:

- `providerId` or `endpointRef.url`, plus `vendorModelId` (the id sent on the wire)
- `capabilities` (tools, vision, pdfInput, reasoning, embedding, structuredOutput), `contextLength`
- `privacyTier` (`local` < `private_cloud` < `public`), `region`
- `pricing` + `pricingSource`, optional `pricingOverride` (wins when set)
- `validationStatus`, `lastValidatedAt`, `lastValidationError`, `measuredLatencyMs`

Ways a card comes to exist:

- **Automatically, from the provider.** Connecting a provider, changing its configuration, every passing key check (`POST /llm-providers/:id/test`, and the check that runs a second after a plain create or update) and a sweep every six hours (`MODEL_CATALOG_SYNC_CRON`, `CatalogSyncProcessor`) import what the provider currently lists. Listing costs nothing at the vendor, which is why the sweep runs by default while the chat-call health re-check (`PROVIDER_HEALTH_RECHECK_CRON`) stays opt-in; a sweep whose listing the vendor refuses for the key counts as a rejected key (see Readiness). Cards already present are left alone. A card whose vendor id has vanished from the list goes `inactive` with `metadata.retiredAt` and `metadata.retiredReason: "not listed by provider"`; it is never deleted, because runs and audit rows reference card ids, and it comes back on its own when the provider lists it again. An empty list (the vendor could not be asked) retires nothing. Deleting a provider retires its cards the same way (`retiredReason: "provider deleted"`); the card's `providerId` is nulled by the database, so it is no longer callable.
- **The key check's own model.** The key check calls the provider's resolved model. Passing also records that model's latency on its card, creating the card when the catalog has none, which is how a provider that serves no list (Vertex AI) still gets its configured model. A `MODEL_NOT_FOUND` failure marks that card `failed`. The audit row carries `source: health_check`.
- **Never-synced providers, at boot and before each sweep.** Every active provider whose `modelsSyncedAt` is still null (it has never imported a list) gets its key checked and its list imported, so its models are usable without anyone connecting it again (`CatalogWarmupService`). The job runs in the queue worker, so it never holds up startup; it has a stable job id, and a Postgres session advisory lock lets one instance do the work while the others return. Vendors are worked a few at a time, one provider of a vendor after another. A refused key leaves the models unusable (see Readiness); an outage changes nothing, and the provider is tried again before the next sweep. Off under `NODE_ENV=test` and `MODEL_CATALOG_BACKFILL=off`, which also switches the sweep off.
- **On an empty list.** When `GET /models` (what the Models page and the model picker read) has no usable model to show and the org has providers, it runs the same check and sync for those providers and waits a few seconds for it before answering. Each provider is checked this way at most once every ten minutes, across every instance (a Redis claim shared with the boot sync).
- `POST /models/sync { providerId }` runs the same import for one provider by hand; `POST /models/sync` with no body runs it for every active provider of the org and returns a per-provider summary (`created`, `skipped`, `retired`, `reinstated`, `error`).
- `POST /models` against a stored provider (admin picks the vendor id), for an id the vendor serves but does not list. It is checked when its provider is.
- **A server you run.** Any OpenAI-compatible server (vLLM, Ollama, TGI, llama.cpp, LiteLLM) is a `custom` provider, connected like any other (`POST /llm-providers/connect { type: "custom", configuration: { apiUrl, apiKey? } }`); what `GET <base>/models` lists becomes its models.
- **A model on your cloud account.** `POST /model-deployments` creates the card at once (`status: deploying`, not selectable) and links it, unless `modelId` names an existing card; optional `name` and `vendorModelId` label it. When the endpoint reaches `ready` the reconcile processor fills `endpointRef.url` and `deploymentId`, sets the card `active`, and writes its provider row. The tick that moves the deployment into `ready` (claimed with a compare-and-set, so once however many ticks see it) then checks it with one short real call itself, audited with `source: hosted_model_ready`, unless the card has already passed; a pass makes it selectable without anyone pressing anything, and a failure is recorded on the card without affecting the reconcile.

Every register, validate, price change and route is an audit row (`model_registered`, `model_validated`, `model_price_updated`, `model_routed`).

## Pricing

Automatic. The daily job (`MODEL_PRICE_FEED_CRON`, default 04:00) loads the LiteLLM cost map and cross-checks OpenRouter; a disagreement above 25% is kept on the card in `metadata.pricingDisagreement`. Cards are priced at registration from the cached feed and refreshed by the job; a replica that boots with an empty or day-old cache refreshes at once, and a sync that creates cards the feed cannot price refreshes a stale feed and prices the org's cards in the background (`PriceFeedService.ensureFresh`). A card with no price reads "Price unknown", never $0; only an Ollama server you run is priced free (`native`). Ollama Cloud is in neither feed and bills per token at its own published rates, which a plan's usage credits are spent at too; its models are priced from that list (`OLLAMA_CLOUD_PRICES` in `provider-profile.ts`, `vendor_list`, USD, standard rate: off-peak and cached-input rates are not modelled), and a model the list does not name stays unpriced. Context length comes from the feed with the price and is left blank when unknown. So do the inputs a model takes besides text: `vision` from LiteLLM's `supports_vision` or an OpenRouter `image` input modality, `pdfInput` from `supports_pdf_input` or a `file` modality. The feed only ever sets these to true, and only on a card that has no value of its own, so an operator's setting stands; they decide whether a file someone sent reaches the model as an image or a document or as text (see `docs/channels.md`, files people send). `pricingSource` says where a number came from: `feed:litellm`, `feed:openrouter`, `native` (provider-reported), `adapter` (a deployment's cost snapshot), `manual` (an override), `vendor_list` (the vendor's own published list, below), or `unpriced`. The hand-maintained table in `llm-models.helper.ts` is an offline seed only.

### A vendor's own price list

A vendor neither feed carries, and that publishes per-token prices, has them on its provider profile (`prices`: the currency it bills in, the source URL, the date checked, and a price per model id as its `/models` lists it). The feed's lookup falls back to that list, and a card priced from it says `vendor_list` ("Provider's price list"). A model id matches its list entry case-insensitively, then without a `-cloud` suffix or `:cloud` tag, then by name alone (no namespace, no `:tag`, so `deepseek-v4.1-flash:1214` is `deepseek-v4.1-flash`) when that name picks exactly one entry (`listedPrice`). Hetzner (EUR), Infomaniak (CHF) and Privatemode (EUR) are priced this way; Exoscale is not, because a dedicated deployment is billed per GPU-hour and its per-token on-demand prices are still marked tentative. A model the list does not name stays unpriced rather than borrowing another vendor's number. Cached-input prices are not modelled.

Such a list is checked by hand, so it can go out of date. Its `checked` date says when it was last compared with the vendor's page. Once that is more than 60 days ago (`PRICE_LIST_STALE_DAYS`) the prices are still used, and the list is said to be old: the provider's page shows "Prices are from <vendor>'s own price list, checked <date>" above its models (`priceListChecked` on `GET /llm-providers/provider-types`), and the backend logs a warning once per vendor per process. To clear it, compare the list with the vendor's page, update the prices and the `checked` date in `provider-profile.ts`.

A row with no price list of its own (Straitly, Upstage, Writer, Qianfan, Volcengine, Spark) falls back to the cross-vendor table in `llm-models.helper.ts` when no feed prices a model. Exoscale, like the other hosts that serve open models at their own rates, never borrows another vendor's number.

### Currencies
Nothing converts between currencies. A price stays in the currency the vendor bills in, and so does what a call costs (`common/money.ts`).

**Where a cost lives.** A cost is a map of whole units per currency (`{ "USD": 0.4, "EUR": 1.24 }`), and USD is one entry in it like any other. A call answers with its `charge` (amount and currency) and the same as a map, `costs`. Every step, node result, role line and sub-agent result carries its `costs`, and every total adds the maps currency by currency on the same path it always added the dollar figure: the step's commit (behind the same optimistic fence, so a step processed twice counts once), the durable run log (`step_committed` carries `costs`, so a replay rebuilds it), a workflow's node results (an approval resume replays them), a sub-agent's or strategy child's result folded into its parent. `agent_runs`, `agent_executions`, `conversations`, `llm_providers` and `hosted_model_calls` each have a `costs` column; the older `totalCost` stays, as the USD entry, for existing reads (it is cents of USD on conversations and providers, dollars elsewhere; `costs` is whole units everywhere). A message keeps its call's full price in `charge`.

**Sums.** Every SQL sum over spend is built by `common/cost-sql.ts` and sums one currency at a time. The Cost, Chargeback, LLM and overview analytics, an agent's run numbers and the provider usage reconciliation show each currency in its own ("$1.20 + €0.40"), never one number; the reconciliation compares an estimate with the vendor's report only in the same currency. The spend forecast is USD only.

**The organization's currency.** Settings > Organization > Currency (`settings.currency`, USD unless set). A spending limit that names no currency of its own is in it: the run cost cap (`maxCostCents`, the organization's `maxCostPerRun`), a workflow's `budgetLimit`, a collaboration's `maxTotalCost`, a budget policy's `ceilingPerRun`, a channel's daily and monthly visitor caps.

**Spending limits name their currency, and fail closed.** Each is held against spend in its own currency only. A run uses only models priced in a currency it has a limit for: the run's cost cap is in the organization's currency, and an agent (or the organization) adds a cap in another currency under Run limits > Spending caps in other currencies (`maxCostCentsByCurrency`). A model priced in any other currency is refused before it is called, with a sentence naming the limit to add ("GLM-5.3 is priced in EUR, and this agent's spending limit is in USD only. Add a EUR spending limit to the agent's run limits to use it."), and routing leaves it out of the plan. A channel with visitor spending caps answers only with models priced in a currency it has a cap for (`spendCapsByCurrency` for the others). A model with no known price is let through, as it always was: it adds nothing to any total. A child run (a sub-agent, an explorer, a teammate) may spend only what is left of its parent's cap, and only in its parent's currencies. Spend that still lands in a currency a limit does not name trips that limit. The operator's ceiling is `RUN_LIMIT_MAX_COST_CENTS`, or `RUN_LIMIT_MAX_COST_CENTS_<CODE>` for one currency: a ceiling on each currency's own limit, never a rate between them.

**Asked on connect.** Connecting a provider whose models are priced in a currency the organization has no default per-run limit for asks for one on the connect page, prefilled 1.00 and editable, and saves it to the organization's agent defaults (`agentDefaults.maxCostPerRunByCurrency`, whole units). Every agent can use those models right away, capped at that amount per run. Settings > Agent defaults > Max cost per run in other currencies edits the same values later. Skipping leaves the models refused until a limit exists.

**No backfill.** A row written before it had a `costs` map is read as its `totalCost` in USD, and a conversation's or provider's map starts from its `totalCost` the first time it grows.

**Budgets** (`spend_budgets.currency`, USD unless set) count spend in their own currency only; spend in another neither fills nor trips them. A hosted model deployment's budget must be in USD, the currency the hosting vendors bill in; one in another currency cannot hold that spend and scales the deployment to zero.

**Routing.** `cheapest` ranks models priced in the organization's currency first by price, then each other currency's models by their own price, then unpriced ones; the rationale names the currency ("0.31 EUR/M blended"). A price ceiling in a routing policy (`maxBlendedPricePerMTok`, `budgetHeadroomCents`) is in the organization's currency and leaves out models priced in another.

**Run traces.** A step priced in another currency than USD reads as opaque in a route trace, never as a known $0 (docs/design/layers.md).

## Routing

An `llm_call` node (or any chat request) may carry a `routing` policy instead of a `providerId`:

```json
{
  "routing": {
    "objective": "cheapest",
    "privacyTier": "private_cloud",
    "regions": ["eu-central"],
    "capabilities": { "tools": true },
    "fallbackChain": ["<card id or vendor model id>", "..."],
    "pinnedModel": "<card id or vendor model id>",
    "budgetHeadroomCents": 500
  }
}
```

Selection is pure (`routing/model-router.ts`): filter by selectability, tier ceiling, region, capabilities and budget headroom, then order by objective (`cheapest` by blended feed price, `fastest` by measured p50, `pinned`, or an explicit `fallbackChain`). The chat runner walks the chain: a candidate that fails for a reason that is not the request's fault (retired model, quota, outage, auth on that provider) is skipped; a request-shaped failure (400, 413, 422) or a caller abort stops the walk.

**Organization default.** An `llm_call` node that names neither a `providerId` nor a `routing` policy uses the organization's default policy, `settings.defaultRouting`, when one is set. It has the same shape as the node policy and is read and written through the organization endpoints (`GET /organizations/:id`, `PATCH /organizations/:id { settings: { defaultRouting } }`; `null` clears it, other `settings` keys are left as they are). The PATCH validates the policy: `objective` is one of `cheapest | fastest | pinned`, `privacyTier` one of `local | private_cloud | public`, `regions` and `fallbackChain` are string arrays, `capabilities` an object of booleans, `pinnedModel` a string, `budgetHeadroomCents` a non-negative integer or `null`. A policy on the node always wins over the default. The executor caches the default for 30 seconds per organization, so a change applies to the next run, not the one in flight. A node with neither, in an organization without a default, fails with a message that says so.

**Latency learning.** `fastest` ranks by `measuredLatencyMs.p50`, which real traffic keeps current: after every routed answer the router folds the response time into the answering card (p50 as an exponential moving average with weight 0.2 for the new sample; p95 jumps to a slower sample at once and decays toward faster ones by a tenth per sample). The estimate lives in memory and is written to the card at most once a minute; after a restart it is seeded from the stored value. A model's own check, or a passing key check that probed it, resets both to that single measurement.

The answer records what happened. `ChatResponse.routing` and the node result carry `{ modelId, modelVersionId, vendorModelId, providerId, rationale, attempt, tried, rejected }`, and the same lands in the audit log as `model_routed`. `nodeResults[nodeId].routing` on a run shows which card served which step and why.

Autonomous agents route too: `modelConfig.routing` on the agent replaces `providerId` for every step. Streaming takes the head of the plan (a stream cannot switch models mid-answer) and stamps the same attribution with attempt 1. With `MODEL_ROUTER_VERIFY_ESCALATION=true` and `routing.escalation: { onVerifyFail: 'next-candidate', maxEscalations? }`, a verifier rejection sends the revision to the next candidate of the plan instead of the same model; the run's working memory carries the adjusted policy and the count, and the run emits `route.escalated`.

Each role of an autonomous agent's models (drafter, checker, panelists, explorers, summariser, teammates) takes a routing policy the same way, and every call it makes stamps the same attribution on its step, together with the role (`docs/autonomous-models.md`).

**Several models in one agent.** Routing picks one model per step and falls back when it fails. Running models *alongside* each other is the agent graph's job, not the router's: a `parallel` node fans out to as many `llm_call` nodes as you like, each with its own `routing` policy or pinned provider, and a `merge` node collects the answers. Merge strategies are `first_response` (whichever returns first), `concatenate`, `best_of_n` (a judge model picks one) and `consensus`. So Claude, Kimi, Qwen and GPT can answer the same prompt in one run and a judge can choose between them, or four steps of one agent can each use a different model. The two mechanisms compose: every branch of a fan-out still routes, still records its attribution, and still falls back on its own.

An autonomous agent composes models without a graph: its models name the roles, and a cascade, best of N, panel or explore-extract-patch strategy runs them inside the loop (`docs/autonomous-models.md`).

Every card is called through a stored provider row. A card served by a model on the customer's cloud account gets one written by the reconcile processor when that model reaches ready: an `openai` provider pointed at the OpenAI-compatible base, so chat goes to `<base>/chat/completions` and the key lives in the credential store like any other provider's. A server the customer runs is a `custom` provider they create themselves (`POST /llm-providers`), with the same chat path. A card with no usable provider row is not a candidate, and a provider whose connection no longer resolves for the caller drops out of the plan rather than being called without it.

Routing needs the catalog module wired in (it is, in `app.module.ts`); without it a routed request fails with `ROUTING_UNAVAILABLE` rather than silently falling back.

## Models on your cloud account (`model-deployments`)

A model hosted on the customer's own cloud account is still one model in the Models list. The cloud account is a provider like any other: it is connected from the same grid of providers, and its provider page has a "Start a model" action on its "Open models on this account" tab that asks one thing, which model (a Hugging Face repository). Weight buckets, regions, dedicated or serverless, scale to zero and adapters go under Advanced. The model's state, hourly cost, budget and start/stop controls live on that provider page. User-facing copy never says "deployment" or "tracked artifact": the docs site calls this "your cloud account". The code names stay: the `model-deployments` module, the `ModelDeployment` entity, `/model-deployments`, `/model-adapters`, the CLI's `deploy`/`deployments`/`scale`/`teardown`, and `deploymentId` fields. User docs: `docs-site/content/models/your-cloud.mdx`.

`GET /model-adapters` describes every registered adapter as data: capabilities, the model references it accepts (`modelSchemes`), and a JSON schema for its config (`x-secret: true` marks fields that are encrypted at rest and never returned). `POST /model-deployments` records desired state and creates the card at once (`status: deploying`, linked through `endpointRef.deploymentId` once ready; optional `name` and `vendorModelId` label it; `modelId` attaches an existing card instead). The reconcile queue (`MODEL_RECONCILE_CRON`, default every 2 minutes) is the only thing that talks to a provider. `POST /model-deployments/:id/scale { replicas }` and `/teardown` change desired state only.

### Naming the model is configuration

A hosted model takes its source as a string. There is nothing to register first:

```
POST /model-deployments { "model": "hf://Qwen/Qwen3-0.6B", "providerType": "huggingface-endpoints" }
POST /model-deployments { "model": "fireworks://accounts/acme/models/qwen3-tuned", "providerType": "fireworks" }
```

Two kinds of reference. An **artifact** points at bytes and is pinned, so the model is reproducible: `hf://org/repo@sha` (a bare `hf://org/repo` is pinned to the commit it resolves to), `s3://bucket/prefix@etag`, `gs://bucket/prefix@generation`, `file:///path@sha`. A **provider reference** names a model that already exists on a platform, which versions it itself, so no pin is needed: `bedrock://`, `sagemaker://`, `vertex://`, `foundry://`, `azureml://`, `fireworks://`, `together://`, `baseten://`. Lineage (base model, quantization) is shown on the card as plain facts.

`modelVersionId` still works and is the other way in, for power users only: the registry (`/model-versions`, `almyty models register-version`) records a manifest digest, lineage and evaluation history against an artifact. It is documented in the API and CLI references as an optional aside, never as a front-door concept.

### Where the weights come from, and who can read them

almyty is not in the hosting business. A hosted model runs on the provider's own managed product, and the weights come from wherever that provider natively reads them, most often a Hugging Face repository. `registrySources` on each adapter names what its provider can really read, native default first. Weight files never pass through almyty.

That means the two do not mix freely, and the API says so rather than letting you find out from a provider error. Bedrock custom import reads S3 and cannot take a Hub repo. Hugging Face Inference Endpoints serves a Hub repo and nothing else. Vertex wants Cloud Storage or Model Garden. A provider reference runs only on the provider that owns it. A mismatch is refused at submit with `ADAPTER_UNSUPPORTED_SOURCE` and the list of what that adapter does accept, and `modelSchemes` lets a form filter in either direction: the providers that can run the model you have, or the sources the provider you picked will take.

That also makes our own object storage optional. It is needed only where a provider reads object storage natively: the AWS adapters and Fireworks read S3, Baseten mirrors from S3 or Cloud Storage through its delivery network, Vertex reads Cloud Storage, and a self-host points its own server at its own store. Connecting a registry bucket is not a precondition for anything else: a card from a configured provider, a server you run, and a hosted model from a Hugging Face repository all work without one. Each adapter passes the same conformance suite in fixture mode; set `CONFORMANCE_LIVE=<adapter key>` with real credentials to run it live. Adapters never import each other (`adapter-isolation.spec.ts` enforces it).

A hosted model with a `budgetId` is charged from the adapter's cost snapshot on every reconcile. Reaching the budget scales it to zero, writes `model_deployment_budget_stop`, and notifies.

## CLI

`@almyty/models`, documented in `packages/models-cli/README.md`. Every read
command takes `--json`.

```
npx @almyty/models list [--selectable] [--status active|inactive|error|deploying]
                        [--tier public|private_cloud|local] [--provider <providerId>]
npx @almyty/models get <id>
npx @almyty/models register --name <n> --provider <providerId> --model <vendorModelId>
                           [--tier t] [--region r] [--context n]
npx @almyty/models set <id> [--name n] [--tier t] [--region r] [--context n]
                           [--status s] [--price-in n --price-out n] [--clear-price]
npx @almyty/models sync [providerId]
npx @almyty/models validate <id>
npx @almyty/models delete <id>
npx @almyty/models route [--objective cheapest|fastest|pinned] [--tier t] [--regions a,b]
                         [--needs tools,vision] [--capabilities '<json>'] [--pinned m]
                         [--chain a,b] [--budget-headroom cents] [--prefer a,b]
npx @almyty/models versions
npx @almyty/models register-version --name <n> --uri <pinned registry uri> [--base b] [--quantizations q1,q2]
npx @almyty/models adapters
npx @almyty/models host <model> --adapter <key> [--base b] [--config-file <path>] [--config-stdin]
                        [--desired '<json>'] [--credential <id>] [--budget <id>] [--card <cardId>]
npx @almyty/models host --model-version <modelVersionId> --adapter <key> [...]
npx @almyty/models hosted
npx @almyty/models hosted <id>
npx @almyty/models scale <hostedId> <replicas>
npx @almyty/models teardown <hostedId>
```

`list` and `get` report **why** a card is not selectable — a status that is
not active and its retirement reason, nothing that can call it, a provider
whose key check has not passed, or a model the vendor said is gone — rather
than printing a name and leaving the router's refusal to be discovered by
running something.

`route` is `POST /models/route-preview` from the terminal: it takes a policy
and answers with the ordered candidates and every rejection with its reason,
calling nothing. It exits 5 when no card satisfies the policy.

`set` is `PATCH /models/:id`. A `--price-in`/`--price-out` pair writes
`pricingOverride`, which wins over the feed; `--clear-price` drops back to it.
Both numbers are required together: half an override would price input by hand
and output from the feed.

**No secret is taken as a flag value**, because argv is visible in `ps`, in
shell history and in most CI logs. A server's key goes on its `custom` provider, never on the models CLI; adapter configuration comes from `--config-file`
or `--config-stdin`, or better, from `--credential <connectionId>` naming a
connection. `--config` is still accepted for the fields an adapter does not
mark `x-secret` and is refused the moment it carries one that is; `adapters`
prints which fields those are.

Exit codes are the suite's shared table: 0 success, 1 unexpected, 2 usage,
3 not authenticated, 4 not found, 5 the operation ran and failed.

## Environment

| Variable | Default | Meaning |
|----------|---------|---------|
| `MODEL_CATALOG_BACKFILL` | unset | `off` skips the boot-time sync of providers that have never been synced, and the periodic sweep |
| `MODEL_CATALOG_SYNC_CRON` | `17 */6 * * *` | The sweep that lists every active provider again, so new models appear and retired ones are marked unavailable; `off` disables |
| `MODEL_CHANGE_DIGEST_CRON` | `0 * * * *` | How often the daily email of new models and models no agent used that went away looks for people whose 08:00 it is; `off` disables (in-app notices and the immediate email stay) |
| `MODEL_PRICE_FEED_CRON` | `0 4 * * *` | Price feed refresh; `off` disables |
| `MODEL_RECONCILE_CRON` | `*/2 * * * *` | Reconcile sweep for models on cloud accounts; `off` disables |
| `MODEL_STUB_ADAPTER` | unset | `true` registers the stub adapter in production too |
| `LLM_ALLOW_PRIVATE_URLS` | unset | `true` lets `custom` providers (a server you run) reach private or loopback hosts (a vLLM box on the LAN); mirrors `OLLAMA_ALLOW_PRIVATE_URLS` |
| `MODEL_REGISTRY_S3_*` | falls back to `STORAGE_S3_*` | Single-tenant seed only: creates the one organization's registry connection on first boot; ignored with more than one organization |
| `CONFORMANCE_LIVE` | unset | Adapter key whose conformance spec runs against the real provider |
