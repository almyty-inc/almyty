# @almyty/mcp-server

Connect an MCP client to your almyty tools, skills and agents over stdio.
The client sees two tools in context instead of twenty.

[![almyty MCP server on Glama](https://glama.ai/mcp/servers/almyty-inc/almyty/badges/score.svg)](https://glama.ai/mcp/servers/almyty-inc/almyty)

The server is listed on [Glama](https://glama.ai/mcp/servers/almyty-inc/almyty), where you can see its tools and try it in the [MCP Inspector](https://glama.ai/mcp/inspector) before installing it.

## Quick start

```bash
npm i -g @almyty/cli
almyty login
claude mcp add almyty -- almyty mcp
```

Or scope it to one gateway:

```bash
almyty mcp acme/petstore
```

The positional argument is `orgSlug/gatewaySlug`; with none, the server serves
every gateway the token can see.

## Why skill-first

A traditional MCP server puts every tool's JSON Schema in the model's context
on every turn. Twenty tools is roughly 4,000 tokens you pay for whether or not
the model uses one.

This server registers **two** tools instead, roughly 300 tokens, and serves
each skill as an MCP prompt the model loads only when it needs it:

| Tool | What it does |
|---|---|
| `almyty_execute` | Run any almyty tool by name, with a parameter object |
| `almyty_search` | Find tools by keyword, so the model discovers before it calls |

The model reads a skill to learn a workflow, then calls `almyty_execute`. The
`almyty-overview` prompt is a compact index of everything available.

`almyty_search` re-reads the tool index when what it holds has gone stale
(about a minute), so a tool you add in almyty is findable without restarting
your editor.

## Modes

Set `ALMYTY_MODE`:

- **`skill-first`** (default) — the two tools above plus skills as prompts.
- **`full`** — every gateway tool registered individually, traditional MCP.
  Higher context cost. The list is read once at startup, and the client is
  notified when it arrives. Each tool keeps its title, full input schema,
  output schema and annotations as the gateway gives them, and a call returns
  the gateway's structured result next to the text.

## Management tools

Both modes also register eleven tools for building on almyty from your
assistant:

| Tool | |
|---|---|
| `almyty_list_apis` | `almyty_create_api` |
| `almyty_import_schema` | `almyty_list_gateways` |
| `almyty_create_gateway` | `almyty_assign_tool` |
| `almyty_list_agents` | `almyty_create_agent` |
| `almyty_invoke_agent` | `almyty_list_providers` |
| `almyty_add_provider` | |

`almyty_add_provider` takes a **credential id**, never an API key. A key
passed as a tool argument would be written into the assistant's transcript and
the host editor's logs, so the key goes through `@almyty/credentials` instead:

```bash
almyty credentials add openai
almyty credentials list        # -> the id to hand the tool
```

## When almyty is not reachable

The server connects its transport before it fetches anything, so the MCP
handshake always completes: an editor never sees the server die during
startup because the API was down or the token had gone stale. Discovery then
runs, and a failure is reported on the tool call that needed it, in words that
name the fix — `run almyty login` for a stale token, `check
ALMYTY_URL` for an unreachable host. The management tools keep working
throughout.

Every call is bounded: 15 seconds for discovery, 120 for a tool execution.
A hung backend fails the call rather than hanging your editor.

## MCP versions

The server speaks MCP 2026-07-28 and the earlier versions (2024-11-05 to
2025-11-25) alike: the client's first message decides. A client that opens with
`initialize` (Claude Desktop, Cursor and most editors today) gets the earlier
protocol, and no notification before it has sent `notifications/initialized`.
A client that opens with a 2026-07-28 request is served statelessly and hears
about tool and prompt changes only on a `subscriptions/listen` stream it
opened.

## stdio discipline

stdout carries the MCP protocol and nothing else; every diagnostic goes to
stderr. One stray line on stdout corrupts the JSON-RPC stream and the host
loses the server with no useful error, so `--help` and `--version` are the
only things this binary ever writes to stdout, and it exits without starting a
server when you ask for either.

## Agent configuration

### Claude Code

```bash
claude mcp add almyty -- almyty mcp
```

### Cursor / Windsurf (`.cursor/mcp.json` or `~/.codeium/windsurf/mcp_config.json`)

```json
{
  "mcpServers": {
    "almyty": {
      "command": "almyty",
      "args": ["mcp"]
    }
  }
}
```

### VS Code Copilot (`.vscode/mcp.json`)

```json
{
  "servers": {
    "almyty": {
      "command": "almyty",
      "args": ["mcp"]
    }
  }
}
```

### OpenAI Codex CLI (`~/.codex/config.toml`)

```toml
[mcp_servers.almyty]
command = "almyty"
args = ["mcp"]
```

### Google Gemini CLI (`~/.gemini/settings.json`)

```json
{
  "mcpServers": {
    "almyty": {
      "command": "almyty",
      "args": ["mcp"]
    }
  }
}
```

## Environment variables

| Variable | Description |
|----------|-------------|
| `ALMYTY_URL` | API URL (default: `https://api.almyty.com`) |
| `ALMYTY_TOKEN` | Token; otherwise read from `~/.almyty/credentials.json` |
| `ALMYTY_GATEWAY_ID` | Gateway as `orgSlug/gatewaySlug` (alternative to the positional argument) |
| `ALMYTY_MODE` | `skill-first` (default) or `full` |
| `ALMYTY_MCP_PROTOCOL` | How this server talks to almyty: `auto` (default: MCP 2026-07-28, falling back to the earlier protocol for an older almyty), `modern` or `legacy` |
| `ALMYTY_DISCOVERY_WAIT_MS` | How long the client's first message waits for the gateway's tool list, so the first list is complete (default 5000; `0` never waits and announces the tools once they arrive) |

## Authentication

Run `almyty login` once; credentials are read from
`~/.almyty/credentials.json`. `ALMYTY_TOKEN` overrides the file. The old
`mcp-server login` / `logout` / `whoami` subcommands now point at
`@almyty/auth` and exit non-zero.

## About almyty

Build your team's AI assistant with the models and tools you choose, then use it in Slack, web chat or your application.

- Docs for this package: https://docs.almyty.com/cli/mcp-server
- All docs: https://docs.almyty.com
- Website: https://almyty.com
- Source: https://github.com/almyty-inc/almyty
- Issues: https://github.com/almyty-inc/almyty/issues

This CLI is part of the `@almyty/*` suite (versioned together at 1.x) and
works with the almyty platform 0.1 and later.

Apache-2.0 © Almyty Inc.
