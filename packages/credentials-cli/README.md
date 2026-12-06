# @almyty/credentials

Add a key, a token or a sign-in to almyty once, from your terminal; agents,
APIs, tools, models, deployments, memory backends, MCP servers, channels and
registries then use the credential. Model providers, deployment clouds,
buckets, chat platforms: all of them are services in the same catalog.

```sh
npm i -g @almyty/cli
almyty login
almyty credentials services --kind inference
almyty credentials add openrouter --open
almyty credentials list
```

## What a credential is

A credential is a row with its service, an account label and a health
status. The secret is stored encrypted in almyty's credential store and
is **never returned**, not even masked. Every module that needs it holds a
reference, resolved on each use, so a rotation is live on the next call and
every resolve is audited.

```
b91c…  openrouter  org   ava@northwind   valid
3d70…  huggingface user  frane           failed
    401 invalid credentials
```

## Commands

Every read command takes `--json` and writes undecorated JSON to stdout.

### Read

| Command | What it does |
|---|---|
| `services [--kind k]` | The catalog: what a credential can be added for, and how. `--kind` is one of `inference`, `deployment`, `memory`, `mcp`, `tool_source`, `channel`, `cloud`, `registry` |
| `list` | Every credential, with its health |
| `get <id>` | One credential: service, account label, health and when it was checked, scopes, owner — and what to do when the health is not `valid` |
| `grants <id>` | Who may use this credential |

### Add

| Command | What it does |
|---|---|
| `add <service> [--method m] [--owner org\|team\|user\|private] [--team id\|slug] [--name n] [--headless] [--open]` | Add a credential |
| `complete <key> --state s --code c` | Finish a headless sign-in by pasting the code |
| `validate <id>` | Re-check against the provider; refreshes health and the account label |
| `rotate <id> [--headless] [--open]` | Replace the secret in place, so everything using the credential keeps working |
| `delete <id>` | Revoke at the provider where the service declares a revoke endpoint, then delete |

Each service offers one or more methods, best first, and `add` picks the best
unless `--method` names another. `services` lists them.

**Sign-in** (OpenRouter and Slack today) is the best path: nothing to paste.

```sh
almyty credentials add openrouter --open
```

On a machine with no browser, ask for the headless flow and the provider shows
a code:

```sh
almyty credentials add openrouter --headless
# -> Open this URL to continue: https://…
#    The provider will show you a code. Paste it with:
#      almyty credentials complete openrouter --state st-… --code <code>
```

The instructions you get are the ones that will work: a browser flow finishes
on the callback and says so, rather than pointing you at a `complete` command
whose state the redirect has already consumed.

**A pasted key** prompts for each field, secrets not echoed, with a link to
the page where the key is created:

```sh
almyty credentials add huggingface --owner user
# Get a key at: https://huggingface.co/settings/tokens
# Access token: ······
```

The key is checked against the provider before it is saved. If the provider
says no, the credential is kept with a `failed` health and the provider's
answer, so you fix the key at the provider and `validate` or `rotate` rather
than starting over.

**Rotate** replaces the secret without touching anything that uses the
credential. For a pasted key it prompts for the new value; for a sign-in
service it returns a fresh authorize URL and completing it swaps the key on
the same credential.

### Share

An organization credential is usable by the organization; a grant widens or
narrows that to a principal.

| Command | What it does |
|---|---|
| `grant <id> --principal user\|team\|role\|agent\|workspace --to <principalId> [--permission use\|manage] [--expires <iso8601>]` | Let a principal use (or manage) a credential |
| `revoke <id> <grantId>` | Withdraw one grant |

## Org or personal

`--owner org` (the default) makes the credential the organization's: this is
what agents and deployments use, and it needs `connections:manage` (admin or
owner). `--owner user` makes it yours, and you can grant it to others.
`--owner team --team <id|slug>` makes it the organization's for one team:
only that team's members (and admins) see or use it. The slug is the team's
name in lowercase with dashes (`Customer Support` is `customer-support`); a
member can pick only a team they are on.
`--owner private` makes it yours alone: nobody else sees or uses it, org admins
included, and it cannot be granted. Free and personal organizations allow
personal and private credentials by default; paid organizations start with them off until
an admin turns them on.

## Secrets never travel on argv

`ps` shows every process's arguments to every user on the machine, shell
history keeps them, and most CI runners echo them. So this tool does not take
a secret as a flag value.

In order of preference:

1. **A sign-in flow** where the service has one. Nothing is typed at all.
2. **The prompt**, which is the default: secret fields are read without echo.
3. **`--input-file <path>`** — the form fields as a JSON object in a file.
4. **`--input-stdin`** — the same object on stdin.

```sh
almyty credentials add channel-telegram --input-file bot.json
pass show telegram/bot | jq -Rn '{bot_token: input}' \
  | almyty credentials add channel-telegram --input-stdin
```

`--input '<json>'` still works for the fields a service does **not** mark
secret (a region, a bucket, a phone number) and is refused the moment it
carries one that is, naming the field and the safe alternatives. The refusal
never repeats the value.

Unattended runs are handled rather than hung: without a terminal to prompt on,
`add` and `rotate` say so and name `--input-file` and `--input-stdin`
instead of reading end-of-file and submitting an empty form. `--input-stdin`
with a terminal on stdin is refused for the same reason.

## Health, and what to do about it

`validate` exits non-zero unless the health comes back `valid`, so it works in
a check. Each status has a different next step, and `get` and `validate` print
it:

| Health | What it means |
|---|---|
| `valid` | The provider accepted the credential |
| `failed` | The provider rejected it. Fix it at the provider, then `rotate` |
| `expired` | It has expired. `rotate` |
| `revoked` | It was revoked at the provider. `rotate` |
| `quota` | The credential is fine; the account is out of quota or rate limited. Rotating would not help |
| `unknown` | Never checked. Run `validate` |

## Chat channels

Every chat channel is a service like any other, so a Slack, Discord or
Telegram token is added here instead of pasted into a gateway form:

```sh
almyty credentials services --kind channel
almyty credentials add channel-slack --open
almyty credentials add channel-telegram
```

The service key is `channel-<gateway type>` with underscores dasherized
(`channel-whatsapp-cloud`), and the form fields are spelled the way the
channel adapter reads them, so a channel can use a credential you already
added. `docs/connections.md` has the table of what each channel needs, where
to get it, and how it is validated.

## Environment

| Variable | Meaning |
|---|---|
| `ALMYTY_TOKEN` | Token override; skips `~/.almyty/credentials.json` |
| `ALMYTY_URL` | API URL override |
| `NO_COLOR` | Honoured: this tool never colours its output |

## Exit codes

| Code | Meaning |
|---|---|
| 0 | success |
| 1 | unexpected error |
| 2 | usage error (bad flags, missing argument, unknown command, a secret on argv) |
| 3 | not authenticated — run `almyty login` |
| 4 | not found |
| 5 | the operation ran and failed (a `validate` whose health is not `valid`) |

The same table in every `@almyty/*` CLI.

## About almyty

Build your team's AI assistant with the models and tools you choose, then use it in Slack, web chat or your application.

- Docs for this package: https://docs.almyty.com/credentials
- All docs: https://docs.almyty.com
- Design notes: `docs/connections.md` in the almyty repository
- Website: https://almyty.com
- Source: https://github.com/almyty-inc/almyty
- Issues: https://github.com/almyty-inc/almyty/issues

Run `almyty credentials --help` for the full surface.

Apache-2.0 © Almyty Inc.
