---
"@almyty/acp-server": minor
---

The ACP server is a full coding agent in VS Code (ACP Client extension), Zed and JetBrains. Every message follows the ACP v1 schema: tool calls use the spec statuses, readable titles and kinds, object `rawInput` and `ToolCallContent[]`; plans use `content` and `pending`/`in_progress`/`completed`; `initialize` advertises what the server does (`loadSession`, embedded context, `session/list`, `session/close`). When the editor allows it, the agent reads and edits your local files and runs commands through the editor (`editor_read_file`, `editor_write_file`, `editor_run_command`), asking permission first and staying inside the session's folder. Approvals the run waits on in almyty are asked in the editor. Sessions are kept in `~/.almyty/acp-sessions.json`, so `session/load` replays them after a restart. Run errors are said in the chat. `ALMYTY_ORG` (or `<org>/<agent>`) picks the organization, and a key with none gets a message saying how to fix it.
