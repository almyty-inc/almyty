# @almyty/acp-server

## 1.6.2

### Patch Changes

- Updated dependencies [70a44e4]
  - @almyty/client@1.6.2
  - @almyty/auth@1.6.2

## 1.6.1

### Patch Changes

- 35ca34e: Secret redaction no longer rewrites source code: in `password: String(input.password ?? '')`, `token = process.env.TOKEN` or a test fixture's `password: 'test-password'` the value is code or a placeholder and comes through as written. Env lines named like secrets, bearer tokens, JWTs, provider token prefixes, passwords in URLs and quoted or `key=value` literals that hold real values are still redacted. A plan identical to the one last sent is not sent again.
- @almyty/auth@1.6.1
  - @almyty/client@1.6.1

## 1.6.0

### Minor Changes

- ff2c9ff: The ACP server is a full coding agent in VS Code (ACP Client extension), Zed and JetBrains. Every message follows the ACP v1 schema: tool calls use the spec statuses, readable titles and kinds, object `rawInput` and `ToolCallContent[]`; plans use `content` and `pending`/`in_progress`/`completed`; `initialize` advertises what the server does (`loadSession`, embedded context, `session/list`, `session/close`). When the editor allows it, the agent reads and edits your local files and runs commands through the editor (`editor_read_file`, `editor_write_file`, `editor_run_command`), asking permission first and staying inside the session's folder. Approvals the run waits on in almyty are asked in the editor. Sessions are kept in `~/.almyty/acp-sessions.json`, so `session/load` replays them after a restart. Run errors are said in the chat. `ALMYTY_ORG` (or `<org>/<agent>`) picks the organization, and a key with none gets a message saying how to fix it.

### Patch Changes

- 0b20bf5: Editor commands run whole in the VS Code ACP Client extension, which spawns them through its own shell: such clients get the command line as the command instead of `sh -c` with a separate argument, which ran only the first word. Tool call statuses only move forward (pending, in progress, then completed or failed). Runs say where they came from (`x-almyty-source: acp` and the editor's `clientInfo`), so the run page reads "Started from: VS Code (ACP)", and the workspace goes beside the message by its folder's name: the run's input is what you typed, with no local path in it. Secret-looking values (tokens, keys, passwords, env lines named like them) are redacted from file and command results before they leave your machine, and commands that would print the environment or a secret file (`env`, `printenv`, `cat .env`, `cat ~/.ssh/id_rsa`) are refused with a message the agent reads. Explore, extract, patch and cascade runs show their phases as a plan.
- bab5852: Explorers and teammates of an agent's work mode can use the editor too: a read an explorer asks for is run in the editor and its result goes back to the explorer's own run.
- @almyty/auth@1.6.0
  - @almyty/client@1.6.0

## 1.5.18

### Patch Changes

- 1898ef4: Start without an agent argument or a login, as the ACP Registry runs it: `initialize` answers right away and offers a terminal login (`almyty-acp --login`, the browser login of @almyty/auth); sessions start on the most recently edited active agent and switch with their Agent option.
- Updated dependencies [5937417]
  - @almyty/client@1.5.18
  - @almyty/auth@1.5.18

## 1.5.17

### Patch Changes

- @almyty/client@1.5.17

## 1.5.16

### Patch Changes

- @almyty/client@1.5.16

## 1.5.15

### Patch Changes

- @almyty/client@1.5.15

## 1.5.14

### Patch Changes

- @almyty/client@1.5.14

## 1.5.13

### Patch Changes

- @almyty/client@1.5.13

## 1.5.12

### Patch Changes

- Updated dependencies [c2d6b20]
  - @almyty/client@1.5.12

## 1.5.11

### Patch Changes

- @almyty/client@1.5.11

## 1.5.10

### Patch Changes

- Updated dependencies [bf8ecc7]
  - @almyty/client@1.5.10

## 1.5.9

### Patch Changes

- @almyty/client@1.5.9
