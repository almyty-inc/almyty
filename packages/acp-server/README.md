# @almyty/acp-server

ACP (Agent Client Protocol) server for almyty. Exposes any almyty agent over ndjson stdio, compatible with Zed, JetBrains AI, and other ACP clients.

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

### Zed

Add to your Zed settings:

```json
{
  "agent_servers": {
    "almyty": {
      "command": "npx",
      "args": ["@almyty/acp-server"]
    }
  }
}
```

### JetBrains

Configure as an external ACP agent with command `npx @almyty/acp-server`.

## Environment variables

| Variable | Description |
|----------|-------------|
| `ALMYTY_URL` | Backend URL (default: `https://api.almyty.com`) |
| `ALMYTY_TOKEN` | API key (or auto-read from `~/.almyty/credentials.json`) |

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
