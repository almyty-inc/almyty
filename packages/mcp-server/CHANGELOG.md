# @almyty/mcp-server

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
- @almyty/client@1.6.0

## 1.5.18

### Patch Changes

- a9fa2b9: Describe the package as connecting an MCP client to your almyty tools, skills and agents over stdio.
- Updated dependencies [5937417]
  - @almyty/client@1.5.18

## 1.5.17

### Patch Changes

- b5a1da9: Declare the MCP Registry name com.almyty/mcp-server so the server can be listed in the official MCP Registry.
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

- bf8ecc7: `almyty chat <agent>` with a bare agent name works after `almyty login`: the organization comes from the one the login stored, not only from a JWT (`defaultOrganization` in `@almyty/client`). `@almyty/mcp-server` answers every request it has received before it exits when the client closes stdin, even while tool discovery is still running. `almyty credentials list` and `get` no longer print a credential's stored config, not even masked.
- 0572dcc: `almyty_execute` now reports a failed call as an error: when the tool's upstream API refuses it (a 401 from Stripe, say) the result carries `isError: true` with the error text, as the gateway's own tools do, instead of coming back as ordinary data. `almyty_search` now searches by words rather than for the whole query as one string: common words are ignored and the remaining ones are matched across each tool's name, title and description, best match first, so a phrase like "get an issue" finds `get_issue`.
- Updated dependencies [bf8ecc7]
  - @almyty/client@1.5.10

## 1.5.9

### Patch Changes

- @almyty/client@1.5.9
