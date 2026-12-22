---
"@almyty/skills": patch
---

`-a <agent>` writes the skill to that agent's own folder only, no longer to `.agents/skills` as well, so Pi stops warning about a skill name collision on every start. Home-scope installs go to the folder each agent reads: `~/.pi/agent/skills` for Pi (`$PI_CODING_AGENT_DIR/skills` when set) instead of `~/.pi/skills`, `$CODEX_HOME/skills` and `$CLAUDE_CONFIG_DIR/skills` when set, `~/.codeium/windsurf/skills` for Windsurf, `~/.snowflake/cortex/skills` for Cortex, and `~/.agents/skills` for Goose; OpenCode, Amp and Goose are detected from their `~/.config` folders.
