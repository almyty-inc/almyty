# @almyty/acp-server

ACP (Agent Client Protocol) server for almyty. Exposes any almyty agent over ndjson stdio as a coding agent for VS Code (ACP Client extension), Zed, JetBrains and other ACP clients: it streams its answer, plan and tool calls, asks permission through the editor, and reads and edits your local files and runs commands through the editor.

## Quick start

```bash
$ npx @almyty/acp-server --login   # once: browser login, shared by every almyty CLI
$ npx @almyty/acp-server           # serve
```

## Usage

```bash
$ almyty-acp                  # sessions start on your most recently edited active agent
$ almyty-acp <agent>          # agent by name, slug or id
$ almyty-acp acme/my-agent    # org/slug format
$ almyty-acp --login          # log in through the browser, then exit
```

Every session has an **Agent** option (an ACP session config option) listing
your organization's agents; choosing one switches the session to it, and the
conversation starts over on that agent.

## Editor integration

Every config below runs `npx -y @almyty/acp-server <org>/<agent>`. Leave out
`env` when you logged in with `--login`.

### VS Code (ACP Client extension)

Install `formulahendry.acp-client`, then add to `settings.json`:

```json
{
  "acp.agents": {
    "almyty": {
      "command": "npx",
      "args": ["-y", "@almyty/acp-server", "acme/my-agent"],
      "env": { "ALMYTY_URL": "https://api.almyty.com", "ALMYTY_TOKEN": "almyty_..." }
    }
  }
}
```

Connect from the ACP Client panel (or `ACP: Connect to Agent`), then
`ACP: New Conversation`.

### Zed

```json
{
  "agent_servers": {
    "almyty": {
      "type": "custom",
      "command": "npx",
      "args": ["-y", "@almyty/acp-server", "acme/my-agent"],
      "env": { "ALMYTY_URL": "https://api.almyty.com", "ALMYTY_TOKEN": "almyty_..." }
    }
  }
}
```

### JetBrains

In `~/.jetbrains/acp.json` (AI Chat > ⋯ > Add Custom Agent):

```json
{
  "agent_servers": {
    "almyty": { "command": "npx", "args": ["-y", "@almyty/acp-server", "acme/my-agent"], "env": {} }
  }
}
```

## Editor tools: local files and terminal

`initialize` reads the client's capabilities. When it advertises
`fs.readTextFile`, `fs.writeTextFile` or `terminal`, every autonomous run the
session starts declares the matching client tools (`clientTools` on
`POST /agents/:id/runs`):

| Tool | ACP methods | Permission |
|------|-------------|------------|
| `editor_read_file` (`path`, `line`, `limit`) | `fs/read_text_file` | none |
| `editor_write_file` (`path` + `content`, or `old_text` + `new_text`) | `fs/read_text_file`, `fs/write_text_file`; the tool call carries a `diff` | `session/request_permission` |
| `editor_run_command` (`command`, `cwd`, `timeout_seconds`) | `terminal/create` (`sh -c`), `terminal/wait_for_exit`, `terminal/output`, `terminal/release` (`terminal/kill` on timeout); the tool call embeds the `terminal` | `session/request_permission` |

When the model calls one, the run pauses (`waiting_client_tool`) and its
stream carries `client_tool.requested`; this server runs the call through the
editor and posts `{ toolCallId, result }` or `{ toolCallId, error }` to
`POST /agents/:id/runs/:runId/client-tool-results`, which resumes the run.
Only the user who started the run may post. A call left unanswered for 15
minutes (`CLIENT_TOOL_TIMEOUT_MS` on the backend) fails with a message the
model reads.

Paths are resolved against the session's `cwd` and refused when they leave
it. "Always allow" is remembered per session and per kind (edit, execute).
An approval the run waits on in almyty (an ask-first tool, an approval rule)
is asked through `session/request_permission` too and decided with the
answer.

Commands go to `terminal/create` as `sh` with `["-c", <command>]` (the
spec's form). A client that spawns terminal commands through a shell of its
own, which joins `command` and `args` into one line, gets the command line
as `command` and no `args` instead; those clients are listed by their
`clientInfo.name` (`SHELL_SPAWNING_CLIENTS`: the VS Code ACP Client).

Your secrets stay on your machine. Before a result goes back to almyty,
secret-looking values in it are replaced with `[redacted]`: env lines whose
name says TOKEN, KEY, SECRET, PASSWORD, AUTH, CREDENTIAL, COOKIE or SESSION,
bearer tokens, JWTs and well-known token prefixes (`sk-`, `ghp_`, `xox`,
`AKIA`). Commands that would print the environment or a secret file
(`env`, `printenv`, `set`, `export -p`, `cat .env`, `cat ~/.ssh/id_rsa`)
are refused with a message the agent reads.

Runs started here say where they came from: every request sends
`x-almyty-source: acp`, and a run carries the editor's `clientInfo`, so the
run page reads "Started from: VS Code (ACP)". The workspace goes with the
run by its folder's name, beside the message, never in it: the run's input
is what you typed, and no absolute local path is sent.

## Protocol

- `initialize`: `loadSession: true`, `promptCapabilities.embeddedContext: true`
  (embedded resources are passed to the agent as context),
  `sessionCapabilities: { list, close }`.
- `session/new`: takes `cwd`; `mcpServers` are ignored (almyty agents use the
  tools connected in almyty). A workflow agent's plan follows the response.
- `session/list` / `session/load`: sessions and their transcripts are kept in
  `~/.almyty/acp-sessions.json` (`ALMYTY_ACP_SESSIONS_FILE`); `session/load`
  replays the history as `user_message_chunk` / `agent_message_chunk` before
  it answers.
- Tool calls use the spec statuses (`pending`, `in_progress`, `completed`,
  `failed`): every call starts `pending` and only moves forward. Readable
  titles and kinds, object `rawInput` and `ToolCallContent[]` content. Run
  errors are said in the chat and end the turn with `end_turn`;
  `session/cancel` ends it with `cancelled`.
- An autonomous agent on the Explore, extract, patch or Cascade strategy
  sends a `plan` of its phases (explore, brief, change, check; draft, check,
  redo) and moves it as the run goes. Single runs send none.
- Every message is checked against the official ACP v1 schema
  (`@agentclientprotocol/sdk`) in the tests.

## Environment variables

| Variable | Description |
|----------|-------------|
| `ALMYTY_URL` | Backend URL (default: `https://api.almyty.com`) |
| `ALMYTY_TOKEN` | API key (or auto-read from `~/.almyty/credentials.json`) |
| `ALMYTY_ORG` | Organization slug or id (default: the key's own, or `<org>` of `<org>/<agent>`), sent as `X-Organization-Id` |
| `ALMYTY_ACP_SESSIONS_FILE` | Where sessions are kept (default `~/.almyty/acp-sessions.json`) |

## Authentication

The server starts without credentials and answers `initialize` with two auth
methods:

- `almyty_login` (`terminal`): the client reruns the server with `--login`,
  which runs the browser login of `@almyty/auth` and saves
  `~/.almyty/credentials.json`.
- `almyty_token` (`env_var`): the API key in `ALMYTY_TOKEN`.

Until there is a login, requests that need almyty answer the ACP
`auth_required` error (`-32000`). A login made while the server runs is
picked up without a restart.

## About almyty

Build your team's AI assistant with the models and tools you choose, then use it in Slack, web chat or your application.

- Docs for this package: https://docs.almyty.com/cli/acp-server
- All docs: https://docs.almyty.com
- Website: https://almyty.com
- Source: https://github.com/almyty-inc/almyty
- Issues: https://github.com/almyty-inc/almyty/issues

This CLI is part of the `@almyty/*` suite (versioned together at 1.x) and works with the almyty platform 0.1 and later.

Apache-2.0 © Almyty Inc.
