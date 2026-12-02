# almyty runner environments

Build your team's AI assistant with the models and tools you choose, then use it in Slack, web chat or your application. This image is not almyty itself: it is the environment a **hosted runner** pod runs, with [`@almyty/runner`](https://www.npmjs.com/package/@almyty/runner) inside at a pinned version.

You do not normally pull it by hand. almyty starts these images for you when an agent runs on a hosted runner. To run almyty yourself, start with [`almyty/almyty`](https://hub.docker.com/r/almyty/almyty).

## Flavours

Each tag is `<flavour>-<runner version>`, for example `standard-1.5.8`.

| Flavour | What is in it |
|---|---|
| `node` | Debian slim, Node 26, git, build tools, pnpm and yarn |
| `python` | The same base with Python, pip, venv and the headers native wheels build against |
| `standard` | `node` + `python` + the coding CLIs (the default) |
| `standard-browser` | `standard` + Playwright and headless Chromium |

Every flavour runs as uid 1000 with a read-only root filesystem; `/workspace` and `/tmp` are the only writable places.

---

[almyty.com](https://almyty.com) · [Docs](https://docs.almyty.com) · [Source](https://github.com/almyty-inc/almyty/tree/master/images/runner-env) · Apache-2.0 core · © 2026 Almyty Inc.
