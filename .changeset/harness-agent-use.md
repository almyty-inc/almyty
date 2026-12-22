---
"@almyty/mcp-server": patch
"@almyty/skills": patch
---

`almyty_invoke_agent` runs the agent: it sends `{ input }` as the invoke endpoint expects and follows an autonomous run to its answer. `@almyty/skills install-agent <org>/<agent>` installs an almyty agent as a skill that asks it through `npx @almyty/chat -m`; `-a pi` installs into Pi rather than GitHub Copilot (exact name, then prefix, then partial); `gateways` prints the real organization slug in each install ref.
