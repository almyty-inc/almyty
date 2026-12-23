# @almyty/skills

## 1.6.2

### Patch Changes

- Updated dependencies [70a44e4]
  - @almyty/client@1.6.2

## 1.6.1

### Patch Changes

- @almyty/client@1.6.1

## 1.6.0

### Patch Changes

- c127a5b: `almyty_invoke_agent` runs the agent: it sends `{ input }` as the invoke endpoint expects and follows an autonomous run to its answer. `@almyty/skills install-agent <org>/<agent>` installs an almyty agent as a skill that asks it through `npx @almyty/chat -m`; `-a pi` installs into Pi rather than GitHub Copilot (exact name, then prefix, then partial); `gateways` prints the real organization slug in each install ref.
- 215b490: `-a <agent>` writes the skill to that agent's own folder only, no longer to `.agents/skills` as well, so Pi stops warning about a skill name collision on every start. Home-scope installs go to the folder each agent reads: `~/.pi/agent/skills` for Pi (`$PI_CODING_AGENT_DIR/skills` when set) instead of `~/.pi/skills`, `$CODEX_HOME/skills` and `$CLAUDE_CONFIG_DIR/skills` when set, `~/.codeium/windsurf/skills` for Windsurf, `~/.snowflake/cortex/skills` for Cortex, and `~/.agents/skills` for Goose; OpenCode, Amp and Goose are detected from their `~/.config` folders.
- @almyty/client@1.6.0

## 1.5.18

### Patch Changes

- Updated dependencies [5937417]
  - @almyty/client@1.5.18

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
